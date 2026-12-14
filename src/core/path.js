import { QueryError } from './query-error.js';
const blocked = new Set(['__proto__','prototype','constructor']);
export function tokens(path, root=false) {
  if(typeof path !== 'string' || path.length>1024) throw new QueryError('INVALID_PATH', 'Invalid path');
  if(root){ if(path==='data') return []; if(!/^data(?:\.|\[)/.test(path)) throw new QueryError('INVALID_PATH', 'Root path must start with data'); path=path.slice(4).replace(/^\./,''); }
  if(!path || !/^(?:[A-Za-z_$][\w$]*|\d+|\[\d+\])(?:\.[A-Za-z_$][\w$]*|\.\d+|\[\d+\])*$/.test(path)) throw new QueryError('INVALID_PATH', 'Invalid path syntax');
  const parts=path.replace(/\[(\d+)\]/g,'.$1').replace(/^\./,'').split('.');
  if(parts.some(p=>blocked.has(p))) throw new QueryError('INVALID_PATH', 'Unsafe path'); return parts;
}
export function read(obj,parts){ for(const p of parts){ if(obj===null || typeof obj!=='object') return undefined; const d=Object.getOwnPropertyDescriptor(obj,p); if(!d || !('value' in d)) return undefined; obj=d.value; } return obj; }
export function resolvePath(obj,path){return read(obj,tokens(path,true));}
export function policy(options={}){
 const parse=p=>{if(/\[\d+\]|\.\d+(?:\.|$)/.test(p))throw new QueryError('INVALID_OPTION', 'Policy paths require [*], not numeric indices');return tokens(p.replace(/\[\*\]/g,'.0'),true).map(x=>/^\d+$/.test(x)?'*':x);};
 const allow=options.allowedPaths?.map(parse), deny=(options.deniedPaths??[]).map(parse);
 const norm=p=>p.map(x=>/^\d+$/.test(x)?'*':x);
 const prefix=(a,b)=>a.length<=b.length&&a.every((x,i)=>x===b[i]);
 return (path,leaf=false)=>{const p=norm(path); return !deny.some(d=>prefix(d,p))&&(!allow||allow.some(a=>prefix(a,p)||(!leaf&&prefix(p,a))));};
}
export function fieldPolicies(options) {
  return (options.policies ?? [options]).filter(config => config.allowedPaths || config.deniedPaths?.length);
}

export const defaultDatasetBytes = 10_485_760;
export const defaultDatasetRows = 10_000;
export const defaultObjectKeys = 100;
const jsonEscapeOrNonAscii = /["\\\x00-\x1f\u0080-\uffff]/;
const safeKey = /^[A-Za-z_$][\w$]*$/;

function datasetLimit(message) {
  throw new QueryError('DATASET_LIMIT_EXCEEDED', message);
}

function jsonStringBytes(value, remaining, check) {
  let bytes = value.length + 2;
  if (bytes > remaining) datasetLimit('Dataset byte limit exceeded');
  if (!jsonEscapeOrNonAscii.test(value)) return bytes;
  for (let index = 0; index < value.length; index++) {
    if ((index & 4095) === 0) check?.();
    const code = value.charCodeAt(index);
    if (code < 32) bytes += code >= 8 && code <= 13 && code !== 11 ? 1 : 5;
    else if (code === 34 || code === 92 || code >= 128 && code < 2048) bytes++;
    else if (code >= 0xd800 && code <= 0xdfff) {
      const next = value.charCodeAt(index + 1);
      if (code <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { bytes += 2; index++; }
      else bytes += 5;
    } else if (code >= 2048) bytes += 2;
    if (bytes > remaining) datasetLimit('Dataset byte limit exceeded');
  }
  return bytes;
}

export function admitDataset(value, options = {}) {
  const { maxDatasetBytes = defaultDatasetBytes, maxDatasetRows, maxBrowserRows, maxKeysPerObject = defaultObjectKeys } = options;
  for (const limit of [maxDatasetBytes, maxDatasetRows, maxBrowserRows, maxKeysPerObject]) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new QueryError('INVALID_OPTION', 'Invalid dataset limit');
  }
  if (maxDatasetBytes === 0) throw new QueryError('INVALID_OPTION', 'Invalid dataset byte limit');
  const admission = { remaining: maxDatasetBytes, maxDatasetRows, maxBrowserRows, maxKeysPerObject, nullPaddingBytes: 0, omittedBytes: 0 };
  const data = projectValue(value, options, admission);
  return { data, bytes: maxDatasetBytes - admission.remaining, nullPaddingBytes: admission.nullPaddingBytes,
    omittedBytes: admission.omittedBytes };
}

export function project(value, options = {}) {
  return projectValue(value, options);
}

function projectValue(value, options, admission) {
  const checks = fieldPolicies(options).map(policy);
  const path = [];
  const maxNodes = options.maxDataNodes ?? 1_000_000;
  const ancestors = new Set();
  let nodes = 0;

  function consume(bytes) {
    admission.remaining -= bytes;
    if (admission.remaining < 0) datasetLimit('Dataset byte limit exceeded');
  }

  function child(value, key, depth, visible) {
    if (!visible || !checks.length) return walk(value, depth, visible);
    path.push(key);
    const result = walk(value, depth, visible);
    path.pop();
    return result;
  }

  function walk(value, depth, visible) {
    if ((nodes & 255) === 0) options.check?.();
    visible &&= !checks.length || checks.every(check => check(path, value === null || typeof value !== 'object'));
    if (!visible && !admission) return undefined;
    if (++nodes > maxNodes || depth > 100) datasetLimit('Data limit exceeded');
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) {
      if (admission) {
        consume(typeof value === 'string' ? jsonStringBytes(value, admission.remaining, options.check) :
          typeof value === 'number' ? String(value).length : value === false ? 5 : 4);
      }
      return visible ? value : undefined;
    }
    if (typeof value !== 'object') throw new QueryError('INVALID_DATA', 'Expected parsed JSON');
    if (ancestors.has(value)) throw new QueryError('INVALID_DATA', 'Circular JSON data');
    ancestors.add(value);
    let result;
    if (Array.isArray(value)) {
      const { length } = value;
      if (length > maxNodes || length > admission?.maxBrowserRows || depth === 0 && length > admission?.maxDatasetRows) {
        datasetLimit('Array limit exceeded');
      }
      if (admission) {
        consume(2 + Math.max(0, length - 1));
        if (length > admission.remaining) datasetLimit('Dataset byte limit exceeded');
      }
      result = visible ? new Array(length) : undefined;
      for (let index = 0; index < length; index++) {
        const key = String(index);
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new QueryError('INVALID_DATA', 'Expected dense JSON array');
        const before = admission?.remaining;
        const entry = child(descriptor.value, key, depth + 1, visible);
        if (visible) {
          result[index] = entry ?? null;
          if (entry === undefined && admission) admission.nullPaddingBytes += Math.max(0, 4 - (before - admission.remaining));
        }
      }
    } else {
      const keys = Object.keys(value);
      if (keys.length > admission?.maxKeysPerObject) datasetLimit('Object key limit exceeded');
      if (admission) consume(2);
      result = visible ? Object.create(null) : undefined;
      let first = true;
      let firstRetained = true;
      for (const key of keys) {
        const safe = !blocked.has(key) && safeKey.test(key);
        if (!safe && !admission) continue;
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new QueryError('INVALID_DATA', 'Expected data property');
        if (admission) {
          const before = admission.remaining;
          const keyBytes = safe ? key.length + 2 : jsonStringBytes(key, admission.remaining, options.check);
          consume(keyBytes + (first ? 1 : 2));
          if (!safe) {
            walk(descriptor.value, depth + 1, false);
            if (visible) admission.omittedBytes += before - admission.remaining;
            first = false;
            continue;
          }
          if (visible && firstRetained && !first) admission.omittedBytes++;
          first = false;
          firstRetained = false;
        }
        const entry = child(descriptor.value, key, depth + 1, visible);
        if (visible && entry !== undefined) result[key] = entry;
      }
    }
    ancestors.delete(value);
    return result;
  }

  return walk(value, 0, true);
}

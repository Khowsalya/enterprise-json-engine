import {normalizeSchema,validatePlanSchema} from './static-schema.js';
import {queryDeadline} from './deadline.js';
import {executePipeline,validatePipeline} from './pipeline.js';
import {QueryError} from './query-error.js';
import {byteLength} from '../platform/web.js';
import { tokens, read, admitDataset, policy, fieldPolicies } from './path.js';
import { authorizePlanFields } from './field-authorization.js';
const ops=['get','filter','count','sum','avg','min','max']; const comparisons=['eq','neq','gt','gte','lt','lte','includes'];
function object(x,keys){if(!x||typeof x!=='object'||Array.isArray(x)||![Object.prototype,null].includes(Object.getPrototypeOf(x))||Reflect.ownKeys(x).some(k=>!keys.includes(k)||!Object.hasOwn(Object.getOwnPropertyDescriptor(x,k),'value')))throw new QueryError('INVALID_QUERY_PLAN', 'Invalid plan object');}
export function validatePlan(p,o={}){if(Object.getOwnPropertyDescriptor(p??{},'version')?.value===2)return validatePipeline(p,o);object(p,['op','path','filters','field']);if(!ops.includes(p.op))throw new QueryError('UNSUPPORTED_OPERATION', 'Unsupported operation');tokens(p.path,true);if(p.field!==undefined)tokens(p.field);if(p.op==='get'&&(p.field!==undefined||p.filters!==undefined))throw new QueryError('INVALID_QUERY_PLAN', 'get does not accept filters or field');if(p.op==='count'&&p.field!==undefined)throw new QueryError('INVALID_QUERY_PLAN', 'count does not accept field');if(p.filters!==undefined){if(!Array.isArray(p.filters)||p.filters.length>32)throw new QueryError('INVALID_QUERY_PLAN', 'Invalid filters');for(let index=0;index<p.filters.length;index++){const descriptor=Object.getOwnPropertyDescriptor(p.filters,String(index));if(!descriptor||!Object.hasOwn(descriptor,'value'))throw new QueryError('INVALID_QUERY_PLAN');const f=descriptor.value;object(f,['field','op','value']);tokens(f.field);if(!comparisons.includes(f.op)||!Object.hasOwn(f,'value')||!(f.value===null||['string','boolean','number'].includes(typeof f.value))||(typeof f.value==='number'&&!Number.isFinite(f.value)))throw new QueryError('INVALID_QUERY_PLAN', 'Invalid filter');if(['gt','gte','lt','lte'].includes(f.op)&&typeof f.value!=='number')throw new QueryError('INVALID_QUERY_PLAN', 'Numeric filter required');}}return p;}
function match(a,f){if(a===undefined)throw new QueryError('FIELD_UNAVAILABLE', 'Filter field unavailable');const b=f.value;switch(f.op){case 'eq':return a===b;case 'neq':return a!==b;case 'gt':return typeof a==='number'&&a>b;case 'gte':return typeof a==='number'&&a>=b;case 'lt':return typeof a==='number'&&a<b;case 'lte':return typeof a==='number'&&a<=b;case 'includes':return (Array.isArray(a)||(typeof a==='string'&&typeof b==='string'))&&a.includes(b);}}
function decimal(v,scale){const m=/^(-?)(\d+)(?:\.(\d+))?$/.exec(String(v));if(!m||(m[3]?.length??0)>scale)throw new QueryError('INVALID_DATA', 'Invalid fixed-scale decimal');return BigInt(m[1]+m[2]+(m[3]??'').padEnd(scale,'0'));}
function format(n,s){const sign=n<0n?'-':'';const a=(n<0n?-n:n).toString().padStart(s+1,'0');return sign+(s?a.slice(0,-s)+'.'+a.slice(-s):a);}
export function run(data, plan, options = {}) {
  const ends = performance.now() + (options.maxExecutionTimeMs ?? 5000);
  const check = () => {
    options.check?.();
    if (options.signal?.aborted) throw new QueryError('QUERY_CANCELLED');
    if (performance.now() >= ends) throw new QueryError('EXECUTION_TIMEOUT');
  };
  check();
  const settings = { ...options, check };
  if (Object.getOwnPropertyDescriptor(plan ?? {}, 'version')?.value === 2) {
    const result = executePipeline(data, plan, settings,
      (rows, stage) => runLegacy(rows, { ...stage, path: 'data' }, settings));
    return enforceResult(result, settings);
  }
  return runLegacy(data, plan, settings);
}

export function validateAuthorizedPlan(plan, options = {}, code = 'INVALID_QUERY_PLAN', checkSource) {
  const checks = fieldPolicies(options).map(policy);
  if (checkSource) checks.push(checkSource);
  if (!checks.length) return validatePlan(plan, options);
  validatePlan(plan, { ...options, parameters: undefined });
  options.check?.();
  authorizePlanFields(plan, checks, code);
  if (options.parameters !== undefined) validatePlan(plan, options);
  return plan;
}

function runLegacy(data,p,o){validatePlan(p,o);const target=read(data,tokens(p.path,true));if(target===undefined)throw new QueryError('FIELD_UNAVAILABLE', 'Path unavailable');const limit=o.maxResults??1000;let result;
 if(p.op==='get')result=target;else{if(!Array.isArray(target))throw new QueryError('INVALID_QUERY_PLAN', 'Expected array');const fs=[];for(let index=0;index<(p.filters?.length??0);index++){const f=p.filters[index];fs.push([tokens(f.field),f]);}const field=p.field===undefined?null:tokens(p.field);let count=0,sum=0,min,max;const rows=[];const scale=o.decimalScale;const exact=scale!==undefined;if(exact&&(!Number.isInteger(scale)||scale<0||scale>18))throw new QueryError('INVALID_OPTION', 'Invalid decimal scale');if(exact)sum=0n;
 for(const item of target){o.check?.();if(!fs.every(([t,f])=>match(read(item,t),f)))continue;count++;if(p.op==='count')continue;const v=field?read(item,field):item;if(v===undefined)throw new QueryError('FIELD_UNAVAILABLE', 'Field unavailable');if(p.op==='filter'){if(rows.length>=limit)throw new QueryError('RESULT_LIMIT_EXCEEDED', 'Result limit exceeded');rows.push(v);continue;}if(!exact&&(typeof v!=='number'||!Number.isFinite(v)))throw new QueryError('INVALID_DATA', 'Non-numeric aggregation value');const n=exact?decimal(v,scale):v;sum+=n;if(min===undefined||n<min)min=n;if(max===undefined||n>max)max=n;}
 if(p.op==='count')result=count;else if(p.op==='filter')result=rows;else if(!count)result=p.op==='sum'?(exact?format(0n,scale):0):null;else {let n=p.op==='sum'?sum:p.op==='min'?min:p.op==='max'?max:exact?sum/BigInt(count):sum/count;if(exact&&p.op==='avg'){const r=sum%BigInt(count);if((r<0n?-r:r)*2n>=BigInt(count))n+=sum<0n?-1n:1n;}if(!exact&&!Number.isFinite(n))throw new QueryError('NUMERIC_OVERFLOW', 'Numeric overflow');result=exact?format(n,scale):n;}}
 return enforceResult(result,o);}
export function executePlan(data, plan, options = {}) {
  const limit = queryDeadline(options);
  const settings = { ...options, check: limit.check };
  limit.check();
  const policies = fieldPolicies(settings);
  if (policies.length) {
    validatePlan(plan, { ...settings, parameters: undefined });
    authorizePlanFields(plan, policies.map(policy), 'INVALID_QUERY_PLAN');
  }
  return run(admitDataset(data, settings).data, plan, settings);
}

export function enforceResult(result, options) {
  options.check?.();
  if (Array.isArray(result) && result.length > (options.maxResults ?? 1000)) {
    throw new QueryError('RESULT_LIMIT_EXCEEDED', 'Result limit exceeded');
  }
  if (byteLength(JSON.stringify(result)) > (options.maxResultBytes ?? 1000000)) {
    throw new QueryError('RESULT_LIMIT_EXCEEDED', 'Result byte limit exceeded');
  }
  options.check?.();
  return result;
}
export function validatePlanAgainstSchema(plan, schema, options = {}) {
  validateAuthorizedPlan(plan, options);
  return validatePlanSchema(plan, normalizeSchema(schema, options), { ...options, strictSchema: true });
}

import { byteLength } from '../platform/web.js';
import { admitDataset, defaultObjectKeys, project } from './path.js';
import { QueryError } from './query-error.js';

export function inspectProjectedSchema(data, options = {}, metadata) {
  if (metadata?.allowedPaths) {
    const projected = project(data, { allowedPaths: metadata.allowedPaths, maxDataNodes: options.maxDataNodes, check: options.check });
    data = projected ?? (Array.isArray(data) ? [] : null);
  }
  const mode = options.schemaInference ?? 'sample';
  if (!['sample', 'exhaustive', 'auto'].includes(mode)) throw new QueryError('INVALID_OPTION');
  const maximum = options.maxSchemaNodes ?? 2000;
  const sampleSize = options.sampleSize ?? 10;
  const depthLimit = options.maxDepth ?? 6;
  const keyLimit = options.maxKeysPerObject ?? defaultObjectKeys;
  if (![maximum, sampleSize, depthLimit, keyLimit].every(value => Number.isSafeInteger(value) && value >= 0) ||
      sampleSize < 1 || depthLimit > 100) throw new QueryError('INVALID_OPTION');
  function attempt(exhaustive) {
    let visited = 0;
    const reasons = new Set();
    function incomplete(reason) {
      if (exhaustive) throw new QueryError('SCHEMA_LIMIT_EXCEEDED', 'Exhaustive schema limits exceeded');
      reasons.add(reason);
    }
    const root = new Map();
    function collect(value, shapes, depth) {
      if (depth > depthLimit || visited >= maximum) {
        incomplete(depth > depthLimit ? 'depth-limit' : 'node-limit');
        shapes.set('unknown', true);
        return;
      }
      if ((visited++ & 255) === 0) options.check?.();
      const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
      if (type !== 'object' && type !== 'array') {
        shapes.set(type, true);
        return;
      }
      if (!shapes.has(type)) shapes.set(type, new Map());
      const children = shapes.get(type);
      if (type === 'array') {
        const count = exhaustive ? value.length : Math.min(value.length, sampleSize);
        if (count < value.length) incomplete('sampled-array');
        for (let i = 0; i < count; i++) {
          if (visited >= maximum) {
            incomplete('node-limit');
            children.set('unknown', true);
            break;
          }
          collect(value[i], children, depth + 1);
        }
        return;
      }
      for (const key of Object.keys(value).sort()) {
        if (!children.has(key)) {
          if (children.size >= keyLimit) {
            incomplete('property-limit');
            shapes.set('unknown', true);
            continue;
          }
          children.set(key, new Map());
        }
        collect(value[key], children.get(key), depth + 1);
      }
    }
    function serialize(shapes) {
      const variants = [...shapes].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([type, children]) => {
        if (type === 'array') return { type, items: serialize(children) };
        if (type === 'object') return { type, properties: Object.fromEntries(
          [...children].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, child]) => [key, serialize(child)])
        ) };
        return type === 'unknown' ? { truncated: true } : { type };
      });
      return variants.length > 1 ? { anyOf: variants } : variants[0] ?? {};
    }
    collect(data, root, 0);
    const schema = serialize(root);
    const count = (options.countTokens ?? byteLength)(JSON.stringify(schema));
    if (!Number.isFinite(count) || count < 0 || count > (options.maxSchemaTokens ?? 12000)) {
      throw new QueryError('SCHEMA_LIMIT_EXCEEDED', 'Schema budget exceeded');
    }
    return { schema, complete: reasons.size === 0, reasons: [...reasons].sort(),
      mode: exhaustive ? 'exhaustive' : 'sample', visitedNodes: visited };
  }
  if (mode === 'sample') return attempt(false);
  try { return attempt(true); }
  catch (error) {
    if (mode !== 'auto' || error.code !== 'SCHEMA_LIMIT_EXCEEDED') throw error;
    const result = attempt(false);
    return { ...result, reasons: ['exhaustive-budget', ...result.reasons] };
  }
}

export function schemaOf(data, options = {}) {
  return inspectProjectedSchema(data, options).schema;
}

export function inspectSchema(data, options = {}) {
  // Inspection reports width truncation, while dataset admission rejects over-wide rows.
  const { data: safe } = admitDataset(data, { ...options, maxKeysPerObject: Number.MAX_SAFE_INTEGER });
  return inspectProjectedSchema(safe, options);
}

export function getSchema(data, options = {}) {
  return inspectSchema(data, options).schema;
}

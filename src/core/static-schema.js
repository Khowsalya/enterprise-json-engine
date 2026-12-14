import { defaultObjectKeys, policy, read, tokens } from './path.js';
import { QueryError } from './query-error.js';

const unknown = Object.freeze({});
const types = ['null', 'boolean', 'number', 'string', 'object', 'array'];
const variants = schema => schema.anyOf ?? [schema];
const union = xs => xs.length === 1 ? xs[0] : xs.length ? { anyOf: xs } : undefined;
const list = items => ({ type: 'array', items });
const record = properties => ({ type: 'object', properties });
const derived = Symbol('derived');
const projectedRecord = properties => ({ ...record(properties), [derived]: true });
function fail(code, message) { throw new QueryError(code, message); }

function entries(value) {
  if (!value || ![null, Object.prototype].includes(Object.getPrototypeOf(value))) fail('INVALID_SCHEMA');
  return Reflect.ownKeys(value).map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !Object.hasOwn(descriptor, 'value')) fail('INVALID_SCHEMA');
    return [key, descriptor.value];
  });
}

export function normalizeSchema(input, options = {}) {
  let nodes = 0;
  function visit(value, depth) {
    if (++nodes > (options.maxSchemaNodes ?? 2000) || depth > 32) fail('INVALID_SCHEMA');
    const fields = new Map(entries(value));
    if (fields.has('anyOf')) {
      const items = fields.get('anyOf');
      if (fields.size !== 1 || !Array.isArray(items) || items.length < 1 || items.length > 16) fail('INVALID_SCHEMA');
      return { anyOf: Array.from({ length: items.length }, (_, i) => visit(read(items, [i]), depth + 1)) };
    }
    const type = fields.get('type');
    if (!types.includes(type)) fail('INVALID_SCHEMA');
    const childKey = type === 'array' ? 'items' : type === 'object' ? 'properties' : undefined;
    if (fields.size !== (childKey ? 2 : 1) || childKey && !fields.has(childKey)) fail('INVALID_SCHEMA');
    if (type === 'array') return list(visit(fields.get('items'), depth + 1));
    if (type === 'object') {
      const properties = entries(fields.get('properties'));
      if (properties.length > (options.maxKeysPerObject ?? defaultObjectKeys)) fail('SCHEMA_LIMIT_EXCEEDED');
      return record(Object.fromEntries(properties.map(([key, child]) => {
        if (!/^[A-Za-z_$][\w$]*$/.test(key)) fail('INVALID_SCHEMA');
        try { tokens(key); } catch { fail('INVALID_SCHEMA'); }
        return [key, visit(child, depth + 1)];
      })));
    }
    return { type };
  }
  return visit(input, 0);
}

export function conformToSchema(data, schema) {
  let remaining = 10000000;
  function matches(value, shape) {
    if (--remaining < 0) fail('DATASET_LIMIT_EXCEEDED');
    if (shape.anyOf) return shape.anyOf.some(item => matches(value, item));
    if (shape.type === 'array') return Array.isArray(value) && value.every(item => matches(item, shape.items));
    if (shape.type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value) &&
      Object.keys(value).every(key => Object.hasOwn(shape.properties, key) && matches(value[key], shape.properties[key]));
    return shape.type === 'null' ? value === null : typeof value === shape.type;
  }
  if (!matches(data, schema)) fail('INVALID_SCHEMA', 'Dataset does not conform to its declared schema');
}

export function authorizeSchema(schema, ...policies) {
  const permits = policies.map(policy);
  function visit(shape, path) {
    if (shape.anyOf) return union(shape.anyOf.map(item => visit(item, path)).filter(Boolean));
    if (!permits.every(check => check(path, !['object', 'array'].includes(shape.type)))) return undefined;
    if (shape.type === 'array') return list(visit(shape.items, [...path, '0']) ?? { type: 'null' });
    if (shape.type === 'object') return record(Object.fromEntries(Object.entries(shape.properties)
      .map(([key, child]) => [key, visit(child, [...path, key])]).filter(([, child]) => child)));
    return shape;
  }
  return visit(schema, []) ?? { type: 'null' };
}

export function validatePlanSchema(plan, schema, options = {}) {
  let stageIndex;
  let operation;
  let operator;
  function incompatible(reason, message) {
    const error = new QueryError('INVALID_QUERY_PLAN', message);
    error.validation = { reason, ...(stageIndex === undefined ? {} : { stageIndex, operation }),
      ...(operator === undefined ? {} : { operator }) };
    throw error;
  }
  function compatible(shape, accepted) {
    if (!variants(shape).some(item => !item.type || accepted.includes(item.type))) {
      incompatible('incompatible_field_type', 'Operation is incompatible with the field type');
    }
  }
  function seek(shape, [head, ...tail]) {
    if (head === undefined) return shape;
    return union(variants(shape).map(item => {
      if (item.type === 'array' && /^\d+$/.test(head)) return seek(item.items, tail);
      if (item.type === 'object' && Object.hasOwn(item.properties, head)) return seek(item.properties[head], tail);
      if (!options.requireKnownFields && (!item.type || item.truncated ||
          (!options.strictSchema && !item[derived] && item.type === 'object'))) return unknown;
      return undefined;
    }).filter(Boolean));
  }
  function field(shape, name, root = false) {
    return seek(shape, tokens(name, root)) ?? incompatible('field_unavailable', 'Field is unavailable in this schema');
  }
  function rows(shape) {
    compatible(shape, ['array']);
    return union(variants(shape).filter(item => item.type === 'array').map(item => item.items)) ?? unknown;
  }
  function filter(step, shape) {
    if (step.conditions) { for (const condition of step.conditions) filter(condition, shape); return; }
    const op = step.operator ?? step.op;
    operator = step.operator;
    const target = field(shape, step.field);
    if (['gt', 'gte', 'lt', 'lte', 'between'].includes(op)) compatible(target, ['number']);
    if (['contains', 'startsWith', 'endsWith', 'dateRange'].includes(op)) compatible(target, ['string']);
    if (op === 'includes') compatible(target, ['array', 'string']);
  }
  function aggregate(step, shape) {
    if (step.op === 'count') {
      if (step.field !== undefined) fail('INVALID_QUERY_PLAN', 'Count does not accept a field');
      return { type: 'number' };
    }
    compatible(step.field === undefined ? shape : field(shape, step.field),
      options.decimalScale === undefined ? ['number'] : ['number', 'string']);
    const type = { type: options.decimalScale === undefined ? 'number' : 'string' };
    return step.op === 'sum' ? type : { anyOf: [type, { type: 'null' }] };
  }
  if (plan.version !== 2) {
    let shape = field(schema, plan.path, true);
    if (plan.op === 'get') return shape;
    shape = rows(shape);
    for (const step of plan.filters ?? []) filter(step, shape);
    if (plan.op === 'filter') return list(plan.field === undefined ? shape : field(shape, plan.field));
    return aggregate(plan, shape);
  }
  let shape = schema;
  for (const [index, step] of plan.pipeline.entries()) {
    stageIndex = index;
    operation = step.op;
    operator = undefined;
    if (step.op === 'get') { shape = field(shape, step.path, true); continue; }
    const item = rows(shape);
    switch (step.op) {
      case 'filter': filter(step, item); break;
      case 'select': shape = list(projectedRecord(Object.fromEntries(step.fields.map(key => [key, field(item, key)])))); break;
      case 'groupBy': {
        const key = field(item, step.field);
        compatible(key, types.slice(0, 4));
        shape = list(projectedRecord(Object.fromEntries([
          [step.field, key], ...step.aggregations.map(agg => [agg.as, aggregate(agg, item)])
        ])));
        break;
      }
      case 'sort':
      case 'topK':
      case 'bottomK': compatible(field(item, step.field), types.slice(0, 4)); break;
      case 'distinct': if (step.field !== undefined) field(item, step.field); break;
      case 'limit':
      case 'offset': break;
      default: shape = aggregate(step, item);
    }
  }
  return shape;
}

export function relevantSchema(schema, question) {
  const match = /^(?:what is (?:the )?)?(sum|total|average|minimum|maximum)(?: of)?\s+([A-Za-z_$][\w$]*)[?.]?$/i.exec(question.trim());
  if (!match || schema.type !== 'array' || schema.items?.type !== 'object' || schema.items.truncated) return;
  const entries = Object.entries(schema.items.properties);
  const fields = entries.filter(([key]) => key.toLowerCase() === match[2].toLowerCase());
  if (fields.length !== 1 || entries.length < 2) return;
  return { schema: list(record(Object.fromEntries(fields))), field: fields[0][0],
    op: { sum: 'sum', total: 'sum', average: 'avg', minimum: 'min', maximum: 'max' }[match[1].toLowerCase()] };
}
export function schemaPath(schema, parts) {
  if (!parts.length) return schema;
  const [key, ...tail] = parts;
  return union(variants(schema).map(shape => {
    if (shape.type === 'array' && /^\d+$/.test(key)) return schemaPath(shape.items, tail);
    if (shape.type === 'object' && Object.hasOwn(shape.properties, key)) return schemaPath(shape.properties[key], tail);
  }).filter(Boolean));
}

export function visibleDescriptions(schema, descriptions = {}) {
  return Object.fromEntries(Object.keys(descriptions).flatMap(key => {
    try {
      const path = key.startsWith('data.') || key.startsWith('data[')
        ? tokens(key.replace(/\[\*\]/g, '[0]'), true)
        : schema.type === 'array' ? ['0', ...tokens(key)] : tokens(key);
      const value = read(descriptions, [key]);
      return schemaPath(schema, path) && typeof value === 'string' ? [[key, value]] : [];
    } catch { return []; }
  }));
}

export function pruneExplicitFields(schema, question) {
  if (schema.type !== 'array' || schema.items?.type !== 'object' ||
      !/\b(?:filter|where|group|sort|top|bottom|select|order|having)\b/i.test(question)) return;
  const paths = [...new Set([...question.matchAll(/(?:^|\s)@([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/g)]
    .map(match => match[1]))];
  if (!paths.length || paths.length > 32) return;
  const selections = new Map();
  for (const name of paths) {
    let parts;
    try { parts = tokens(name); } catch { return; }
    const target = schemaPath(schema.items, parts);
    if (!target || variants(target).some(value => !value.type || ['array', 'object'].includes(value.type))) return;
    let tree = selections;
    for (const key of parts) {
      if (!tree.has(key)) tree.set(key, new Map());
      tree = tree.get(key);
    }
  }
  function reduce(shape, tree) {
    if (!tree.size) return shape;
    if (shape.anyOf) {
      const anyOf = shape.anyOf.map(item => reduce(item, tree)).filter(Boolean);
      return union(anyOf);
    }
    if (shape.type !== 'object') return;
    return record(Object.fromEntries(Object.entries(shape.properties).flatMap(([key, child]) => {
      if (!tree.has(key)) return [];
      const selected = reduce(child, tree.get(key));
      return selected ? [[key, selected]] : [];
    })));
  }
  const reduced = list(reduce(schema.items, selections));
  if (JSON.stringify(reduced) === JSON.stringify(schema)) return;
  return { schema: reduced };
}
export function ensureReferencedFields(schema, question, complete) {
  const marked = [...question.matchAll(/(?:^|\s)@([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/g)]
    .map(match => match[1]);
  if (marked.length > 32) fail('QUERY_TOO_COMPLEX');
  if (!marked.length) return;
  for (const name of marked) {
    const fields = tokens(name);
    const parts = schema.type === 'array' ? ['0', ...fields] : fields;
    if (!schemaPath(schema, parts)) {
      fail(complete ? 'FIELD_UNAVAILABLE' : 'SCHEMA_INCOMPLETE',
        complete ? 'Referenced field is unavailable' : 'A referenced field was not found in the sampled schema');
    }
  }
}

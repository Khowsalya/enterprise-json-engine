import { calendarFor } from './calendar.js';
import { QueryError } from './query-error.js';
import { read, tokens } from './path.js';

const aggregates = ['count', 'sum', 'avg', 'min', 'max'];
const comparisons = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'dateRange',
  'includes', 'contains', 'startsWith', 'endsWith', 'isNull', 'isNotNull'];

function requireValid(condition, reason = 'invalid_shape') {
  if (!condition) {
    const error = new QueryError('INVALID_QUERY_PLAN');
    error.validation = { reason };
    throw error;
  }
}

function record(value, allowed) {
  requireValid(value !== null && typeof value === 'object' && !Array.isArray(value));
  requireValid([Object.prototype, null].includes(Object.getPrototypeOf(value)));
  for (const key of Reflect.ownKeys(value)) {
    requireValid(allowed.includes(key), 'unexpected_property');
    requireValid(Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
  }
}

function denseArray(value, minimum, maximum) {
  requireValid(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype &&
    value.length >= minimum && value.length <= maximum && Reflect.ownKeys(value).length === value.length + 1);
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    requireValid(descriptor && Object.hasOwn(descriptor, 'value'));
  }
}

function name(value) {
  requireValid(typeof value === 'string' && /^[A-Za-z_$][\w$]*$/.test(value));
  tokens(value);
}

function scalar(value) {
  return value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
}

function predicate(rule, parameters, dates, depth = 0, stage = false) {
  try {
    return compilePredicate(rule, parameters, dates, depth, stage);
  } catch (error) {
    if (error instanceof QueryError) {
      const operator = Object.getOwnPropertyDescriptor(rule ?? {}, 'operator')?.value;
      if (!error.validation?.operator && [...comparisons, 'AND', 'OR', 'NOT'].includes(operator)) {
        error.validation = { reason: 'invalid_filter', ...error.validation, operator };
      }
    }
    throw error;
  }
}

function compilePredicate(rule, parameters, dates, depth, stage) {
  requireValid(depth < 8);
  record(rule, [ ...(stage ? ['op'] : []), 'operator', 'field', 'value', 'parameter', 'conditions']);
  const { operator } = rule;
  if (['AND', 'OR', 'NOT'].includes(operator)) {
    requireValid(!['field', 'value', 'parameter'].some(key => Object.hasOwn(rule, key)));
    denseArray(rule.conditions, 1, 16);
    requireValid(operator !== 'NOT' || rule.conditions.length === 1);
    const conditions = Array.from(rule.conditions, condition => predicate(condition, parameters, dates, depth + 1));
    if (operator === 'AND') return row => conditions.every(test => test(row));
    if (operator === 'OR') return row => conditions.some(test => test(row));
    return row => !conditions[0](row);
  }
  requireValid(comparisons.includes(operator), 'unsupported_operator');
  requireValid(!Object.hasOwn(rule, 'conditions'));
  const path = tokens(rule.field);
  const hasParameter = Object.hasOwn(rule, 'parameter');
  const hasValue = Object.hasOwn(rule, 'value');
  if (operator === 'isNull' || operator === 'isNotNull') {
    requireValid(!hasParameter && !hasValue);
    return row => operator === 'isNull' ? read(row, path) == null : read(row, path) != null;
  }
  requireValid(hasParameter !== hasValue, 'expected_value_or_parameter');
  if (hasParameter) {
    name(rule.parameter);
    if (parameters === undefined) return undefined;
    requireValid(Object.hasOwn(parameters, rule.parameter), 'missing_parameter');
  }
  const value = hasParameter ? read(parameters, [rule.parameter]) : rule.value;
  if (operator === 'dateRange' || operator === 'between') {
    denseArray(value, 2, 2);
    const calendar = operator === 'dateRange' ? dates() : undefined;
    const range = operator === 'dateRange' ? value.map(calendar.timestamp) : value;
    requireValid(range.every(Number.isFinite) && range[0] <= range[1], 'invalid_range');
    return row => {
      const raw = read(row, path);
      const entry = operator === 'dateRange' ? calendar.timestamp(raw) : raw;
      return Number.isFinite(entry) && entry >= range[0] &&
        (operator === 'dateRange' ? entry < range[1] : entry <= range[1]);
    };
  }
  requireValid(scalar(value));
  if (['gt', 'gte', 'lt', 'lte'].includes(operator)) requireValid(Number.isFinite(value));
  if (['contains', 'startsWith', 'endsWith'].includes(operator)) requireValid(typeof value === 'string');
  return row => {
    const entry = read(row, path);
    if (entry === undefined) return false;
    switch (operator) {
      case 'eq': return entry === value;
      case 'neq': return entry !== value;
      case 'gt': return Number.isFinite(entry) && entry > value;
      case 'gte': return Number.isFinite(entry) && entry >= value;
      case 'lt': return Number.isFinite(entry) && entry < value;
      case 'lte': return Number.isFinite(entry) && entry <= value;
      case 'contains': return typeof entry === 'string' && entry.includes(value);
      case 'startsWith': return typeof entry === 'string' && entry.startsWith(value);
      case 'endsWith': return typeof entry === 'string' && entry.endsWith(value);
      case 'includes': return (Array.isArray(entry) || typeof entry === 'string' && typeof value === 'string') && entry.includes(value);
    }
  };
}

function aggregation(stage, alias = false) {
  record(stage, alias ? ['op', 'field', 'as'] : ['op', 'field']);
  requireValid(aggregates.includes(stage.op));
  if (stage.field !== undefined) tokens(stage.field);
  if (alias) name(stage.as);
}

export function validatePipeline(plan, options = {}) {
  record(plan, ['version', 'dataset', 'pipeline']);
  requireValid(plan.version === 2 && Array.isArray(plan.pipeline) && plan.pipeline.length > 0);
  if (plan.dataset !== undefined) requireValid(typeof plan.dataset === 'string' && plan.dataset.length > 0 && plan.dataset.length <= 128);
  if (plan.pipeline.length > Math.min(options.maxPipelineStages ?? 10, 64)) throw new QueryError('QUERY_TOO_COMPLEX');
  denseArray(plan.pipeline, 1, Math.min(options.maxPipelineStages ?? 10, 64));
  const dates = dateCalendar(options);
  for (const [index, stage] of plan.pipeline.entries()) {
    try {
      validateStage(stage, options, dates);
    } catch (error) {
      if (error instanceof QueryError) {
        const op = Object.getOwnPropertyDescriptor(stage ?? {}, 'op')?.value;
        const operator = Object.getOwnPropertyDescriptor(stage ?? {}, 'operator')?.value;
        error.validation = { ...error.validation, stageIndex: index,
          ...(stageOps.includes(op) ? { operation: op } : {}),
          ...(!error.validation?.operator && [...comparisons, 'AND', 'OR', 'NOT'].includes(operator) ? { operator } : {}),
          reason: error.validation?.reason ?? 'invalid_stage' };
      }
      throw error;
    }
  }
  return plan;
}

const stageOps = ['filter', 'select', 'get', 'groupBy', 'sort', 'topK', 'bottomK', 'limit', 'offset', 'distinct', ...aggregates];
function dateCalendar(options) {
  let calendar;
  return () => calendar ??= calendarFor({ timeZone: options.timeZone ?? 'UTC' });
}

function validateStage(stage, options, dates) {
  record(stage, ['op', 'field', 'fields', 'path', 'operator', 'value', 'parameter', 'conditions',
    'direction', 'aggregations']);
  requireValid(stageOps.includes(stage.op), 'unsupported_operation');
  switch (stage.op) {
    case 'filter':
      predicate(stage, options.parameters, dates, 0, true);
      break;
    case 'select':
      record(stage, ['op', 'fields']);
      denseArray(stage.fields, 1, 100);
      for (const field of stage.fields) name(field);
      break;
    case 'get':
      record(stage, ['op', 'path']);
      tokens(stage.path, true);
      break;
    case 'groupBy': {
      record(stage, ['op', 'field', 'aggregations']);
      name(stage.field);
      denseArray(stage.aggregations, 1, 16);
      const aliases = new Set([stage.field]);
      for (const item of stage.aggregations) {
        aggregation(item, true);
        requireValid(!aliases.has(item.as));
        aliases.add(item.as);
      }
      break;
    }
    case 'sort':
    case 'topK':
    case 'bottomK':
      record(stage, stage.op === 'sort' ? ['op', 'field', 'direction'] : ['op', 'field', 'value']);
      tokens(stage.field);
      if (stage.op === 'sort') requireValid(['asc', 'desc'].includes(stage.direction));
      else requireValid(Number.isSafeInteger(stage.value) && stage.value >= 0);
      break;
    case 'distinct':
      record(stage, ['op', 'field']);
      if (stage.field !== undefined) tokens(stage.field);
      break;
    case 'limit':
    case 'offset':
      record(stage, ['op', 'value']);
      requireValid(Number.isSafeInteger(stage.value) && stage.value >= 0);
      break;
    default:
      aggregation(stage);
  }
}

function fieldValue(row, path) {
  const value = read(row, path);
  if (value === undefined) throw new QueryError('INVALID_QUERY_PLAN', 'Field unavailable');
  return value;
}

function comparator(field, direction, scale) {
  const path = tokens(field);
  return (left, right) => {
    const a = fieldValue(left, path);
    const b = fieldValue(right, path);
    if (scale !== undefined && typeof a === 'string' && typeof b === 'string' &&
        /^-?\d+(?:\.\d+)?$/.test(a) && /^-?\d+(?:\.\d+)?$/.test(b)) {
      const fixed = value => {
        const [whole, fraction = ''] = value.split('.');
        requireValid(fraction.length <= scale);
        return BigInt(whole + fraction.padEnd(scale, '0'));
      };
      const leftValue = fixed(a);
      const rightValue = fixed(b);
      return leftValue === rightValue ? 0 : (leftValue < rightValue ? -1 : 1) * direction;
    }
    requireValid(scalar(a) && scalar(b));
    if (a === b) return 0;
    if (a === null) return 1;
    if (b === null) return -1;
    requireValid(typeof a === typeof b);
    return (a < b ? -1 : 1) * direction;
  };
}

function topRows(rows, size, compare, check) {
  if (size === 0) return [];
  const heap = [];
  const order = (a, b) => compare(a.row, b.row) || a.index - b.index;
  for (let index = 0; index < rows.length; index++) {
    check();
    const item = { row: rows[index], index };
    if (heap.length < size) {
      let position = heap.length;
      heap.push(item);
      while (position > 0) {
        const parent = Math.floor((position - 1) / 2);
        if (order(heap[parent], item) >= 0) break;
        heap[position] = heap[parent];
        position = parent;
      }
      heap[position] = item;
    } else if (order(item, heap[0]) < 0) {
      let position = 0;
      while (position * 2 + 1 < heap.length) {
        const left = position * 2 + 1;
        const right = left + 1;
        const child = right < heap.length && order(heap[right], heap[left]) > 0 ? right : left;
        if (order(item, heap[child]) >= 0) break;
        heap[position] = heap[child];
        position = child;
      }
      heap[position] = item;
    }
  }
  return heap.sort(order).map(item => item.row);
}

export function executePipeline(data, plan, options, aggregate) {
  validatePipeline(plan, options);
  const dates = dateCalendar(options);
  const maxRows = options.maxIntermediateRows ?? 100000;
  const { check } = options;
  let result = data;
  for (const stage of plan.pipeline) {
    check();
    if (stage.op === 'get') {
      result = fieldValue(result, tokens(stage.path, true));
      continue;
    }
    requireValid(Array.isArray(result));
    switch (stage.op) {
      case 'filter': {
        const test = predicate(stage, options.parameters ?? {}, dates, 0, true);
        const matches = [];
        for (const row of result) {
          check();
          if (test(row)) {
            if (matches.length >= maxRows) throw new QueryError('RESULT_LIMIT_EXCEEDED');
            matches.push(row);
          }
        }
        result = matches;
        break;
      }
      case 'select':
        if (result.length > maxRows) throw new QueryError('RESULT_LIMIT_EXCEEDED');
        result = result.map(row => {
          check();
          return Object.fromEntries(stage.fields.map(field => [field, fieldValue(row, [field])]));
        });
        break;
      case 'limit': result = result.slice(0, stage.value); break;
      case 'offset': result = result.slice(stage.value); break;
      case 'sort': {
        if (result.length > maxRows) throw new QueryError('RESULT_LIMIT_EXCEEDED');
        const compare = comparator(stage.field, stage.direction === 'asc' ? 1 : -1, options.decimalScale);
        result = result.toSorted((a, b) => { check(); return compare(a, b); });
        break;
      }
      case 'topK':
      case 'bottomK':
        if (stage.value > maxRows) throw new QueryError('RESULT_LIMIT_EXCEEDED');
        result = topRows(result, stage.value, comparator(stage.field, stage.op === 'topK' ? -1 : 1, options.decimalScale), check);
        break;
      case 'distinct': {
        const seen = new Set();
        const path = stage.field === undefined ? null : tokens(stage.field);
        result = result.filter(row => {
          check();
          const key = JSON.stringify(path ? fieldValue(row, path) : row);
          if (seen.has(key)) return false;
          if (seen.size >= maxRows) throw new QueryError('RESULT_LIMIT_EXCEEDED');
          seen.add(key);
          return true;
        });
        break;
      }
      case 'groupBy': {
        if (result.length > maxRows) throw new QueryError('RESULT_LIMIT_EXCEEDED');
        const groups = new Map();
        for (const row of result) {
          check();
          const key = fieldValue(row, [stage.field]);
          requireValid(scalar(key));
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(row);
        }
        result = Array.from(groups, ([key, rows]) => Object.fromEntries([
          [stage.field, key],
          ...stage.aggregations.map(({ as, ...item }) => [as, aggregate(rows, item)])
        ]));
        break;
      }
      default: result = aggregate(result, stage);
    }
    if (Array.isArray(result) && result.length > maxRows) throw new QueryError('RESULT_LIMIT_EXCEEDED');
  }
  check();
  return result;
}

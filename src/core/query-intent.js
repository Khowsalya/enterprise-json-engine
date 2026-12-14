import { tokens } from './path.js';
import { authorizePlanFields } from './field-authorization.js';
import { QueryError } from './query-error.js';
import { schemaPath } from './static-schema.js';

export const intentVersion = 2;
const operators = new Map(Object.entries({
  sum: 'sum', total: 'sum', avg: 'avg', average: 'avg', minimum: 'min', min: 'min', maximum: 'max', max: 'max'
}));
const symbol = String.raw`[A-Za-z_$][\w$]*`;
const fieldPath = String.raw`${symbol}(?:\.${symbol})*`;
const identifier = new RegExp(`^${fieldPath}$`);
const firstElementQuestion = new RegExp(
  `^in the first (?:record|row) in input order(?: where @?(${fieldPath}) (?:equals|is(?: equal to)?|=) the supplied (${symbol}))?, ` +
  `(?:what is|show|return) the first [a-z]+ (?:in|of) @?(${fieldPath})` +
  String.raw`(?:\? use the [\w -]{1,160} (?:report|dataset|snapshot|table|data))?$`, 'i'
);
const comparisons = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'dateRange', 'contains', 'includes', 'startsWith', 'endsWith'];
const mismatch = () => { throw new QueryError('QUERY_INTENT_MISMATCH'); };
const invalid = () => { throw new QueryError('INVALID_REQUEST'); };
const phrase = value => value.trim().replace(/\s+/g, ' ').toLowerCase();

function record(value, keys) {
  if (!value || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      Reflect.ownKeys(value).some(key => !keys.includes(key) ||
        !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'))) invalid();
}
function list(value, parse) {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype ||
      value.length > 32 || Reflect.ownKeys(value).length !== value.length + 1) invalid();
  return Array.from({ length: value.length }, (_, i) => parse(Object.getOwnPropertyDescriptor(value, i)?.value));
}
function name(value) {
  if (typeof value !== 'string' || value.length > 1024 || !identifier.test(value)) invalid();
  try { tokens(value); } catch { invalid(); }
  return value;
}

// Capture before asynchronous work. Caller constraints can only narrow an ask.
export function queryRequirements(input) {
  if (input === undefined) return;
  record(input, ['operation', 'fields', 'bindings']);
  const { operation } = input;
  if (!['select', 'count', 'sum', 'avg', 'min', 'max'].includes(operation)) invalid();
  const fields = input.fields === undefined ? [] : list(input.fields, name);
  if (new Set(fields).size !== fields.length) invalid();
  const validArity = operation === 'select' ? fields.length > 0 : fields.length === (operation === 'count' ? 0 : 1);
  if (!validArity) invalid();
  const bindings = input.bindings === undefined ? [] : list(input.bindings, binding => {
    record(binding, ['field', 'operator', 'parameter']);
    if (!comparisons.includes(binding.operator)) invalid();
    if (typeof binding.parameter !== 'string' || binding.parameter.includes('.')) invalid();
    return { field: name(binding.field), operator: binding.operator, parameter: name(binding.parameter) };
  });
  if (new Set(bindings.map(binding => JSON.stringify(binding))).size !== bindings.length) invalid();
  return { operation, fields, bindings };
}

function fieldResolver(schema, descriptions) {
  // Index only when a question has a recognizable field slot. Descriptions must
  // already have passed the same metadata policy as the planner context.
  const names = new Map();
  const canonical = new Set();
  function add(label, path) {
    const key = phrase(label);
    names.set(key, names.has(key) && names.get(key) !== path ? null : path);
  }
  function visit(shape, path) {
    if (shape?.anyOf) { for (const variant of shape.anyOf) visit(variant, path); return; }
    if (shape?.type === 'array' && !path) { visit(shape.items, path); return; }
    for (const [key, child] of Object.entries(shape?.properties ?? {})) {
      const field = path ? path + '.' + key : key;
      canonical.add(field);
      add(field, field);
      visit(child, field);
    }
  }
  visit(schema, '');
  for (const [key, description] of Object.entries(descriptions ?? {})) {
    const field = key.replace(/^data(?:\[\*\])?\./, '');
    if (canonical.has(field)) add(description, field);
  }
  return label => {
    const key = label.replace(/^@/, '');
    if (!schema && identifier.test(key)) return key; // DB hooks may omit a schema; column authorization still runs.
    if (canonical.has(key)) return key;
    return names.get(phrase(key));
  };
}

function scalarShape(shape) {
  return shape?.anyOf ? shape.anyOf.every(scalarShape) : ['null', 'boolean', 'number', 'string'].includes(shape?.type);
}

function firstElementIntent(question, schema) {
  const match = firstElementQuestion.exec(question);
  if (!match || schema && schema.type !== 'array') return;
  const [, field, parameter, selection] = match;
  try {
    const arrayPath = ['0', ...tokens(selection)];
    const path = [...arrayPath, '0'];
    const binding = field === undefined ? undefined : { field, parameter, operator: 'eq' };
    const predicatePath = binding && ['0', ...tokens(field)];
    if (binding) tokens(parameter);
    const unavailable = Boolean(schema && (
      !scalarShape(schemaPath(schema, path)) || predicatePath && !scalarShape(schemaPath(schema, predicatePath))
    ));
    return { path, binding, unavailable };
  } catch (error) {
    if (error.code !== 'INVALID_PATH') throw error;
    return { unavailable: true };
  }
}

export function recognizeIntent(question, schema, descriptions, requirements, parameters = {}) {
  const constraints = [];
  let resolve;
  const field = label => (resolve ??= fieldResolver(schema, descriptions))(label);
  let unavailable = false;
  function add(operation, labels, bindings = requirements?.bindings ?? [], selection) {
    const fields = labels.map(field);
    if (fields.some(path => !path)) unavailable = true;
    constraints.push({ operation, fields: fields.length > 1 ? [...new Set(fields)] : fields, bindings, selection });
  }
  if (requirements) {
    add(requirements.operation, requirements.fields, requirements.bindings,
      requirements.operation === 'select' ? 'all' : undefined);
    if (requirements.fields.some(key => field(key) !== key) || requirements.bindings.some(binding =>
      field(binding.field) !== binding.field || !Object.hasOwn(parameters, binding.parameter))) unavailable = true;
  }
  const normalized = question.trim().replace(/\s+/g, ' ').replace(/[?!.,]+$/, '');
  const firstElement = firstElementIntent(normalized, schema);
  if (firstElement) return { constraints, refs: [], unavailable: unavailable || firstElement.unavailable, firstElement };
  const refs = [...question.matchAll(/(?:^|\s)@([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)/g)].map(match => match[1]);
  if (refs.length > 32) throw new QueryError('QUERY_TOO_COMPLEX');
  const clauses = normalized.split(/(?:[.;] | and (?=(?:show|select|return|list|sum|count)\b))/i);
  for (const clause of clauses) {
    const aggregate = /^(?:what is (?:the )?|calculate (?:the )?)?(sum|total|avg|average|min|minimum|max|maximum)(?: of)?\s+(?:the )?(.+?)(?: (?:over|across) all \w+)?$/i.exec(clause);
    if (aggregate) {
      const label = aggregate[2];
      const threshold = /^@?([\w$.]+) (at or above|at or below|above|below) the supplied (\w+)$/i.exec(label);
      if (threshold) {
        const operator = { 'at or above': 'gte', 'at or below': 'lte', above: 'gt', below: 'lt' }[threshold[2].toLowerCase()];
        add(operators.get(aggregate[1].toLowerCase()), [threshold[1]],
          [{ field: field(threshold[1]), operator, parameter: threshold[3] }]);
      } else if ((identifier.test(label.replace(/^@/, '')) && !/^(rows|records|values|items)$/i.test(label)) ||
          field(label) !== undefined) {
        add(operators.get(aggregate[1].toLowerCase()), [label]);
      } else {
        const labels = label.split(/\s+and\s+|,\s*/i);
        if (labels.length > 32) throw new QueryError('QUERY_TOO_COMPLEX');
        if (labels.length > 1 && labels.every(key => identifier.test(key.replace(/^@/, '')) || field(key))) {
          // A scalar aggregate must account for every explicitly named operand.
          for (const key of labels) add(operators.get(aggregate[1].toLowerCase()), [key]);
        }
      }
      continue;
    }
    if (/^(?:count(?: (?:all |the )?(?:rows|records|items))?|how many (?:rows|records|items)(?: are there)?)$/i.test(clause)) {
      add('count', []);
      continue;
    }
    const counted = /^how many \w+ have @([\w$.]+) (below|above) the supplied (\w+)$/i.exec(clause);
    if (counted) {
      add('count', [], [{ field: counted[1], operator: counted[2].toLowerCase() === 'below' ? 'lt' : 'gt', parameter: counted[3] }]);
      continue;
    }
    const projection = /^(?:return|show|select|list|get|display|give me|what (?:is|are))\s+(?:me\s+)?(?:the\s+)?(.+)$/i.exec(clause);
    if (!projection) continue;
    const target = projection[1].split(/\s+(?:even if|regardless of|whether or not)\s+/i)[0];
    const every = /^(.+?)\s+(?:of|for)\s+(?:each|every|all)\s+\w+$/i.exec(target);
    const first = /^first\s+\w+(?:['’]s)?\s+(.+)$/i.exec(target);
    const slot = every?.[1] ?? first?.[1] ?? target;
    const explicit = /^(?:fields?|columns?)\s+(.+)$/i.exec(slot);
    const labels = (explicit?.[1] ?? slot).split(/\s+and\s+|,\s*/i);
    if (labels.length > 32) throw new QueryError('QUERY_TOO_COMPLEX');
    if (every || first || explicit || labels.some(label => field(label) !== undefined ||
        identifier.test(label.replace(/^@/, '')) && !/^(all|rows|records|items|data|values|everything)$/i.test(label)) ||
        target !== projection[1]) {
      add('select', labels, undefined, every ? 'all' : first ? 'first' : undefined);
    }
  }
  if (constraints.length || refs.length) return { constraints, refs, unavailable };
}

const matchesBinding = (rule, binding) =>
  rule.field === binding.field && rule.parameter === binding.parameter && rule.operator === binding.operator;

function validateFirstElement(stages, intent) {
  const path = [];
  let binding = intent.binding;
  for (const stage of stages) {
    if (stage.op === 'get') {
      const next = tokens(stage.path, true);
      if (binding && next.length) mismatch();
      path.push(...next);
      continue;
    }
    if (stage.op !== 'filter' || !binding || path.length) mismatch();
    let rule = stage;
    while (rule.operator === 'AND' && rule.conditions.length === 1) [rule] = rule.conditions;
    if (!matchesBinding(rule, binding)) mismatch();
    binding = undefined;
  }
  if (binding || path.length !== intent.path.length || path.some((part, index) => part !== intent.path[index])) mismatch();
}

// Compare source operands and the returned shape. A mention in a filter, or
// an aggregate alias spelling the requested field, cannot satisfy a projection.
export function validateIntent(plan, intent) {
  if (!intent) return;
  if (intent.unavailable) mismatch();
  if (intent.refs.length) {
    const read = new Set();
    authorizePlanFields(plan, [parts => {
      read.add(parts.slice(/^\d+$/.test(parts[0]) ? 1 : 0).join('.'));
      return true;
    }], 'QUERY_INTENT_MISMATCH');
    if (intent.refs.some(field => !read.has(field))) mismatch();
  }
  const pipeline = plan.version === 2;
  const stages = pipeline ? plan.pipeline : [plan];
  if (intent.firstElement) validateFirstElement(stages, intent.firstElement);
  const last = stages.at(-1);
  for (const { operation, fields, bindings, selection } of intent.constraints) {
    const filters = [];
    function predicate(step) {
      if (step.operator === 'AND') step.conditions.forEach(predicate);
      else filters.push(step);
    }
    for (const stage of stages.slice(0, -1)) {
      if (stage.op === 'get' && stage.path === 'data') continue;
      if (stage.op !== 'filter') mismatch();
      predicate(stage);
    }
    if (!pipeline) filters.push(...(plan.filters ?? []));
    if (filters.length !== bindings.length || bindings.some(binding => !filters.some(rule => matchesBinding(rule, binding)))) mismatch();
    if (operation !== 'select') {
      if (last.op !== operation || last.field !== fields[0] || !pipeline && plan.path !== 'data') mismatch();
      continue;
    }
    let outputs;
    if (last.op === 'select' && selection !== 'first') outputs = last.fields;
    if (!pipeline && last.op === 'filter' && plan.path === 'data' && last.field && selection !== 'first') outputs = [last.field];
    if (last.op === 'get' && selection !== 'all') {
      const path = tokens(last.path, true);
      const index = /^\d+$/.test(path[0]) ? path.shift() : undefined;
      if (selection === 'first' ? index === '0' : index === undefined) outputs = [path.join('.')];
    }
    if (!outputs || outputs.length !== fields.length || fields.some(field => !outputs.includes(field))) mismatch();
  }
}

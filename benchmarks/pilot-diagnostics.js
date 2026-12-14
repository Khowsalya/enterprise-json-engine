// Reports only fixed labels and vocabulary from the authorized synthetic fixture.
// Provider strings, prompts, error messages, credentials and literal operands stay in memory.
const operations = new Set(['get', 'filter', 'select', 'count', 'sum', 'avg', 'min', 'max',
  'groupBy', 'sort', 'topK', 'bottomK', 'distinct', 'limit', 'offset']);
const tools = new Set(['json_spec_list_keys', 'json_spec_get_value']);
const outcomes = new Set(['cannot_answer', 'clarification_required']);
const operators = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'between', 'dateRange',
  'includes', 'contains', 'startsWith', 'endsWith', 'isNull', 'isNotNull', 'AND', 'OR', 'NOT']);
const type = value => value === undefined ? 'unavailable' : value === null ? 'null' :
  Array.isArray(value) ? 'array' : typeof value;
const record = value => type(value) === 'object';
const known = (values, value) => values.has(value) ? value : 'unrecognized';

export function createPilotDiagnostics(data, expected, secret) {
  const names = new Map([['data', 'data'], ['records', 'records']]);
  function visit(schema) {
    for (const [name, child] of Object.entries(schema?.properties ?? {})) {
      names.set(name.toLowerCase(), name);
      visit(child);
    }
    if (schema?.items) visit(schema.items);
    schema?.anyOf?.forEach(visit);
  }
  visit(data.schema);

  function path(value) {
    if (typeof value !== 'string' || value.length > 512) return { kind: 'unavailable' };
    const segments = value.match(/\[(?:\d+|\*|["'][A-Za-z_$][\w$]*["'])\]|[A-Za-z_$][\w$]*|\$|\./g);
    if (!segments || segments.join('') !== value) return { kind: 'unrecognized-syntax' };
    let kind = 'recognized';
    const safe = segments.map(segment => {
      if (['.', '$', '[*]'].includes(segment)) return segment;
      if (/^\[\d+\]$/.test(segment)) {
        return Number(segment.slice(1, -1)) < data.size ? segment : '[out-of-range]';
      }
      const bracket = segment.startsWith('[');
      const key = bracket ? segment.slice(2, -2) : segment;
      const field = names.get(key.toLowerCase());
      if (!field || field.includes(secret)) { kind = 'unknown-field'; return bracket ? '["?"]' : '?'; }
      if (field !== key && kind === 'recognized') kind = 'case-mismatch';
      return bracket ? '["' + field + '"]' : field;
    }).join('');
    return { kind, path: safe };
  }

  function step(value, depth = 0) {
    if (!record(value)) return { kind: 'invalid-shape' };
    const candidate = {};
    if (Object.hasOwn(value, 'op')) candidate.op = known(operations, value.op);
    for (const key of ['path', 'field']) if (Object.hasOwn(value, key)) candidate[key] = path(value[key]);
    if (Array.isArray(value.fields)) candidate.fields = value.fields.slice(0, 10).map(path);
    if (depth < 2) for (const key of ['conditions', 'filters', 'aggregations']) {
      if (Array.isArray(value[key])) candidate[key] = value[key].slice(0, 4).map(item => step(item, depth + 1));
    }
    if (Object.hasOwn(value, 'operator')) {
      candidate.operator = known(operators, value.operator);
    }
    if (Object.hasOwn(value, 'value')) candidate.operandType = type(value.value);
    if (Object.hasOwn(value, 'parameter')) candidate.parameterPresent = true;
    return candidate;
  }

  function result(value, expandSingleton = true) {
    const info = { actualType: type(value) };
    if (value === expected && typeof value === 'string' && !value.includes(secret)) info.actual = expected;
    if (value === null || typeof value === 'boolean') info.actual = value;
    if (typeof value === 'number' && Number.isFinite(value) && !String(value).includes(secret)) info.actual = value;
    if (Array.isArray(value)) {
      info.length = value.length;
      if (expandSingleton && value.length === 1) info.singleton = result(value[0], false);
    }
    return info;
  }

  function candidate(text, stage) {
    if (typeof text !== 'string' || !text.trim()) return { kind: 'empty' };
    if (stage === 'prediction') {
      const trimmed = text.trim();
      const fenced = trimmed.startsWith('```');
      const unwrapped = fenced ? trimmed.replace(/^```[^\n]*\n|\n```$/g, '') : trimmed;
      const expression = unwrapped.replace(/^JSON\s?Path:\s*/, '');
      return { kind: 'jsonpath', fenced, multiline: expression.includes('\n'), reference: path(expression) };
    }
    if (stage === 'agent-turn') {
      const action = /^Action:\s*([^\r\n]+)\r?\nAction Input:\s*([^\r\n]+)/m.exec(text);
      const final = text.lastIndexOf('Final Answer:');
      return { kind: 'react', hasFinalAnswer: final !== -1, hasAction: /^Action:/m.test(text),
        ...(action && { tool: known(tools, action[1].trim()), reference: path(action[2].trim()) }),
        ...(final !== -1 && { final: candidate(text.slice(final + 'Final Answer:'.length), 'synthesis') }) };
    }
    let value;
    try { value = JSON.parse(text); }
    catch { return { kind: text.trim().startsWith('```') ? 'fenced-text' : 'invalid-json' }; }
    if (!record(value)) return { kind: 'invalid-shape', type: type(value) };
    const count = Object.keys(value).length;
    if (Object.hasOwn(value, 'outcome')) return { kind: 'outcome', outcome: known(outcomes, value.outcome), keyCount: count };
    if (stage !== 'plan') return Object.hasOwn(value, 'answer') ?
      { kind: 'answer', keyCount: count, ...result(value.answer) } : { kind: 'invalid-envelope', keyCount: count };
    return Array.isArray(value.pipeline) ? { kind: 'pipeline', version: value.version === 2 ? 2 : 'unrecognized',
      stageCount: value.pipeline.length, datasetPresent: Object.hasOwn(value, 'dataset'),
      stages: value.pipeline.slice(0, 10).map(item => step(item)) } : { kind: 'legacy', keyCount: count, ...step(value) };
  }

  return { candidate, path, result };
}

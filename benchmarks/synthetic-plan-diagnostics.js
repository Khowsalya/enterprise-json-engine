const operations = new Set(['get', 'filter', 'select', 'count', 'sum', 'avg', 'min', 'max',
  'groupBy', 'sort', 'topK', 'bottomK', 'distinct', 'limit', 'offset']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Only write vocabulary from the authorized fixture schema and fixed DSL labels.
// Provider-supplied values, aliases, dataset IDs and unrecognized names stay out of reports.
export function syntheticPlanDiagnostics(content, context, fixtureFields) {
  const properties = context.schema?.items?.properties ?? {};
  const visibleFields = Object.keys(fixtureFields).filter(field => Object.hasOwn(properties, field));
  const schema = { ...context.schemaStatus, rootType: context.schema?.type, rowType: context.schema?.items?.type,
    rowFieldCount: Object.keys(properties).length,
    procurementCost: Object.hasOwn(properties, 'procurementCost') ? properties.procurementCost.type : null };
  if (typeof content !== 'string' || content.length > 65_536) return { schema, candidate: { kind: 'unavailable' } };
  let plan;
  try { plan = JSON.parse(content); }
  catch { return { schema, candidate: { kind: 'invalid-json' } }; }
  if (!record(plan)) return { schema, candidate: { kind: 'invalid-shape' } };

  function reference(value, root = false) {
    if (typeof value !== 'string') return { kind: 'invalid-type' };
    if (root && value === 'data') return { kind: 'root', path: 'data' };
    // Keep the shape of recognizable mistakes while dropping literal indices and unknown names.
    const match = /^(?:(data)(?=\.|\[))?(?:(?:\[(\d+)\]|\.(\d+))(?:\.)?|\.)?([A-Za-z_$][\w$]*)$/.exec(value);
    const field = match && visibleFields.find(field => field.toLowerCase() === match[4].toLowerCase());
    if (!field) return { kind: 'redacted' };
    const [, prefix, bracketIndex, dotIndex, spelling] = match;
    const indexed = bracketIndex !== undefined || dotIndex !== undefined;
    if (!prefix && !indexed && value !== spelling) return { kind: 'redacted' };
    return { kind: spelling === field ? 'known-field' : 'case-mismatch',
      path: (prefix ?? '') + (indexed ? '[index]' : '') + (prefix || indexed ? '.' : '') + field };
  }

  function step(value, depth = 0) {
    if (!record(value)) return { kind: 'invalid-shape' };
    return {
      ...(Object.hasOwn(value, 'op') && { op: operations.has(value.op) ? value.op : 'unrecognized' }),
      ...(Object.hasOwn(value, 'field') && { field: reference(value.field) }),
      ...(Object.hasOwn(value, 'path') && { path: reference(value.path, true) }),
      ...(Array.isArray(value.fields) && { fields: value.fields.slice(0, 10).map(field => reference(field)) }),
      ...(depth < 2 && Array.isArray(value.aggregations) &&
        { aggregations: value.aggregations.slice(0, 4).map(item => step(item, depth + 1)) }),
      ...(depth < 2 && Array.isArray(value.conditions) &&
        { conditions: value.conditions.slice(0, 4).map(item => step(item, depth + 1)) }),
      ...(depth < 2 && Array.isArray(value.filters) && { filters: value.filters.slice(0, 4).map(item => step(item, depth + 1)) })
    };
  }

  const candidate = Array.isArray(plan.pipeline)
    ? { kind: 'pipeline', version: plan.version === 2 ? 2 : 'unrecognized', stageCount: plan.pipeline.length,
      ...(Object.hasOwn(plan, 'dataset') && { dataset: 'redacted' }),
      stages: plan.pipeline.slice(0, 10).map(stage => step(stage)) }
    : Object.hasOwn(plan, 'outcome') ? { kind: 'outcome' } : { kind: 'legacy', ...step(plan) };
  return { schema, candidate };
}

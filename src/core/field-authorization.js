import { tokens } from './path.js';
import { QueryError } from './query-error.js';

// Call after structural validation. Track where each stage gets its inputs
// without consulting the schema or looking at any row or parameter values.
export function authorizePlanFields(plan, checks, code) {
  function deny() {
    const error = new QueryError(code, 'Plan references an unauthorized field');
    error.validation = { reason: 'field_not_authorized' };
    throw error;
  }

  function access(shape, path, leaf = false) {
    if (shape.source) {
      const source = [...shape.source, ...path];
      if (!checks.every(check => check(source, leaf))) deny();
      return { source };
    }
    if (!path.length) return shape;
    const [key, ...rest] = path;
    const child = shape.items && /^\d+$/.test(key) ? shape.items : shape.fields?.get(key);
    if (!child) deny();
    return access(child, rest, leaf);
  }

  function item(shape) {
    return access(shape, ['0']);
  }

  function predicate(rule, row) {
    if (rule.conditions) {
      for (const condition of rule.conditions) predicate(condition, row);
    } else {
      access(row, tokens(rule.field), true);
    }
  }

  function aggregate(step, row) {
    if (step.field !== undefined) access(row, tokens(step.field), true);
    else if (step.op !== 'count') access(row, [], true);
    return {};
  }

  let shape = { source: [] };
  if (plan.version !== 2) {
    shape = access(shape, tokens(plan.path, true));
    if (plan.op === 'get') return;
    const row = item(shape);
    for (const filter of plan.filters ?? []) predicate(filter, row);
    if (plan.op === 'filter' && plan.field !== undefined) access(row, tokens(plan.field));
    if (plan.op !== 'filter') aggregate(plan, row);
    return;
  }

  for (const stage of plan.pipeline) {
    if (stage.op === 'get') {
      shape = access(shape, tokens(stage.path, true));
      continue;
    }
    const row = item(shape);
    switch (stage.op) {
      case 'filter':
        predicate(stage, row);
        break;
      case 'select':
        shape = { items: { fields: new Map(stage.fields.map(field => [field, access(row, [field])])) } };
        break;
      case 'groupBy': {
        const fields = new Map([[stage.field, access(row, [stage.field], true)]]);
        for (const entry of stage.aggregations) fields.set(entry.as, aggregate(entry, row));
        shape = { items: { fields } };
        break;
      }
      case 'sort':
      case 'topK':
      case 'bottomK':
      case 'distinct':
        if (stage.field !== undefined) access(row, tokens(stage.field), true);
        break;
      case 'limit':
      case 'offset':
        break;
      default:
        shape = aggregate(stage, row);
    }
  }
}

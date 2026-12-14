import { validatePlanSchema } from './static-schema.js';
import { enforceResult } from './plan.js';

// Accept only validated plans. Summaries contain fixed DSL operations and
// cannot be submitted to an executor as executable plans.
export function publicPlan(plan, schema = {}, options = {}) {
  const stages = plan.version === 2 ? plan.pipeline : [plan];
  const summary = () => ({ redacted: true, operations: stages.map(stage => stage.op) });
  const hasLiteral = step => Object.hasOwn(step, 'value') || step.conditions?.some(hasLiteral);
  if (plan.filters?.length || stages.some(stage => stage.op === 'groupBy' || hasLiteral(stage))) return summary();
  try {
    validatePlanSchema(plan, schema, { ...options, strictSchema: true, requireKnownFields: true });
  } catch {
    return summary();
  }
  return structuredClone(plan);
}

const commonAliases = ['count', 'sum', 'avg', 'min', 'max', 'total', 'average', 'minimum', 'maximum'];

export function publicValue(value, plan, question, options) {
  if (!value || typeof value !== 'object' || plan.version !== 2) return value;
  let providerAliases = new Set();
  let groupingKey;
  for (const stage of plan.pipeline) {
    if (stage.op !== 'groupBy') continue;
    const carriedAlias = providerAliases.has(stage.field);
    groupingKey = stage.field;
    providerAliases = new Set(stage.aggregations.map(aggregate => aggregate.as));
    if (carriedAlias) providerAliases.add(groupingKey);
  }
  if (!providerAliases.size) return value;

  const allowed = new Set([...commonAliases, ...(question.match(/[A-Za-z_$][\w$]*/g) ?? [])]);
  const reserved = new Set([...providerAliases].filter(alias => allowed.has(alias)));
  if (!providerAliases.has(groupingKey)) reserved.add(groupingKey);
  const renamed = new Map();
  let ordinal = 1;
  for (const alias of providerAliases) {
    if (allowed.has(alias)) continue;
    let name;
    do { name = `aggregate${ordinal++}`; } while (reserved.has(name));
    renamed.set(alias, name);
  }
  if (!renamed.size) return value;
  const project = row => {
    options.check?.();
    return Object.fromEntries(Object.entries(row).map(([key, entry]) => [renamed.get(key) ?? key, entry]));
  };
  return enforceResult(Array.isArray(value) ? value.map(project) : project(value), options);
}

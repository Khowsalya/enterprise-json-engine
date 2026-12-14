import { QueryError } from './query-error.js';

// A closed union. Never transport a provider's explanation or accept a hybrid plan.
export function nonExecutableOutcome(value) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'outcome')) return;
  const outcome = Object.getOwnPropertyDescriptor(value, 'outcome').value;
  if (![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Reflect.ownKeys(value).length !== 1 ||
      !['cannot_answer', 'clarification_required'].includes(outcome)) throw new QueryError('INVALID_QUERY_PLAN');
  return outcome;
}

export function executableCandidate(value) {
  const outcome = nonExecutableOutcome(value);
  if (outcome) throw new QueryError(outcome === 'cannot_answer' ? 'QUERY_UNSUPPORTED' : 'QUERY_CLARIFICATION_REQUIRED');
  return value;
}

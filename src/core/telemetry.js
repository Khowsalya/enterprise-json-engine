import { isAccessError, isResourceLimitError } from './query-error.js';

export const observePlanningWork = Symbol('observePlanningWork');
// Internal observer for the offline/live field-security harness. Events contain
// only fixed stage names and operations from structurally validated plans.
export const observePlanStage = Symbol('observePlanStage');

export function providerTransitions(attempts) {
  let repeatedProviderAttempts = 0;
  let fallbackAttempts = 0;
  for (let index = 1; index < attempts.length; index++) {
    const previous = attempts[index - 1];
    const current = attempts[index];
    if (previous.provider === current.provider && previous.model === current.model) repeatedProviderAttempts++;
    else fallbackAttempts++;
  }
  return { repeatedProviderAttempts, fallbackAttempts };
}

export function createTelemetry(enabled) {
  const totals = Object.create(null);
  const samples = [];
  function increment(key, amount = 1) { totals[key] = (totals[key] ?? 0) + amount; }
  return {
    recordWork(key, amount) { if (enabled) increment(key, amount); },
    record(start, result, error) {
      if (!enabled || isAccessError(error)) return;
      increment('queries');
      if (samples.length === 512) samples.shift();
      samples.push(performance.now() - start);
      const metrics = error?.planning ?? result?.metrics;
      if (error) {
        increment('failures');
        if (error.code === 'QUERY_CANCELLED') increment('cancellations');
        if (isResourceLimitError(error) || /^(QUERY|PLANNING|EXECUTION)_TIMEOUT$/.test(error.code ?? '')) {
          increment('budgetViolations');
        }
      }
      if (!error && result?.cached) increment('cacheHits');
      if (metrics?.deduplicated) increment('deduplicated');
    },
    read() {
      const sorted = samples.toSorted((a, b) => a - b);
      const percentile = p => sorted.length ? sorted[Math.ceil(sorted.length * p) - 1] : null;
      return { ...totals, cacheHitRate: totals.queries ? (totals.cacheHits ?? 0) / totals.queries : null,
        latencySamples: sorted.length, p50Ms: percentile(0.50), p95Ms: percentile(0.95) };
    },
    reset() {
      for (const key of Object.keys(totals)) delete totals[key];
      samples.length = 0;
    }
  };
}

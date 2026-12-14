import { AssertionError } from 'node:assert/strict';
import { QueryError } from '../../src/core/query-error.js';

export const livePlanningLimits = Object.freeze({
  maxTotalTimeMs: 40_000,
  timeoutMs: 15_000,
  aiBudget: Object.freeze({ maxPlanningTimeMs: 30_000 })
});

// Use around one request or a batch that shares one plan. Transport retries
// increase HTTP attempts, while corrections start another logical planner call.
export function startLiveDiagnostics(client, { correctionsEnabled = true } = {}) {
  const start = performance.now();
  const before = client.getTelemetry();
  return error => {
    const after = client.getTelemetry();
    const plannerCalls = (after.plannerCalls ?? 0) - (before.plannerCalls ?? 0);
    const errorCode = error instanceof QueryError ? error.code
      : error === undefined || error instanceof AssertionError ? 'ASSERTION_FAILED' : 'UNEXPECTED_ERROR';
    return {
      errorCode,
      maxTotalTimeMs: livePlanningLimits.maxTotalTimeMs,
      maxPlanningTimeMs: livePlanningLimits.aiBudget.maxPlanningTimeMs,
      timeoutMs: livePlanningLimits.timeoutMs,
      elapsedMs: Number((performance.now() - start).toFixed(2)),
      plannerCalls,
      httpAttempts: (after.providerAttempts ?? 0) - (before.providerAttempts ?? 0),
      correctionAttempts: correctionsEnabled ? Math.max(0, plannerCalls - 1) : 0,
      providerFailureCodes: error instanceof QueryError ? error.planning?.providerFailureCodes?.filter(Boolean) ?? [] : []
    };
  };
}

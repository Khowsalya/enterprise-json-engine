import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { barrier, expectedTotal, floorPlan, floorQuestion, levels, mockGeminiOptions, mockGeminiResponse,
  msmeRows, observedClient, waitForBatch } from '../examples/msme-credit/concurrency-fixtures.js';

const providerDelayMs = 15;
const pricing = { inputPerMillion: 1, outputPerMillion: 2 };
const rows = msmeRows(0, 24);
const seedFloor = 20_000;
const bindingFloors = [5000, 25_000, 50_000, 70_000, 95_000, 125_000];
const expectedByFloor = new Map([seedFloor, ...bindingFloors].map(floor => [floor, expectedTotal(rows, floor)]));
const phases = ['cold', 'warmExact', 'warmParameterized'];
const round = value => Number(value.toFixed(3));
const percentile = (values, fraction) => values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];

async function measure(size, mode) {
  let httpStarts = 0;
  let activeMockHttpAttempts = 0;
  let workload;
  const fetchImpl = async (_url, { signal }) => {
    httpStarts++;
    activeMockHttpAttempts++;
    try {
      await workload.release.promise;
      signal.throwIfAborted();
      return mockGeminiResponse(floorPlan);
    } finally { activeMockHttpAttempts--; }
  };
  const client = observedClient(mockGeminiOptions(fetchImpl, { pricing, timeoutMs: 40_000, maxTotalTimeMs: 60_000,
    aiBudget: { maxPlanningTimeMs: 50_000 } }), () => workload.waiting.arrive());

  async function wave(phase, totalRequests, independent = false) {
    const cold = phase === 'cold';
    workload = { waiting: barrier(totalRequests), release: Promise.withResolvers() };
    httpStarts = 0;
    client.resetTelemetry();
    const heapBeforeBytes = process.memoryUsage().heapUsed;
    const started = performance.now();
    const latencies = [];
    const outcomes = Promise.all(Array.from({ length: totalRequests }, async (_, index) => {
      const floor = phase === 'warmParameterized' ? bindingFloors[index % bindingFloors.length] : seedFloor;
      const start = performance.now();
      try {
        const result = await client.ask(rows, floorQuestion, { parameters: { floor }, ...(independent && { cache: false }) });
        return { correct: result.value === expectedByFloor.get(floor), metrics: result.metrics };
      } catch (error) { return { errorCode: error.code ?? 'UNEXPECTED_ERROR', metrics: error.planning }; }
      finally { latencies.push(performance.now() - start); }
    }));
    let heapWhileWaitingBytes = null;
    try {
      if (cold) {
        await waitForBatch(workload.waiting, outcomes);
        heapWhileWaitingBytes = process.memoryUsage().heapUsed;
        await delay(providerDelayMs);
      }
    } finally { workload.release.resolve(); }
    const results = await outcomes;
    const durationMs = performance.now() - started;
    const heapAfterBytes = process.memoryUsage().heapUsed;
    const telemetry = client.getTelemetry();
    const metrics = results.map(result => result.metrics).filter(Boolean);
    const reported = metrics.flatMap(metric => metric.providerAttempts ?? []);
    const allAttemptUsage = key => httpStarts === reported.length && reported.every(attempt => Number.isFinite(attempt[key]))
      ? reported.reduce((sum, attempt) => sum + attempt[key], 0) : null;
    const successfulRequests = results.filter(result => !result.errorCode).length;
    const correct = results.filter(result => result.correct).length;
    const report = { totalRequests, successfulRequests, failedRequests: totalRequests - successfulRequests,
      correct, queryAccuracy: correct / totalRequests,
      logicalPlannerCalls: telemetry.plannerCalls ?? 0, actualHttpAttempts: httpStarts,
      providerRetries: telemetry.repeatedProviderAttempts ?? 0, deduplicatedRequests: telemetry.deduplicated ?? 0,
      exactCacheHits: metrics.filter(metric => metric.cacheType === 'exact').length,
      parameterizedCacheHits: metrics.filter(metric => metric.cacheType === 'parameterized').length,
      inputTokens: allAttemptUsage('inputTokens'), outputTokens: allAttemptUsage('outputTokens'),
      estimatedAiCostUsd: allAttemptUsage('estimatedCostUSD'),
      p50Ms: round(percentile(latencies, 0.5)), p95Ms: round(percentile(latencies, 0.95)),
      wallClockMs: round(durationMs), throughputRps: round(totalRequests * 1000 / durationMs),
      heapBeforeBytes, heapWhileWaitingBytes, heapAfterBytes,
      heapDeltaBytes: heapAfterBytes - heapBeforeBytes, activeMockHttpAttempts,
      remainingInFlightEntries: null };
    assert.equal(report.actualHttpAttempts, telemetry.providerAttempts ?? 0);
    assert.equal(report.actualHttpAttempts, cold ? independent ? totalRequests : 1 : 0);
    assert.equal(report.logicalPlannerCalls, report.actualHttpAttempts);
    assert.equal(report.providerRetries, 0);
    assert.equal(report.deduplicatedRequests, cold && !independent ? totalRequests - 1 : 0);
    assert.equal(report.exactCacheHits, phase === 'warmExact' ? totalRequests : 0);
    assert.equal(report.parameterizedCacheHits, phase === 'warmParameterized' ? totalRequests : 0);
    assert.equal(report.activeMockHttpAttempts, 0);
    assert.equal(report.queryAccuracy, 1, JSON.stringify(results.filter(result => result.errorCode).map(result => result.errorCode)));
    return report;
  }

  const independent = mode === 'independent';
  const report = { cold: await wave('cold', size, independent) };
  // Warm-cache workloads use the same cache behavior. Prime the independent arm outside measurement.
  if (independent) await wave('cold', 1);
  report.warmExact = await wave('warmExact', size);
  report.warmParameterized = await wave('warmParameterized', size);
  return report;
}

function difference(shared, independent) {
  const avoided = independent.actualHttpAttempts - shared.actualHttpAttempts;
  return { httpAttemptsAvoided: avoided,
    httpReductionPercent: independent.actualHttpAttempts ? round(100 * avoided / independent.actualHttpAttempts) : null,
    logicalPlannerCallsAvoided: independent.logicalPlannerCalls - shared.logicalPlannerCalls,
    p50MsSaved: round(independent.p50Ms - shared.p50Ms), p95MsSaved: round(independent.p95Ms - shared.p95Ms),
    wallClockMsSaved: round(independent.wallClockMs - shared.wallClockMs),
    throughputRpsGained: round(shared.throughputRps - independent.throughputRps),
    estimatedAiCostUsdSaved: shared.estimatedAiCostUsd !== null && independent.estimatedAiCostUsd !== null
      ? Number((independent.estimatedAiCostUsd - shared.estimatedAiCostUsd).toFixed(8)) : null };
}

// Exercise both paths before measuring the first batch.
await measure(10, 'shared');
await measure(10, 'independent');

console.log(JSON.stringify({ node: process.version, providerDelayMs, rows: rows.length,
  pricing, tokenSource: 'mock Gemini response usage metadata',
  baseline: 'cache:false for cold independent planning, cache primed for warm batches',
  remainingInFlightEntries: 'unavailable through the public API', providerRetries: 'disabled for benchmark' }));
for (const [index, size] of levels.entries()) {
  // Alternate order to spread JIT and garbage collection effects across the two arms.
  const first = index % 2 === 0 ? 'shared' : 'independent';
  const second = first === 'shared' ? 'independent' : 'shared';
  const results = { [first]: await measure(size, first), [second]: await measure(size, second) };
  const comparison = Object.fromEntries(phases.map(phase => [phase, difference(results.shared[phase], results.independent[phase])]));
  console.log(JSON.stringify({ concurrency: size, ...results, comparison }));
}

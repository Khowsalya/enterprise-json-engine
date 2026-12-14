import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { barrier, expectedTotal, liveLevels, mockGeminiOptions, mockGeminiResponse, msmeRows,
  observedClient, totalPlan, totalQuestion, waitForBatch } from './concurrency-fixtures.js';
import { livePlanningLimits, startLiveDiagnostics } from './planning-diagnostics.js';

async function runWave(size, live, credentials) {
  const waiting = barrier(size);
  const gate = Promise.withResolvers();
  let httpAttempts = 0;
  const transport = async (url, init) => {
    httpAttempts++;
    await gate.promise;
    init.signal.throwIfAborted();
    // Guard the live call count even if deduplication regresses.
    if (httpAttempts !== 1) throw new Error('Unexpected duplicate Gemini attempt');
    if (live) return fetch(url, init);
    await delay(10, undefined, { signal: init.signal });
    return mockGeminiResponse(totalPlan);
  };
  const options = live ? { provider: 'gemini', ...credentials, fetchImpl: transport,
    telemetry: true, maxRetries: 0, maxCorrections: 0, ...livePlanningLimits,
    aiBudget: { ...livePlanningLimits.aiBudget, maxAICalls: 1 } } : mockGeminiOptions(transport);
  const client = observedClient(options, () => waiting.arrive());
  const snapshots = Array.from({ length: size }, (_, index) => msmeRows(index * 100));
  const ask = () => Promise.allSettled(snapshots.map(rows => client.ask(rows, totalQuestion)));
  const checkResults = (outcomes, cacheType) => outcomes.map((outcome, index) => {
    if (outcome.status === 'rejected') throw outcome.reason;
    const result = outcome.value;
    assert.equal(result.value, expectedTotal(snapshots[index]));
    assert.equal(result.metrics.cacheType, cacheType);
    return result.metrics;
  });
  const diagnostics = live && startLiveDiagnostics(client, { correctionsEnabled: false });
  try {
    const cold = ask();
    try { await waitForBatch(waiting, cold); }
    finally { gate.resolve(); }
    const coldMetrics = checkResults(await cold, null);
    const warmMetrics = checkResults(await ask(), 'exact');
    const plannerCalls = coldMetrics.reduce((sum, metrics) => sum + metrics.plannerCalls, 0);
    const deduplicated = coldMetrics.filter(metrics => metrics.deduplicated).length;
    assert.equal(plannerCalls, 1);
    assert.equal(httpAttempts, 1);
    assert.equal(deduplicated, size - 1);
    assert.equal(warmMetrics.reduce((sum, metrics) => sum + metrics.httpAttempts, 0), 0);
    console.log(JSON.stringify({ mode: live ? 'live Gemini' : 'mock Gemini', concurrent: size,
      correctCold: coldMetrics.length, correctWarm: warmMetrics.length, plannerCalls, httpAttempts, deduplicated }));
    return true;
  } catch (error) {
    if (!diagnostics) throw error;
    console.error(JSON.stringify({ mode: 'live Gemini', concurrent: size, ...diagnostics(error) }));
    return false;
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== '--live')) throw new Error('Use --live or omit flags for offline mode');
  const live = args.includes('--live');
  let credentials;
  if (live) {
    const { GEMINI_API_KEY: apiKey, GEMINI_MODEL: model } = process.env;
    if (!apiKey || !model) throw new Error('Set GEMINI_API_KEY and GEMINI_MODEL before running with --live');
    credentials = { apiKey, model };
  }
  // Run sequentially. A rate limit or any other failure ends the run without retries.
  for (const size of liveLevels) {
    if (!await runWave(size, live, credentials)) {
      process.exitCode = 1;
      break;
    }
  }
}

try { await main(); }
catch (error) {
  console.error(error.code ?? error.message);
  process.exitCode = 1;
}

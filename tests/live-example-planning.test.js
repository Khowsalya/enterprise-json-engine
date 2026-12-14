import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient } from '../src/server/index.js';
import { barrier, mockGeminiResponse, observedClient, waitForBatch } from '../examples/msme-credit/concurrency-fixtures.js';
import { livePlanningLimits, startLiveDiagnostics } from '../examples/msme-credit/planning-diagnostics.js';

function controlledClock(t) {
  let now = 0;
  const timers = [];
  t.mock.method(performance, 'now', () => now);
  t.mock.method(AbortSignal, 'timeout', duration => {
    const controller = new AbortController();
    timers.push({ duration, expires: now + duration, controller });
    return controller.signal;
  });
  return {
    durations: () => timers.map(timer => timer.duration),
    advance(ms) {
      now += ms;
      for (const { expires, controller } of timers) {
        if (expires <= now) controller.abort(new DOMException('Mock deadline', 'TimeoutError'));
      }
    }
  };
}

const gemini = { provider: 'gemini', apiKey: 'synthetic-key', model: 'synthetic-model', telemetry: true };

for (const live of [false, true]) {
  test(`slow restricted Gemini response with ${live ? 'live example' : 'default'} deadlines`, async t => {
    const clock = controlledClock(t);
    const client = createJsonQueryClient({
      ...gemini, ...(live && livePlanningLimits), maxRetries: 0, maxCorrections: 0,
      async fetchImpl(_url, { signal }) {
        clock.advance(3500);
        signal.throwIfAborted();
        return mockGeminiResponse({ op: 'get', path: 'data[0].PAN' });
      }
    });
    client.registerDataset({ id: 'items', data: [{ PAN: 'synthetic-PAN', amount: 2 }],
      policy: { deniedPaths: ['data[*].PAN'] } });
    await assert.rejects(client.ask({ dataset: 'items', question: 'Return the PAN of each item' }), error => {
      assert.equal(error.code, live ? 'INVALID_QUERY_PLAN' : 'PLANNING_TIMEOUT');
      assert.deepEqual(error.planning.rejections, live ? ['validation'] : []);
      assert.equal(error.planning.httpAttempts, 1);
      return true;
    });
    assert.deepEqual(clock.durations(), live ? [40_000, 30_000, 15_000] : [8000, 3000, 3000]);
    assert.equal(client.cacheSize, 0);
  });
}

test('shared live planning keeps its original deadline across a retry and a correction', { timeout: 5000 }, async t => {
  const clock = controlledClock(t);
  const waiters = barrier(2);
  const gate = Promise.withResolvers();
  const upstreamDetail = 'SYNTHETIC_PRIVATE_PROVIDER_BODY';
  let attempts = 0;
  const client = observedClient({
    ...gemini, ...livePlanningLimits, maxRetries: 1, retryDelayMs: 0,
    // Allow three HTTP attempts in this test to exercise both recovery paths.
    aiBudget: { ...livePlanningLimits.aiBudget, maxAICalls: 3, maxTotalInputTokens: 12_000,
      maxTotalOutputTokens: 3000 },
    async fetchImpl(_url, { body, signal }) {
      attempts++;
      if (attempts === 1) {
        await gate.promise;
        clock.advance(9000);
        return new Response(upstreamDetail, { status: 429 });
      }
      if (attempts === 2) {
        clock.advance(9000);
        return mockGeminiResponse({ op: 'invalid' });
      }
      assert.match(JSON.parse(body).contents[0].parts[0].text, /Previous plan was invalid/);
      clock.advance(12_000);
      signal.throwIfAborted();
      return mockGeminiResponse({ op: 'sum', path: 'data' });
    }
  }, () => waiters.arrive());

  const diagnostics = startLiveDiagnostics(client);
  const outcomes = Promise.allSettled([[2], [4]].map(rows => client.ask(rows, 'Sum the values')));
  try { await waitForBatch(waiters, outcomes); }
  finally { gate.resolve(); }
  const [owner, joined] = await outcomes;
  for (const outcome of [owner, joined]) {
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.reason.code, 'PLANNING_TIMEOUT');
  }
  assert.equal(joined.reason.planning.deduplicated, true);
  assert.deepEqual(clock.durations(), [40_000, 40_000, 30_000, 15_000, 15_000, 12_000]);
  assert.equal(client.cacheSize, 0);
  const { providerFailureCodes, ...summary } = diagnostics(owner.reason);
  assert.deepEqual(summary, { errorCode: 'PLANNING_TIMEOUT', maxTotalTimeMs: 40_000,
    maxPlanningTimeMs: 30_000, timeoutMs: 15_000, elapsedMs: 30_000, plannerCalls: 2,
    httpAttempts: 3, correctionAttempts: 1 });
  assert.equal(providerFailureCodes[0], 'PROVIDER_RATE_LIMITED');
  assert.doesNotMatch(JSON.stringify(diagnostics(owner.reason)), /SYNTHETIC_PRIVATE_PROVIDER_BODY|synthetic-key|Sum the values/);
});

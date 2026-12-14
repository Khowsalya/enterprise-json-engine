import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient } from '../src/index.js';
import { createCoreClient } from '../src/core/client.js';
import { inheritedDeadline, queryDeadline } from '../src/core/deadline.js';

function planningHarness(options = {}) {
  const started = Promise.withResolvers();
  const response = Promise.withResolvers();
  let calls = 0;
  const client = createCoreClient({
    ...options,
    llm: (_prompt, _report, { signal }) => {
      calls++;
      started.resolve(signal);
      return response.promise;
    }
  });
  return {
    client, started: started.promise, response, get calls() { return calls; },
    ask(data, controller = new AbortController(), overrides = {}) {
      const waiting = Promise.withResolvers();
      const limit = queryDeadline({ signal: controller.signal });
      const result = client.ask(data, 'total', {
        ...overrides, signal: controller.signal,
        [inheritedDeadline]: { ...limit, wait(promise) { waiting.resolve(); return limit.wait(promise); } }
      });
      return { result, waiting: waiting.promise, controller };
    }
  };
}
const sum = '{"op":"sum","path":"data"}';

test('a query timeout aborts orphaned Gemini planning before the next request', async () => {
  const queryTimeout = new AbortController();
  const started = Promise.withResolvers();
  const lateResponse = Promise.withResolvers();
  const originalTimeout = AbortSignal.timeout;
  const timeout = test.mock.method(AbortSignal, 'timeout', duration =>
    duration === 8000 ? queryTimeout.signal : originalTimeout(duration));
  let calls = 0;
  const response = () => Response.json({
    candidates: [{ content: { parts: [{ text: sum }] } }]
  });
  const client = createJsonQueryClient({
    provider: 'gemini', apiKey: 'synthetic', model: 'test', maxRetries: 0,
    aiBudget: { maxPlanningTimeMs: 30000 },
    fetchImpl: async (_url, { signal }) => {
      if (++calls > 1) return response();
      started.resolve(signal);
      return lateResponse.promise;
    }
  });
  client.registerDataset({ id: 'items', data: [2] });
  const ask = () => client.ask({ dataset: 'items', question: 'total' });
  const failed = assert.rejects(ask(), error => {
    assert.equal(error.code, 'QUERY_TIMEOUT');
    assert.equal(error.planning.plannerCalls, 1);
    assert.equal(error.planning.httpAttempts, 1);
    return true;
  });
  try {
    const signal = await started.promise;
    queryTimeout.abort();
    await failed;
    assert.equal(signal.aborted, true);
    assert.equal(client.cacheSize, 0);
  } finally {
    timeout.mock.restore();
    lateResponse.resolve(response());
  }
  const next = await ask();
  assert.equal(next.value, 2);
  assert.equal(next.metrics.plannerCalls, 1);
  assert.equal(next.metrics.deduplicated, false);
  assert.equal(next.metrics.cacheType, null);
  assert.equal((await ask()).metrics.cacheType, 'exact');
  assert.equal(calls, 2);
});

test('provider attempt timeout has its own error code', async () => {
  const providerTimeout = new AbortController();
  const originalTimeout = AbortSignal.timeout;
  const timeout = test.mock.method(AbortSignal, 'timeout', duration =>
    duration === 50 ? providerTimeout.signal : originalTimeout(duration));
  try {
    const client = createJsonQueryClient({
      provider: 'gemini', apiKey: 'synthetic', model: 'test', maxRetries: 0, timeoutMs: 50,
      fetchImpl: async (_url, { signal }) => {
        providerTimeout.abort(new DOMException('mock timeout', 'TimeoutError'));
        signal.throwIfAborted();
      }
    });
    await assert.rejects(client.ask([1], 'total'), { code: 'PROVIDER_TIMEOUT' });
  } finally {
    timeout.mock.restore();
  }
});

test('a Gemini correction shares the original HTTP call budget with retries', async () => {
  let calls = 0;
  const client = createJsonQueryClient({
    provider: 'gemini', apiKey: 'synthetic', model: 'test', maxRetries: 0,
    aiBudget: { maxAICalls: 1 },
    fetchImpl: async () => {
      calls++;
      return Response.json({ candidates: [{ content: { parts: [{ text: '{"op":"invalid"}' }] } }] });
    }
  });
  await assert.rejects(client.ask([1], 'total'), error => {
    assert.equal(error.code, 'AI_CALL_BUDGET_EXCEEDED');
    assert.equal(error.planning.plannerCalls, 2);
    assert.equal(error.planning.httpAttempts, 1);
    assert.deepEqual(error.planning.rejections, ['validation']);
    return true;
  });
  assert.equal(calls, 1);
});

test('shares planning and executes each snapshot independently', async () => {
  const harness = planningHarness();
  const producer = harness.ask([100]);
  const planningSignal = await harness.started;
  const callers = [harness.ask([2]), harness.ask([7])];
  await Promise.all(callers.map(caller => caller.waiting));
  const rejection = assert.rejects(producer.result, { code: 'QUERY_CANCELLED' });
  producer.controller.abort();
  await rejection;
  assert.equal(planningSignal.aborted, false);
  harness.response.resolve(sum);
  const results = await Promise.all(callers.map(caller => caller.result));
  assert.equal(harness.calls, 1);
  assert.deepEqual(results.map(result => result.value), [2, 7]);
  assert.ok(results.every(result => result.metrics.deduplicated));
  const hits = await Promise.all([[5], [20]].map(data => harness.client.ask(data, 'total')));
  assert.deepEqual(hits.map(hit => [hit.value, hit.metrics.cacheType]), [[5, 'exact'], [20, 'exact']]);
  assert.equal(harness.calls, 1);
});

test('cancelling a joined waiter leaves the initiator and another waiter active', async () => {
  const harness = planningHarness();
  const producer = harness.ask([4]);
  await harness.started;
  const cancelled = harness.ask([6]);
  const survivor = harness.ask([8]);
  await Promise.all([cancelled.waiting, survivor.waiting]);
  const rejection = assert.rejects(cancelled.result, { code: 'QUERY_CANCELLED' });
  cancelled.controller.abort();
  await rejection;
  harness.response.resolve(sum);
  assert.deepEqual((await Promise.all([producer.result, survivor.result])).map(result => result.value), [4, 8]);
  assert.equal(harness.calls, 1);
});

test('rejects all joined callers on provider failure and removes the pending entry', async () => {
  const harness = planningHarness();
  const producer = harness.ask([1]);
  await harness.started;
  const waiter = harness.ask([2]);
  await waiter.waiting;
  const failures = Promise.all([producer, waiter].map(caller =>
    assert.rejects(caller.result, { code: 'PROVIDER_UNAVAILABLE' })));
  harness.response.reject(new Error('mock provider failure'));
  await failures;
  assert.equal(harness.calls, 1);
  assert.equal(harness.client.cacheSize, 0);
  await assert.rejects(harness.client.ask([3], 'total'), { code: 'PROVIDER_UNAVAILABLE' });
  assert.equal(harness.calls, 2);
});

test('expires shared planning independently and never caches a late provider response', async () => {
  const deadline = new AbortController();
  // Control the deadline signal so joining and expiry do not depend on scheduling.
  const originalTimeout = AbortSignal.timeout;
  const harness = planningHarness({ aiBudget: { maxPlanningTimeMs: 7000 } });
  const mock = test.mock.method(AbortSignal, 'timeout', duration =>
    duration < 8000 ? deadline.signal : originalTimeout(duration));
  try {
    const producer = harness.ask([1]);
    const signal = await harness.started;
    const waiter = harness.ask([2]);
    await waiter.waiting;
    const failures = Promise.all([producer, waiter].map(caller =>
      assert.rejects(caller.result, { code: 'PLANNING_TIMEOUT' })));
    deadline.abort();
    await failures;
    assert.equal(signal.aborted, true);
    assert.equal(harness.calls, 1);
    harness.response.resolve(sum);
    assert.equal(harness.client.cacheSize, 0);
  } finally { mock.mock.restore(); }
  assert.equal((await harness.client.ask([3], 'total')).value, 3);
  assert.equal(harness.calls, 2);
});

test('a snapshot execution failure cannot poison a valid concurrent caller', async () => {
  const harness = planningHarness({ maxResults: 1, maxCorrections: 0 });
  const producer = harness.ask([1, 2]);
  await harness.started;
  const waiter = harness.ask([3]);
  await waiter.waiting;
  const failure = assert.rejects(producer.result, { code: 'RESULT_LIMIT_EXCEEDED' });
  harness.response.resolve('{"op":"get","path":"data"}');
  assert.deepEqual((await waiter.result).value, [3]);
  await failure;
  assert.equal(harness.calls, 1);
});

test('executes trusted exact-question templates without a provider', async () => {
  const client = createJsonQueryClient({ templates: new Map([
    ['total', { op: 'sum', path: 'data' }]
  ]) });
  const result = await client.ask([1, 2], 'total');
  assert.equal(result.value, 3);
  assert.equal(result.metrics.cacheType, 'template');
  assert.equal(result.metrics.plannerCalls, 0);
});
test('reuses a parameterized plan while rebinding the current request values', async () => {
  let calls = 0;
  const client = createJsonQueryClient({
    llm: async () => {
      calls++;
      return JSON.stringify({ version: 2, pipeline: [
        { op: 'filter', field: 'value', operator: 'gte', parameter: 'threshold' }, { op: 'count' }
      ] });
    }
  });
  const data = [{ value: 1 }, { value: 3 }];
  assert.equal((await client.ask(data, 'count above threshold', { parameters: { threshold: 1 } })).value, 2);
  const hit = await client.ask(data, 'count above threshold', { parameters: { threshold: 2 } });
  assert.equal(hit.value, 1);
  assert.equal(hit.metrics.cacheType, 'parameterized');
  assert.equal(calls, 1);
});
test('rebinds nested parameters concurrently without changing the cached plan', async () => {
  let calls = 0;
  const client = createJsonQueryClient({
    maxCorrections: 0,
    llm: async () => {
      calls++;
      return JSON.stringify({ version: 2, pipeline: [
        { op: 'filter', operator: 'AND', conditions: [
          { field: 'value', operator: 'between', parameter: 'range' },
          { field: 'category', operator: 'eq', parameter: 'category' }
        ] }, { op: 'sum', field: 'value' }
      ] });
    }
  });
  const ask = (data, parameters) => client.ask(data, 'sum in range for category', { parameters });
  const data = [{ value: 1, category: 'A' }, { value: 3, category: 'B' }];
  const seed = await ask(data, { range: [0, 1], category: 'A' });
  assert.equal(seed.value, 1);
  const params = { range: [2, 4], category: 'B' };
  const pending = ask(data, params);
  params.range[1] = 2;
  const results = await Promise.all([pending, ask([{ value: 4, category: 'A' }], { range: [4, 4], category: 'A' })]);
  assert.deepEqual(results.map(result => [result.value, result.metrics.cacheType]), [
    [3, 'parameterized'], [4, 'parameterized']
  ]);
  await assert.rejects(ask(data, { range: ['2', '4'], category: 'B' }), { code: 'INVALID_QUERY_PLAN' });
  assert.equal((await ask(data, { range: [0, 1], category: 'A' })).value, 1);
  assert.equal(calls, 2); // A different type signature never reuses the numeric-range plan.
});

test('request overrides can tighten resource limits but cannot raise or clear client ceilings', async () => {
  let calls = 0;
  const client = createJsonQueryClient({
    maxResults: 2, maxTotalTimeMs: 2000, maxIntermediateRows: 2,
    aiBudget: { maxAICalls: 1, maxInputBytes: 16000 },
    llm: async () => { calls++; return 'bad'; }
  });
  for (const overrides of [{ maxResults: 3 }, { maxTotalTimeMs: 2001 }, { maxIntermediateRows: 3 },
    { countTokens: () => 0 }, { maxProviderResponseBytes: 300000 }, { policies: [] }]) {
    await assert.rejects(client.ask([1], 'count', overrides), { code: 'INVALID_OPTION' });
  }
  for (const aiBudget of [{ maxAICalls: 2 }, { maxAICalls: undefined }, null, { countTokens: () => 0 }]) {
    await assert.rejects(client.ask([1], 'count', { aiBudget }), { code: 'INVALID_BUDGET' });
  }
  assert.equal(calls, 0);
  await assert.rejects(client.ask([1], 'count', { aiBudget: { maxInputBytes: 15000 } }),
    { code: 'AI_CALL_BUDGET_EXCEEDED' });
  assert.equal(calls, 1);
});

test('managed query cancellation releases the named request', async () => {
  const client = createJsonQueryClient({
    llm: async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return '{"op":"count","path":"data"}';
    }
  });
  client.registerDataset({ id: 'items', data: [1] });
  const waiting = client.ask({ dataset: 'items', question: 'count', requestId: 'first' });
  const rejection = assert.rejects(waiting, { code: 'QUERY_CANCELLED' });
  assert.equal(client.cancel('first'), true);
  await rejection;
  assert.equal(client.cancel('first'), false);
});

test('reserves estimated cost before sending a provider request', async () => {
  const client = createJsonQueryClient({
    provider: 'openai', apiKey: 'synthetic', model: 'test', aiBudget: { maxCostUSD: 0 },
    pricing: { inputPerMillion: 1, outputPerMillion: 2 },
    fetchImpl: async () => assert.fail('Provider should not be called')
  });
  await assert.rejects(client.ask([1], 'count'), { code: 'COST_BUDGET_EXCEEDED' });
});

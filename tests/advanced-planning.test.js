import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient } from '../src/server/index.js';
import { inheritedDeadline, queryDeadline } from '../src/core/deadline.js';
import { applicants, cases } from '../examples/msme-credit/advanced-cases.js';

function geminiPlan(plan, usageMetadata) {
  return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }], usageMetadata });
}

function datasetClient(options) {
  const client = createJsonQueryClient({
    provider: 'gemini', apiKey: 'synthetic-key', model: 'synthetic-model', maxRetries: 0,
    telemetry: true, ...options
  });
  client.registerDataset({ id: 'applicants', data: applicants, complete: true });
  return client;
}

const ask = (client, scenario, signal) => client.ask({
  dataset: 'applicants', question: scenario.question, signal
});

for (const scenario of cases) {
  test('offline execution of ' + scenario.name, () => {
    const client = datasetClient({ fetchImpl: () => assert.fail('Direct plan must not use AI') });
    const value = client.execute({ dataset: 'applicants', plan: scenario.plan });
    assert.deepEqual(scenario.normalize(value), scenario.expected);
  });
}

test('Gemini prompt supplies valid advanced DSL examples and mocked plans execute and cache', async () => {
  const examples = [
    /"op":"groupBy","field":"category","aggregations"/, /"op":"avg","field":"amount","as":"average"/,
    /"op":"max","field":"amount"/, /"op":"topK","field":"amount","value":3/,
    /"op":"sort","field":"total","direction":"desc"/, /"op":"limit","value":2/,
    /"op":"select","fields":\["category"\]/, /"op":"distinct","field":"category"/
  ];
  let next = 0;
  const client = datasetClient({
    fetchImpl: async (_url, { body }) => {
      const prompt = JSON.parse(body).contents[0].parts[0].text;
      for (const syntax of examples) assert.match(prompt, syntax);
      assert.equal(JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)).question, cases[next].question);
      return geminiPlan(cases[next++].plan);
    }
  });
  for (const scenario of cases) {
    const first = await ask(client, scenario);
    assert.deepEqual(scenario.normalize(first.value), scenario.expected);
    assert.deepEqual([first.cached, first.metrics.plannerCalls, first.metrics.httpAttempts], [false, 1, 1]);
    assert.deepEqual([first.metrics.inputTokens, first.metrics.outputTokens, first.metrics.estimatedCostUSD], [null, null, null]);
    const repeated = await ask(client, scenario);
    assert.deepEqual([repeated.metrics.cacheType, repeated.metrics.plannerCalls, repeated.metrics.httpAttempts], ['exact', 0, 0]);
  }
  const metrics = client.getTelemetry();
  assert.deepEqual([metrics.queries, metrics.cacheHits, metrics.plannerCalls, metrics.providerAttempts],
    [2 * cases.length, cases.length, cases.length, cases.length]);
});

test('corrects an invalid advanced plan without weakening validation or caching the rejection', async () => {
  const scenario = cases.find(item => item.name === 'TopK');
  let requests = 0;
  const client = datasetClient({
    fetchImpl: async (_url, { body }) => {
      if (++requests === 1) {
        return geminiPlan({ version: 2, pipeline: [{ op: 'topK', field: 'turnover', k: 3 }] });
      }
      assert.match(JSON.parse(body).contents[0].parts[0].text, /Previous plan was invalid/);
      return geminiPlan(scenario.plan, { promptTokenCount: 15, candidatesTokenCount: 5 });
    }
  });
  const result = await ask(client, scenario);
  assert.deepEqual(scenario.normalize(result.value), scenario.expected);
  assert.deepEqual([result.metrics.plannerCalls, result.metrics.httpAttempts], [2, 2]);
  assert.deepEqual([result.metrics.inputTokens, result.metrics.outputTokens], [null, null]);
  const warm = await ask(client, scenario);
  assert.deepEqual(warm.plan, { redacted: true, operations: ['topK'] });
  assert.deepEqual(scenario.normalize(warm.value), scenario.expected);
  assert.equal(warm.metrics.cacheType, 'exact');
  assert.equal(requests, 2);
});

test('provider failures are safe, stay cold, and recover to an exact cache hit', async () => {
  const scenario = cases[4];
  const secret = 'confidential-upstream-detail';
  const replies = [
    () => new Response(secret, { status: 429 }),
    () => new Response(secret, { status: 503 }),
    () => { throw new TypeError(secret); },
    () => new Response(secret, { status: 408 }),
    () => geminiPlan(scenario.plan)
  ];
  const client = datasetClient({ fetchImpl: async () => replies.shift()() });
  for (const [code, status] of [
    ['PROVIDER_RATE_LIMITED', 429], ['PROVIDER_UNAVAILABLE', 503],
    ['PROVIDER_NETWORK_ERROR', null], ['PROVIDER_TIMEOUT', 408]
  ]) {
    await assert.rejects(ask(client, scenario), error => {
      assert.equal(error.code, code);
      assert.deepEqual(error.planning.providerStatuses, [status]);
      assert.deepEqual(error.planning.providerFailureCodes, [code]);
      assert.equal(error.planning.inputTokens, null);
      assert.equal(error.planning.outputTokens, null);
      assert.equal(error.planning.httpAttempts, 1);
      assert.doesNotMatch(JSON.stringify(error) + error.message, /confidential-upstream-detail/);
      return true;
    });
    assert.equal(client.cacheSize, 0);
  }
  assert.equal((await ask(client, scenario)).cached, false);
  assert.equal((await ask(client, scenario)).cached, true);
  const metrics = client.getTelemetry();
  assert.deepEqual([metrics.failures, metrics.cacheHits, metrics.plannerCalls, metrics.providerAttempts], [4, 1, 5, 5]);
  assert.equal(metrics.budgetViolations ?? 0, 0);
});

test('local cancellation counts the started request without caching it or exposing the reason', async () => {
  const scenario = cases[0];
  const started = Promise.withResolvers();
  const controller = new AbortController();
  const client = datasetClient({
    fetchImpl: async (_url, { signal }) => {
      if (controller.signal.aborted) return geminiPlan(scenario.plan);
      started.resolve(signal);
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    }
  });
  const rejected = assert.rejects(ask(client, scenario, controller.signal), error => {
    assert.equal(error.code, 'QUERY_CANCELLED');
    assert.equal(error.planning.httpAttempts, 1);
    assert.equal(error.planning.inputTokens, null);
    assert.doesNotMatch(JSON.stringify(error) + error.message, /private cancellation reason/);
    return true;
  });
  const providerSignal = await started.promise;
  controller.abort(new Error('private cancellation reason'));
  await rejected;
  assert.equal(providerSignal.aborted, true);
  assert.equal(client.cacheSize, 0);
  assert.equal((await ask(client, scenario)).cached, false);
  assert.equal((await ask(client, scenario)).cached, true);
  const metrics = client.getTelemetry();
  assert.deepEqual([metrics.failures, metrics.cancellations, metrics.plannerCalls, metrics.providerAttempts, metrics.cacheHits],
    [1, 1, 2, 2, 1]);
});

test('shared planning telemetry counts a correction started after the owner cancels', async () => {
  const scenario = cases[1];
  const first = Promise.withResolvers();
  const started = Promise.withResolvers();
  const joined = Promise.withResolvers();
  const controller = new AbortController();
  let calls = 0;
  const client = datasetClient({ fetchImpl: async () => {
    if (++calls === 1) {
      started.resolve();
      return first.promise;
    }
    return geminiPlan(scenario.plan);
  } });
  const owner = assert.rejects(client.ask(applicants, scenario.question, { signal: controller.signal }), error => {
    assert.equal(error.code, 'QUERY_CANCELLED');
    assert.equal(error.planning.httpAttempts, 1);
    return true;
  });
  await started.promise;
  const limit = queryDeadline({});
  const follower = client.ask(applicants, scenario.question, {
    [inheritedDeadline]: { ...limit, wait(promise) { joined.resolve(); return limit.wait(promise); } }
  });
  await joined.promise;
  controller.abort();
  await owner;
  first.resolve(geminiPlan({ version: 2, pipeline: [{ op: 'topK', field: 'turnover', k: 3 }] }));
  const result = await follower;
  assert.deepEqual([result.metrics.deduplicated, result.metrics.plannerCalls, result.metrics.httpAttempts], [true, 0, 0]);
  assert.equal((await client.ask(applicants, scenario.question)).metrics.cacheType, 'exact');
  const metrics = client.getTelemetry();
  assert.deepEqual([metrics.plannerCalls, metrics.providerAttempts, metrics.repeatedProviderAttempts,
    metrics.deduplicated, metrics.cancellations, metrics.cacheHits], [2, 2, 1, 1, 1, 1]);
});

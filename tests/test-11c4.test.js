import assert from 'node:assert/strict';
import test from 'node:test';
import { createGeminiBroker, pilotBudget, pilotModel } from '../benchmarks/live-gemini-budget.js';
import { runPilot } from '../benchmarks/live-gemini-comparison.js';
import { casesFor, dataset } from '../benchmarks/competitor-workloads.js';
import { benchmarkLimits } from '../benchmarks/large-dataset-fixtures.js';
import { executePlan, validatePlanAgainstSchema } from '../src/core/index.js';
import { recognizeIntent } from '../src/core/query-intent.js';
import { observePlanStage } from '../src/core/telemetry.js';
import { createJsonQueryClient } from '../src/server/index.js';

const apiKey = 'synthetic-key-no-network';
const gemini = { provider: 'gemini', model: pilotModel, apiKey, maxRetries: 0, maxOutputTokens: 512 };
const plan = { op: 'get', path: 'data[0].detail.tags[0]' };
const pipeline = (...stages) => ({ version: 2, pipeline: stages });
const limit = { op: 'limit', value: 1 };
// The first path is a synthetic stand-in for a redacted field in the historical report.
const malformed = pipeline({ op: 'get', path: 'data.syntheticRows' }, limit,
  { op: 'get', path: 'detail.tags' }, limit);
const wrongIndex = { ...plan, path: 'data[1].detail.tags[0]' };
const wholeArray = { ...plan, path: 'data[0].detail.tags' };
const usage = { promptTokenCount: 595, candidatesTokenCount: 110, totalTokenCount: 705 };
const response = (candidate, usageMetadata) => Response.json({ candidates: [
  { content: { parts: [{ text: JSON.stringify(candidate) }] }, finishReason: 'STOP' }
], usageMetadata });
const promptFrom = body => JSON.parse(body).contents[0].parts[0].text;

function pilotGroup(domain, arm) {
  return { data: dataset(domain, 10), cases: [{ caseId: `${domain}/10/nested-leaf/1`,
    workload: casesFor(domain).find(item => item.name === 'nested-leaf'), arms: [arm], offlineRequests: 8 }] };
}

const raw = pilotGroup('msme', 'engine-raw-cold');
const registered = pilotGroup('supply', 'registered-cold');
const pilot = (groups, fetchImpl, overrides) => runPilot({ baseline: {}, groups, fetchImpl, apiKey, ...overrides });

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

function waitForAbort(signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
}

test('Test 11C.4 legacy benchmark options abort planning at 3 seconds with a 15-second broker timer', { timeout: 5000 }, async t => {
  const clock = controlledClock(t);
  const started = Promise.withResolvers();
  const record = { attempts: [], rejections: [] };
  const broker = createGeminiBroker({ model: pilotModel, budget: pilotBudget, apiKey, async fetchImpl(_url, { signal }) {
    started.resolve(signal);
    return waitForAbort(signal);
  } });
  const client = createJsonQueryClient({ ...benchmarkLimits(10), ...gemini, cache: false, maxCorrections: 0,
    timeoutMs: 15_000, async fetchImpl(url, request) {
      const reply = await broker.dispatch({ url, method: request.method, body: request.body, stage: 'plan', turn: 1 },
        request.signal, record);
      throw new Error(reply.error);
    } });
  const failed = assert.rejects(client.ask(raw.data.rows, raw.cases[0].workload.question), error => {
    assert.equal(error.code, 'PLANNING_TIMEOUT');
    assert.equal(error.planning.httpAttempts, 1);
    assert.equal(error.planning.inputTokens, null);
    assert.equal(error.planning.outputTokens, null);
    return true;
  });
  const signal = await started.promise;
  assert.deepEqual(clock.durations(), [20_000, 3000, 3000, 15_000]);
  clock.advance(2999);
  assert.equal(signal.aborted, false);
  clock.advance(1);
  assert.equal(signal.aborted, true);
  await failed;
  assert.equal(record.attempts[0].elapsedMs, 3000);
  assert.equal(record.attempts[0].httpStatus, null);
  assert.equal(broker.accounting.inFlightRequests, 0);
  assert.equal(broker.accounting.retainedUnknownInputTokens, record.attempts[0].estimatedInput);
  assert.equal(broker.accounting.retainedUnknownOutputTokens, 512);
});

test('Test 11C.4 live engine accepts delayed responses and exposes effective deadlines on both dataset paths', async t => {
  const clock = controlledClock(t);
  const report = await pilot([raw, registered], async (_url, { body, signal }) => {
    const prompt = promptFrom(body);
    assert.match(prompt, /path rooted at data/);
    assert.match(prompt, /Start directly on root arrays/);
    assert.match(prompt, /zero-based brackets.*\{"op":"get","path":"data\[0\]\.meta\.labels\[0\]"\}/);
    assert.match(prompt, /Each V2 get path starts at data, meaning that stage's input/);
    assert.match(prompt, /A scalar lookup returns the value directly\. Limit preserves an array/);
    assert.doesNotMatch(prompt, /data\[0\]\.detail\.tags\[0\]|Previous plan was invalid/);
    const context = JSON.parse(prompt.split('\n')[1]);
    assert.equal(context.schema.type, 'array');
    assert.deepEqual(context.schema.items.properties.detail.properties.tags, { type: 'array', items: { type: 'string' } });
    assert.equal(Object.hasOwn(context, 'requirements'), false);
    assert.equal(Object.hasOwn(context, 'firstElement'), false);
    clock.advance(3500);
    signal.throwIfAborted();
    return response(pipeline(plan), usage);
  });
  assert.deepEqual(report.enginePlanning, { maxCorrections: 0, maxRetries: 0, timeoutMs: 15_000,
    maxTotalTimeMs: 45_000, maxExecutionTimeMs: 12_000, aiBudget: { maxAICalls: 1, maxPlanningTimeMs: 30_000 } });
  assert.deepEqual(clock.durations(), [45_000, 30_000, 15_000, 15_000, 45_000, 30_000, 15_000, 15_000]);
  assert.equal(report.planningProfile, 'single-attempt');
  assert.equal(report.usage.requests, 2);
  for (const [index, record] of report.results.entries()) {
    assert.equal(record.status, 'correct');
    assert.equal(record.executionCompleted, true);
    assert.equal(record.actualType, 'string');
    assert.equal(record.attempts[0].elapsedMs, 3500);
    assert.equal(record.schema.mode, index === 0 ? 'sample' : 'declared');
  }
});

test('Test 11C.4 the HTTP deadline cancels the dispatch and settles unknown usage reservations', async t => {
  const clock = controlledClock(t);
  const report = await pilot([raw], async (_url, { signal }) => {
    const pending = waitForAbort(signal);
    clock.advance(15_000);
    return pending;
  });
  const [record] = report.results;
  const [attempt] = record.attempts;
  assert.equal(record.status, 'timeout');
  assert.equal(record.errorType, 'PROVIDER_TIMEOUT');
  assert.equal(record.executionCompleted, false);
  assert.equal(attempt.elapsedMs, 15_000);
  assert.deepEqual([attempt.httpStatus, attempt.input, attempt.output, attempt.finishReason, attempt.estimatedCostUSD],
    [null, null, null, null, null]);
  assert.equal(report.budgetAccounting.retainedUnknownInputTokens, attempt.estimatedInput);
  assert.equal(report.budgetAccounting.retainedUnknownOutputTokens, 512);
  assert.equal(report.budgetAccounting.releasedOutputTokens, 0);
  assert.deepEqual([report.budgetAccounting.inFlightRequests, report.budgetAccounting.inFlightInputTokens,
    report.budgetAccounting.inFlightOutputTokens], [0, 0, 0]);
});

test('Test 11C.4 benchmark deadline overrides apply to the client and broker', async t => {
  const clock = controlledClock(t);
  const budget = { ...pilotBudget, requestTimeoutMs: 5000, enginePlanningTimeoutMs: 10_000,
    engineExecutionTimeoutMs: 2000, engineTotalTimeoutMs: 13_000 };
  const report = await pilot([raw], async (_url, { body, signal }) => {
    const corrected = promptFrom(body).includes('Previous plan was invalid');
    clock.advance(4500);
    signal.throwIfAborted();
    return response(corrected ? plan : malformed, usage);
  }, { budget, planningProfile: 'bounded-correction' });
  assert.equal(report.results[0].status, 'correct');
  assert.equal(report.enginePlanning.maxExecutionTimeMs, 2000);
  assert.deepEqual(clock.durations(), [13_000, 10_000, 5000, 5000, 5000, 5000]);
  const undispatched = () => assert.fail('invalid profile must fail before dispatch');
  await assert.rejects(pilot([raw], undispatched, { budget: { ...budget, engineTotalTimeoutMs: 12_000 } }),
    /overall deadline must exceed planning plus execution/);
  await assert.rejects(pilot([raw], undispatched, { budget: { ...budget, enginePlanningTimeoutMs: 9999 },
    planningProfile: 'bounded-correction' }), /planning deadline must cover the allowed HTTP attempts/);
  const competitor = pilotGroup('msme', 'llamaindex');
  await assert.rejects(pilot([competitor], undispatched, { planningProfile: 'bounded-correction' }), /engine-only targets/);
});

test('Test 11C.4 canonical V1 and V2 plans match the independent oracle and preserve the result shape', () => {
  for (const { data, cases: [{ workload }] } of [raw, registered]) {
    const expected = workload.oracle(data.rows);
    const intent = recognizeIntent(workload.question, data.schema, data.descriptions);
    assert.deepEqual(intent.firstElement, { path: ['0', 'detail', 'tags', '0'], binding: undefined, unavailable: false });
    for (const candidate of [plan, pipeline(plan)]) {
      assert.deepEqual(validatePlanAgainstSchema(candidate, data.schema), { type: 'string' });
      assert.equal(executePlan(data.rows, candidate), expected);
    }
    assert.deepEqual(executePlan(data.rows, wholeArray), data.rows[0].detail.tags);
    assert.deepEqual(executePlan(data.rows, pipeline(wholeArray, limit)), [expected]);
  }
});

test('Test 11C.4 each pilot question yields the oracle value with raw and declared schemas', async () => {
  for (const { data, cases: [{ workload }] } of [raw, registered]) {
    const client = createJsonQueryClient({ ...gemini, cache: false,
      fetchImpl: async () => response(plan, usage) });
    client.registerDataset({ id: 'sample', data: data.rows, schema: data.schema });
    const results = [await client.ask(data.rows, workload.question),
      await client.ask({ dataset: 'sample', question: workload.question })];
    assert.deepEqual(results.map(result => result.metrics.schemaStatus.mode), ['sample', 'declared']);
    assert.deepEqual(results.map(result => result.value), Array(2).fill(workload.oracle(data.rows)));
  }
});

test('Test 11C.4 a generic nested lookup works in a host-supplied template and still validates intent', async () => {
  const rows = [{ meta: { labels: ['first', 'second'] } }];
  const question = 'In the first row in input order, what is the first label in meta.labels?';
  const lookup = { op: 'get', path: 'data[0].meta.labels[0]' };
  const templates = new Map([[question, lookup]]);
  const client = createJsonQueryClient({ templates, llm: async () => assert.fail('host templates skip provider planning') });
  const result = await client.ask(rows, question);
  assert.equal(result.value, rows[0].meta.labels[0]);
  assert.equal(result.metrics.cacheType, 'template');
  assert.equal(result.metrics.plannerCalls, 0);
  templates.set(question, { op: 'get', path: 'data[0].meta.labels' });
  await assert.rejects(client.ask(rows, question), { code: 'QUERY_INTENT_MISMATCH' });
});

test('Test 11C.4 validates root syntax, stage input shape and unavailable root paths independently', () => {
  const { schema } = registered.data;
  assert.throws(() => validatePlanAgainstSchema(malformed, schema), {
    code: 'INVALID_PATH', validation: { reason: 'invalid_stage', stageIndex: 2, operation: 'get' }
  });
  assert.throws(() => validatePlanAgainstSchema(pipeline(malformed.pipeline[0]), schema), {
    code: 'INVALID_QUERY_PLAN', validation: { reason: 'field_unavailable', stageIndex: 0, operation: 'get' }
  });
  assert.throws(() => validatePlanAgainstSchema(pipeline({ op: 'get', path: 'data' }, limit,
    { op: 'get', path: 'data.detail.tags' }), schema), {
    code: 'INVALID_QUERY_PLAN', validation: { reason: 'field_unavailable', stageIndex: 2, operation: 'get' }
  });
  assert.throws(() => validatePlanAgainstSchema(pipeline(plan, limit), schema), {
    code: 'INVALID_QUERY_PLAN', validation: { reason: 'incompatible_field_type', stageIndex: 1, operation: 'limit' }
  });
  assert.throws(() => executePlan(raw.data.rows, { ...plan, path: '$[0].detail.tags[0]' }), { code: 'INVALID_PATH' });
  assert.throws(() => executePlan(raw.data.rows, { ...plan, path: 'data[10].detail.tags[0]' }), { code: 'FIELD_UNAVAILABLE' });
  assert.equal(executePlan(raw.data.rows, pipeline(limit, plan)), raw.cases[0].workload.oracle(raw.data.rows));
});

test('Test 11C.4 single-attempt and bounded-correction pilots have separate request caps', async () => {
  const single = await pilot([registered], async () => response(malformed, usage));
  assert.equal(single.usage.requests, 1);
  assert.equal(single.results[0].errorType, 'INVALID_QUERY_PLAN');
  assert.equal(single.results[0].executionCompleted, false);
  assert.deepEqual(single.results[0].validationDiagnostics, [{ phase: 'validation', reason: 'invalid_stage', stageIndex: 2 }]);

  const prompts = [];
  const corrected = await pilot([registered], async (_url, { body }) => {
    prompts.push(promptFrom(body));
    return prompts.length === 1 ? response(malformed) : response(plan, usage);
  }, { planningProfile: 'bounded-correction' });
  const [record] = corrected.results;
  assert.equal(record.status, 'correct');
  assert.equal(record.executionCompleted, true);
  assert.equal(record.plannerCalls, 2);
  assert.equal(record.engineHttpAttempts, 2);
  assert.deepEqual(record.attempts.map(({ stage, turn }) => [stage, turn]), [['plan', 1], ['plan', 2]]);
  assert.equal(record.engineStages.filter(stage => stage === 'execution').length, 1);
  assert.match(prompts[1].slice(prompts[0].length), /Previous plan was invalid.*"stageIndex":2/);
  assert.doesNotMatch(prompts[1], /syntheticRows/);
  assert.equal(corrected.summary['registered-cold'].reportedOutputTokens, null);
  assert.equal(corrected.summary['registered-cold'].reportedInputTokens, null);
  assert.equal(corrected.budgetAccounting.retainedUnknownOutputTokens, 512);
  assert.equal(corrected.budgetAccounting.knownOutputTokens, 110);
  assert.equal(corrected.usage.reservedOutputTokens, 622);
  assert.equal(corrected.budgetAccounting.releasedOutputTokens, 402);

  const invalid = await pilot([registered], async () => response(malformed, usage), { planningProfile: 'bounded-correction' });
  assert.equal(invalid.usage.requests, 2);
  assert.equal(invalid.results[0].errorType, 'INVALID_QUERY_PLAN');
  assert.equal(invalid.results[0].executionCompleted, false);
  assert.deepEqual(invalid.results[0].validationDiagnostics, Array(2).fill({
    phase: 'validation', reason: 'invalid_stage', stageIndex: 2
  }));

  const stopped = await pilot([registered], async () => response(malformed), { planningProfile: 'bounded-correction',
    budget: { ...pilotBudget, maxOutputTokens: 1023 } });
  assert.equal(stopped.usage.requests, 1);
  assert.equal(stopped.results[0].status, 'run_output_budget');
  assert.equal(stopped.results[0].executionCompleted, false);
  assert.equal(stopped.budgetAccounting.inFlightRequests, 0);
});

test('Test 11C.4 recognized intent rejects different indexes, array answers and extra row selection stages', async () => {
  for (const candidate of [wrongIndex, wholeArray, pipeline(limit, plan)]) {
    let requests = 0;
    const client = createJsonQueryClient({ ...gemini, maxCorrections: 1,
      async fetchImpl() { requests++; return response(candidate, usage); } });
    await assert.rejects(client.ask(raw.data.rows, raw.cases[0].workload.question), { code: 'QUERY_INTENT_MISMATCH' });
    assert.equal(client.cacheSize, 0);
    assert.equal(requests, 1);
  }
});

test('Test 11C.4 correction respects the authorized row order and rejects private fields before execution or caching', async () => {
  const rows = [
    { owner: 'other', detail: { tags: ['hidden-row'], secret: 'hidden-field' } },
    { owner: 'reader', detail: { tags: ['authorized-first'], secret: 'hidden-field' } },
    { owner: 'reader', detail: { tags: ['authorized-second'], secret: 'hidden-field' } }
  ];
  const question = registered.cases[0].workload.question;
  const privateField = { ...plan, path: 'data[0].detail.secret' };
  const context = { tenantId: 'synthetic', user: 'reader', authorizationScope: 'reader' };
  for (const candidates of [[malformed, plan], [malformed, privateField]]) {
    let requests = 0;
    const stages = [];
    const client = createJsonQueryClient({ ...gemini, maxCorrections: 1,
      aiBudget: { maxAICalls: 2, maxTotalOutputTokens: 1024 },
      [observePlanStage](stage) { stages.push(stage); },
      async fetchImpl(_url, { body }) {
        assert.equal(client.cacheSize, 0);
        assert.equal(stages.includes('execution'), false);
        assert.doesNotMatch(promptFrom(body), /hidden-row|hidden-field|"secret"/);
        return response(candidates[requests++]);
      } });
    client.registerDataset({ id: 'protected', tenantId: 'synthetic', data: rows,
      rowFilter: (row, subject) => row.owner === subject.user, policy: { deniedPaths: ['data[*].detail.secret'] } });
    await assert.rejects(client.ask({ dataset: 'protected', question, context: { ...context, tenantId: 'other' } }),
      { code: 'ACCESS_DENIED' });
    assert.equal(requests, 0);
    const result = client.ask({ dataset: 'protected', question, context });
    if (candidates[1] === plan) {
      assert.equal((await result).value, 'authorized-first');
      assert.equal(client.cacheSize, 1);
      const cached = await client.ask({ dataset: 'protected', question, context });
      assert.equal(cached.cached, true);
      assert.equal(cached.value, 'authorized-first');
    } else {
      await assert.rejects(result, { code: 'INVALID_QUERY_PLAN' });
      assert.equal(client.cacheSize, 0);
      assert.equal(stages.includes('execution'), false);
    }
    assert.equal(requests, 2);
  }
});

test('Test 11C.4 correction shares the core AI-call and unknown-output budgets', async () => {
  for (const [aiBudget, code] of [
    [{ maxAICalls: 1 }, 'AI_CALL_BUDGET_EXCEEDED'],
    [{ maxAICalls: 2, maxTotalOutputTokens: 1023 }, 'TOKEN_BUDGET_EXCEEDED']
  ]) {
    let requests = 0;
    const client = createJsonQueryClient({ ...gemini, maxCorrections: 1, aiBudget,
      async fetchImpl() { requests++; return response(malformed); } });
    await assert.rejects(client.ask(raw.data.rows, raw.cases[0].workload.question), { code });
    assert.equal(requests, 1);
    assert.equal(client.cacheSize, 0);
  }
});

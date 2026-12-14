import test from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { inspect } from 'node:util';
import { createJsonQueryClient } from '../src/index.js';
import { barrier, countPlan, countQuestion, expectedTotal, floorPlan, floorQuestion, levels,
  mockGeminiOptions, mockGeminiResponse, msmeRows, observedClient, promptContext,
  totalPlan, totalQuestion, waitForBatch } from '../examples/msme-credit/concurrency-fixtures.js';

const timeout = 15_000;

function harness(options, { onAttempt, onResult } = {}) {
  const attempts = [];
  const callerSignals = [];
  let batch;
  let active = 0;
  const client = observedClient(mockGeminiOptions(async (_url, { body, signal }) => {
    const response = Promise.withResolvers();
    attempts.push({ response, signal, context: promptContext(body), body });
    onAttempt?.();
    active++;
    const abort = () => response.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try { return await response.promise; }
    finally {
      active--;
      signal.removeEventListener('abort', abort);
    }
  }, { timeoutMs: 10_000, maxTotalTimeMs: 30_000, aiBudget: { maxPlanningTimeMs: 20_000 }, ...options }),
  signal => {
    callerSignals.push(signal);
    batch?.arrive();
  }, onResult);
  return {
    client, attempts, callerSignals, get active() { return active; },
    start(requests, waits = requests.length) {
      batch = barrier(waits);
      const waiting = batch;
      const outcomes = Promise.allSettled(requests.map(request => request()));
      return { outcomes, joined: waits === 0 ? Promise.resolve() : waitForBatch(waiting, outcomes) };
    },
    legacy(rows, question = totalQuestion, overrides) { return () => client.ask(rows, question, overrides); },
    managed(request) { return () => client.ask({ dataset: 'msme', question: totalQuestion, ...request }); },
    respond(plan, attempt = attempts.length - 1) { attempts[attempt].response.resolve(mockGeminiResponse(plan)); }
  };
}

function successes(outcomes) {
  return outcomes.map(outcome => {
    if (outcome.status === 'rejected') throw outcome.reason;
    return outcome.value;
  });
}

function failures(outcomes, code) {
  return outcomes.map(outcome => {
    assert.equal(outcome.status, 'rejected');
    assert.equal(outcome.reason.code, code);
    return outcome.reason;
  });
}

function clean(h) {
  assert.equal(h.active, 0);
  for (const { signal } of h.attempts) assert.equal(getEventListeners(signal, 'abort').length, 0);
  for (const signal of h.callerSignals) assert.equal(getEventListeners(signal, 'abort').length, 0);
}

for (const size of levels) {
  test(`${size} identical cold MSME questions share one planning call and execute separate snapshots`, { timeout }, async () => {
    const h = harness();
    const snapshots = Array.from({ length: size }, (_, index) => msmeRows(index));
    const requests = snapshots.map(rows => h.legacy(rows));
    const cold = h.start(requests);
    await cold.joined;
    assert.equal(h.attempts.length, 1);
    h.respond(totalPlan);
    const results = successes(await cold.outcomes);
    assert.deepEqual(results.map(result => result.value), snapshots.map(rows => expectedTotal(rows)));
    assert.equal(results.filter(result => result.metrics.deduplicated).length, size - 1);
    assert.equal(results.reduce((sum, result) => sum + result.metrics.plannerCalls, 0), 1);
    assert.equal(results.reduce((sum, result) => sum + result.metrics.httpAttempts, 0), 1);
    const warm = successes(await h.start(requests, 0).outcomes);
    assert.deepEqual(warm.map(result => result.value), snapshots.map(rows => expectedTotal(rows)));
    assert.ok(warm.every(result => result.metrics.cacheType === 'exact' && !result.metrics.deduplicated));
    assert.equal(h.attempts.length, 1);
    clean(h);
  });
}

test('overlapping different questions and different cold bindings remain independent, then reuse a typed cache', { timeout }, async () => {
  const h = harness();
  const rows = msmeRows();
  const floors = [10_000, 35_000];
  const cold = h.start([h.legacy(rows), h.legacy(rows, countQuestion),
    ...floors.map(floor => h.legacy(rows, floorQuestion, { parameters: { floor } }))]);
  await cold.joined;
  assert.equal(h.attempts.length, 4);
  for (const [index, { context, body }] of h.attempts.entries()) {
    if (context.question === floorQuestion) {
      assert.deepEqual(context.parameterTypes, { floor: 'number' });
      for (const floor of floors) assert.equal(body.includes(String(floor)), false);
    }
    h.respond(context.question === totalQuestion ? totalPlan : context.question === countQuestion ? countPlan : floorPlan, index);
  }
  assert.deepEqual(successes(await cold.outcomes).map(result => result.value),
    [expectedTotal(rows), rows.length, ...floors.map(floor => expectedTotal(rows, floor))]);
  const moreFloors = [5000, 10_000, 55_000, 90_000];
  const result = successes(await h.start(moreFloors.map(floor => h.legacy(rows, floorQuestion, { parameters: { floor } })), 0).outcomes);
  assert.deepEqual(result.map(result => result.value), moreFloors.map(floor => expectedTotal(rows, floor)));
  assert.deepEqual(result.map(result => result.metrics.cacheType), ['parameterized', 'exact', 'parameterized', 'parameterized']);
  assert.equal(h.attempts.length, 4);
  clean(h);
});

test('trusted tenant, user and role scopes and changed metadata grants isolate concurrent planning', { timeout }, async () => {
  const h = harness({ maxCacheSize: 0 });
  const sessions = [
    { tenantId: 'SYNTHETIC_BANK_A', userId: 'SYNTHETIC_USER_A', role: 'reviewer', authorizationScope: 'reviewer-a' },
    { tenantId: 'SYNTHETIC_BANK_A', userId: 'SYNTHETIC_USER_B', role: 'reviewer', authorizationScope: 'reviewer-b' },
    { tenantId: 'SYNTHETIC_BANK_A', userId: 'SYNTHETIC_USER_A', role: 'manager', authorizationScope: 'manager-a' },
    { tenantId: 'SYNTHETIC_BANK_B', userId: 'SYNTHETIC_USER_A', role: 'reviewer', authorizationScope: 'reviewer-a' }
  ];
  const rows = sessions.filter(session => session.role === 'reviewer').map((session, index) => ({
    ...session, loanAmount: 10_000 * (index + 1), privateNote: `SYNTHETIC_PRIVATE_${index}`
  }));
  let description = 'Loan principal';
  h.client.registerDataset({ id: 'msme', data: rows, authorize: context => sessions.includes(context),
    rowFilter: (row, context) => row.tenantId === context.tenantId &&
      (context.role === 'manager' || row.userId === context.userId),
    policy: { allowedPaths: ['data[*].loanAmount'] },
    metadataPolicy: () => ({ fieldDescriptions: { loanAmount: description } }) });
  const requests = sessions.map(context => h.managed({ context }));
  const planWithLiteral = { ...totalPlan, pipeline: [
    { op: 'filter', field: 'loanAmount', operator: 'neq', value: 987654321 }, ...totalPlan.pipeline
  ] };
  const batch = h.start([...requests, requests[0]]);
  await batch.joined;
  assert.equal(h.attempts.length, 4);
  assert.ok(h.attempts.every(({ context }) => context.descriptions.loanAmount === 'Loan principal'));
  description = 'Approved principal';
  const fresh = h.start([requests[0]]);
  await fresh.joined;
  assert.equal(h.attempts.length, 5);
  assert.equal(h.attempts[4].context.descriptions.loanAmount, description);
  for (let index = 0; index < 5; index++) h.respond(planWithLiteral, index);
  const revoked = failures(await batch.outcomes, 'ACCESS_DENIED');
  const [result] = successes(await fresh.outcomes);
  assert.equal(result.value, 10_000);
  assert.equal(result.plan.redacted, true);
  const current = h.start(requests);
  await current.joined;
  for (let index = 5; index < 9; index++) h.respond(planWithLiteral, index);
  const results = successes(await current.outcomes);
  assert.deepEqual(results.map(value => value.value), [10_000, 20_000, 30_000, 30_000]);
  const protectedData = ['privateNote', 'SYNTHETIC_PRIVATE_', 'SYNTHETIC_BANK_', 'SYNTHETIC_USER_'];
  const publicOutput = inspect([result, results, revoked, h.client.getTelemetry()], { depth: null });
  for (const marker of [...protectedData, '987654321', 'synthetic-msme-key', 'reviewer-a']) {
    assert.equal(publicOutput.includes(marker), false, 'Public output contains restricted material');
  }
  for (const { body } of h.attempts) for (const marker of protectedData) assert.equal(body.includes(marker), false);
  clean(h);
});

test('cancelling the initiator preserves waiters and cancelling everyone aborts and releases the same cold key', { timeout }, async () => {
  const h = harness({ maxCacheSize: 0, maxActiveRequests: 3 });
  const rows = msmeRows();
  h.client.registerDataset({ id: 'msme', data: rows });
  const launch = () => h.start(['first', 'second', 'third'].map(requestId => h.managed({ requestId })));
  const first = launch();
  await first.joined;
  assert.equal(h.client.cancel('first'), true);
  assert.equal(h.attempts[0].signal.aborted, false);
  h.respond(totalPlan);
  const [cancelled, ...survivors] = await first.outcomes;
  failures([cancelled], 'QUERY_CANCELLED');
  assert.deepEqual(successes(survivors).map(result => result.value), [expectedTotal(rows), expectedTotal(rows)]);
  const second = launch();
  await second.joined;
  for (const requestId of ['first', 'second', 'third']) assert.equal(h.client.cancel(requestId), true);
  failures(await second.outcomes, 'QUERY_CANCELLED');
  assert.equal(h.attempts[1].signal.aborted, true);
  for (const requestId of ['first', 'second', 'third']) assert.equal(h.client.cancel(requestId), false);
  clean(h);
  const next = launch();
  await next.joined;
  assert.equal(h.attempts.length, 3);
  h.respond(totalPlan);
  assert.ok(successes(await next.outcomes).every(result => result.value === expectedTotal(rows)));
  clean(h);
});

test('each shared waiter keeps its deadline and stricter resource overrides remain independent', { timeout }, async t => {
  const deadlines = [new AbortController(), new AbortController()];
  const realTimeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', duration => duration === 30_000 && deadlines.length
    ? deadlines.shift().signal : realTimeout(duration));
  const short = deadlines[0];
  const h = harness();
  const rows = msmeRows();
  const asks = [h.legacy(rows), h.legacy(rows), h.legacy(rows, totalQuestion, { aiBudget: { maxInputBytes: 1 } })];
  const batch = h.start(asks);
  await batch.joined;
  short.abort();
  assert.equal(h.attempts.length, 1);
  assert.equal(h.attempts[0].signal.aborted, false);
  h.respond(totalPlan);
  const [expired, survivor, budget] = await batch.outcomes;
  failures([expired], 'QUERY_TIMEOUT');
  failures([budget], 'PROMPT_BYTE_BUDGET_EXCEEDED');
  assert.equal(successes([survivor])[0].value, expectedTotal(rows));
  clean(h);
});

test('missing and forbidden dataset requests stay indistinguishable during authorized planning', { timeout }, async () => {
  const h = harness();
  const rows = msmeRows();
  const context = { tenantId: 'synthetic-bank' };
  h.client.registerDataset({ id: 'msme', data: rows, tenantId: context.tenantId, authorize: value => value === context });
  const valid = h.start([h.managed({ context }), h.managed({ context })]);
  await valid.joined;
  const telemetryBefore = h.client.getTelemetry();
  const invalid = h.start([h.managed({ context: { ...context } }), h.managed({ dataset: 'missing', context })], 0);
  const errors = failures(await invalid.outcomes, 'ACCESS_DENIED');
  assert.deepEqual(errors.map(({ code, message, planning }) => ({ code, message, planning })),
    Array.from({ length: 2 }, () => ({ code: 'ACCESS_DENIED', message: 'ACCESS_DENIED', planning: undefined })));
  assert.deepEqual(h.client.getTelemetry(), telemetryBefore);
  assert.equal(h.attempts.length, 1);
  h.respond(totalPlan);
  assert.ok(successes(await valid.outcomes).every(result => result.value === expectedTotal(rows)));
  clean(h);
});

test('a late provider rejection after all callers leave cannot interfere with replacement planning', { timeout }, async () => {
  const waiting = barrier(2);
  const oldResponse = Promise.withResolvers();
  const signals = [];
  const rows = msmeRows();
  const client = observedClient(mockGeminiOptions(async (_url, { signal }) => {
    signals.push(signal);
    // Model a fetch implementation that ignores the abort until its next callback.
    return signals.length === 1 ? oldResponse.promise : mockGeminiResponse(totalPlan);
  }), () => waiting.arrive());
  const controllers = [new AbortController(), new AbortController()];
  const outcomes = Promise.allSettled(controllers.map(({ signal }) => client.ask(rows, totalQuestion, { signal })));
  await waitForBatch(waiting, outcomes);
  for (const controller of controllers) controller.abort();
  failures(await outcomes, 'QUERY_CANCELLED');
  assert.equal(signals[0].aborted, true);
  const replacement = await client.ask(rows, totalQuestion);
  assert.equal(replacement.value, expectedTotal(rows));
  assert.equal(replacement.metrics.cacheType, null);
  assert.equal(signals.length, 2);
  oldResponse.reject(new TypeError('SYNTHETIC_LATE_CONNECTION_ERROR'));
  await setImmediate();
  assert.equal((await client.ask(rows, totalQuestion)).metrics.cacheType, 'exact');
});

for (const variant of ['failure', 'provider timeout', 'planning timeout', 'invalid plan', 'unauthorized plan']) {
  test(`shared ${variant} stays cold and recovers on the same key`, { timeout }, async t => {
    const abort = new AbortController();
    if (variant === 'provider timeout') {
      const realTimeout = AbortSignal.timeout;
      t.mock.method(AbortSignal, 'timeout', duration => duration === 601 && !abort.signal.aborted
        ? abort.signal : realTimeout(duration));
    }
    if (variant === 'planning timeout') {
      const realTimeout = AbortSignal.timeout;
      t.mock.method(AbortSignal, 'timeout', duration => duration > 15_000 && duration < 21_000 && !abort.signal.aborted
        ? abort.signal : realTimeout(duration));
    }
    const h = harness({ timeoutMs: 601, deniedPaths: ['data[*].privateNote'] });
    const rows = msmeRows().map(row => ({ ...row, privateNote: 'SYNTHETIC_PRIVATE_ROW' }));
    const requests = Array.from({ length: 5 }, () => h.legacy(rows));
    const batch = h.start(requests);
    await batch.joined;
    const marker = 'SYNTHETIC_RAW_PROVIDER_ERROR';
    const providerSignal = h.attempts[0].signal;
    if (variant === 'failure') h.attempts[0].response.reject(new Error(marker));
    if (variant === 'provider timeout') abort.abort(new DOMException(marker, 'TimeoutError'));
    if (variant === 'planning timeout') abort.abort();
    if (variant === 'invalid plan') h.respond({ op: 'unknown', path: 'data' });
    if (variant === 'unauthorized plan') h.respond({ op: 'get', path: 'data[0].privateNote' });
    const code = { failure: 'PROVIDER_UNAVAILABLE', 'provider timeout': 'PROVIDER_TIMEOUT', 'planning timeout': 'PLANNING_TIMEOUT',
      'invalid plan': 'INVALID_QUERY_PLAN', 'unauthorized plan': 'INVALID_QUERY_PLAN' }[variant];
    const errors = failures(await batch.outcomes, code);
    assert.equal(errors.filter(error => error.planning?.deduplicated).length, 4);
    assert.equal(h.attempts.length, 1);
    assert.equal(h.client.cacheSize, 0);
    assert.equal(providerSignal.aborted, variant.endsWith('timeout'));
    const output = inspect([errors, h.client.getTelemetry()], { depth: null });
    for (const value of [marker, 'SYNTHETIC_PRIVATE_ROW', 'privateNote', 'synthetic-msme-key']) {
      assert.equal(output.includes(value), false);
    }
    clean(h);
    const recovery = h.start(requests);
    await recovery.joined;
    assert.equal(h.attempts.length, 2);
    h.respond(totalPlan);
    assert.ok(successes(await recovery.outcomes).every(result => result.value === expectedTotal(rows)));
    assert.equal(h.client.cacheSize, 1);
    clean(h);
    // Allow Node to report any unhandled rejection after the public promises settle.
    await setImmediate();
  });
}

test('HTTP retry is distinct from logical planning and all waiters get the successful result', { timeout }, async () => {
  const second = barrier(1);
  const gate = Promise.withResolvers();
  let httpStarts = 0;
  const joined = barrier(5);
  const rows = msmeRows();
  const client = observedClient(mockGeminiOptions(async () => {
    if (++httpStarts === 1) {
      await gate.promise;
      return new Response(null, { status: 429 });
    }
    second.arrive();
    return mockGeminiResponse(totalPlan);
  }, { maxRetries: 1, retryDelayMs: 0 }), () => joined.arrive());
  const outcomes = Promise.allSettled(Array.from({ length: 5 }, () => client.ask(rows, totalQuestion)));
  await waitForBatch(joined, outcomes);
  gate.resolve();
  await second.reached;
  const results = successes(await outcomes);
  assert.ok(results.every(result => result.value === expectedTotal(rows)));
  const owner = results.find(result => result.metrics.plannerCalls === 1);
  assert.deepEqual(owner.metrics.providerAttempts.map(attempt => attempt.status), [429, 200]);
  assert.equal(owner.metrics.httpAttempts, 2);
  assert.equal(owner.metrics.inputTokens, null);
  assert.equal(owner.metrics.outputTokens, null);
  const telemetry = client.getTelemetry();
  assert.deepEqual([telemetry.plannerCalls, telemetry.providerAttempts, telemetry.repeatedProviderAttempts,
    telemetry.deduplicated, httpStarts], [1, 2, 1, 4, 2]);
});

test('an update rejects old managed snapshots and compatible joiners execute fresh data', { timeout }, async () => {
  const h = harness();
  h.client.registerDataset({ id: 'msme', data: msmeRows() });
  const old = h.start([h.managed(), h.managed()]);
  await old.joined;
  const freshRows = msmeRows(42);
  h.client.updateDataset('msme', freshRows);
  const current = h.start([h.managed(), h.managed()]);
  await current.joined;
  assert.equal(h.attempts.length, 1);
  h.respond(totalPlan);
  failures(await old.outcomes, 'DATASET_CHANGED');
  assert.ok(successes(await current.outcomes).every(result => result.value === expectedTotal(freshRows)));
  assert.equal(successes(await h.start([h.managed()], 0).outcomes)[0].metrics.cacheType, 'exact');
  clean(h);
});

test('plans from wholly revoked shared requests must not warm the cache', { timeout }, async () => {
  const h = harness();
  const context = { tenantId: 'synthetic-bank', authorizationScope: 'synthetic-reviewer' };
  let granted = true;
  h.client.registerDataset({ id: 'msme', data: msmeRows(), tenantId: context.tenantId,
    authorize: value => value === context && granted });
  const requests = [h.managed({ context }), h.managed({ context })];
  const pending = h.start(requests);
  await pending.joined;
  assert.equal(h.attempts.length, 1);
  granted = false;
  h.respond(totalPlan);
  failures(await pending.outcomes, 'ACCESS_DENIED');
  clean(h);
  const sizeAfterRevocation = h.client.cacheSize;
  const denied = await h.start(requests, 0).outcomes;
  failures(denied, 'ACCESS_DENIED');
  granted = true;
  // Let a legitimate new request reach the provider if the cache stayed cold.
  const restored = h.start(requests);
  if (await restored.joined.then(() => true, () => false)) h.respond(totalPlan);
  const restoredResults = successes(await restored.outcomes);
  assert.deepEqual({ sizeAfterRevocation, cacheTypes: restoredResults.map(result => result.metrics.cacheType),
    attempts: h.attempts.length }, { sizeAfterRevocation: 0, cacheTypes: [null, null], attempts: 2 },
  'Revoked shared planning populated the exact cache');
});

test('a revoked initiator cannot execute or block an independently authorized waiter through an HTTP retry', { timeout }, async () => {
  const started = barrier(2);
  const h = harness({ maxRetries: 1, retryDelayMs: 0 }, { onAttempt: () => started.arrive() });
  const contextFor = session => ({ session, tenantId: 'synthetic-bank', authorizationScope: 'equivalent-reviewers' });
  const contexts = [contextFor('first'), contextFor('second')];
  const grants = new Set(contexts);
  const rowReads = new Map(contexts.map(context => [context, 0]));
  const rows = msmeRows();
  h.client.registerDataset({ id: 'msme', data: rows, authorize: context => grants.has(context),
    rowFilter(row, context) {
      rowReads.set(context, rowReads.get(context) + 1);
      return row.loanAmount > 0;
    } });
  const ask = (context, floor = 20_000) => h.managed({ context, question: floorQuestion, parameters: { floor } });
  const cold = h.start(contexts.map(context => ask(context)));
  await cold.joined;
  assert.equal(h.attempts.length, 1);
  grants.delete(contexts[0]);
  h.attempts[0].response.resolve(new Response(null, { status: 429 }));
  await waitForBatch(started, cold.outcomes);
  h.respond(floorPlan);
  const [denied, authorized] = await cold.outcomes;
  const [error] = failures([denied], 'ACCESS_DENIED');
  assert.equal(error.planning, undefined);
  const [result] = successes([authorized]);
  assert.equal(result.metrics.deduplicated, true);
  assert.equal(result.value, expectedTotal(rows, 20_000));
  assert.deepEqual(contexts.map(context => rowReads.get(context)), [rows.length, 2 * rows.length]);
  assert.equal(h.client.cacheSize, 2);
  const warm = successes(await h.start([ask(contexts[1]), ask(contexts[1], 55_000)], 0).outcomes);
  assert.deepEqual(warm.map(warmResult => warmResult.metrics.cacheType), ['exact', 'parameterized']);
  assert.deepEqual(warm.map(warmResult => warmResult.value), [expectedTotal(rows, 20_000), expectedTotal(rows, 55_000)]);
  clean(h);
});

test('revocation during the last row-policy check prevents execution', { timeout }, async () => {
  let coreResults = 0;
  const h = harness({}, { onResult: () => coreResults++ });
  const context = { authorizationScope: 'synthetic-reviewer' };
  let grant = true;
  let refresh = false;
  h.client.registerDataset({ id: 'msme', data: msmeRows(), authorize: () => grant,
    rowFilter() { if (refresh) grant = false; return true; } });
  const batch = h.start([h.managed({ context })]);
  await batch.joined;
  refresh = true;
  h.respond(totalPlan);
  failures(await batch.outcomes, 'ACCESS_DENIED');
  assert.equal(coreResults, 0);
  assert.equal(h.client.cacheSize, 0);
  clean(h);
});

for (const invalidation of ['revocation', 'metadata change', 'dataset update', 'clearCache']) {
  test(`${invalidation} between execution and publication cannot populate old cache entries`, { timeout }, async () => {
    let grant = true;
    let description = 'Original loan principal';
    let afterExecution;
    const h = harness({}, { onResult: () => {
      const action = afterExecution;
      afterExecution = undefined;
      action?.();
    } });
    const context = { authorizationScope: 'synthetic-reviewer' };
    const rows = msmeRows();
    h.client.registerDataset({ id: 'msme', data: rows, authorize: () => grant,
      metadataPolicy: () => ({ fieldDescriptions: { loanAmount: description } }) });
    const request = h.managed({ context, question: floorQuestion, parameters: { floor: 20_000 } });
    const pending = h.start([request]);
    await pending.joined;
    afterExecution = {
      revocation: () => { grant = false; },
      'metadata change': () => { description = 'New loan principal'; },
      'dataset update': () => h.client.updateDataset('msme', msmeRows(25)),
      clearCache: () => h.client.clearCache()
    }[invalidation];
    h.respond(floorPlan);
    const outcome = await pending.outcomes;
    if (invalidation === 'clearCache') assert.equal(successes(outcome)[0].value, expectedTotal(rows, 20_000));
    else failures(outcome, invalidation === 'dataset update' ? 'DATASET_CHANGED' : 'ACCESS_DENIED');
    assert.equal(h.client.cacheSize, 0);
    grant = true;
    const fresh = h.start([request]);
    await fresh.joined;
    assert.equal(h.attempts.length, 2);
    h.respond(floorPlan);
    assert.equal(successes(await fresh.outcomes)[0].metrics.cacheType, null);
    assert.equal(h.client.cacheSize, 2);
    clean(h);
  });
}

test('a host authorization revision partitions both in-flight and committed parameterized plans', { timeout }, async () => {
  const h = harness();
  let revision = 1;
  const context = { authorizationScope: 'synthetic-reviewer' };
  h.client.registerDataset({ id: 'msme', data: msmeRows(), authorize: () => true,
    authorizationState: () => ({ revision }) });
  const ask = floor => h.managed({ context, question: floorQuestion, parameters: { floor } });
  const obsolete = h.start([ask(20_000), ask(20_000)]);
  await obsolete.joined;
  revision++;
  const current = h.start([ask(20_000), ask(20_000)]);
  await current.joined;
  assert.equal(h.attempts.length, 2);
  h.respond(floorPlan, 0);
  failures(await obsolete.outcomes, 'ACCESS_DENIED');
  assert.equal(h.client.cacheSize, 0);
  h.respond(floorPlan, 1);
  assert.ok(successes(await current.outcomes).every(result => result.value === expectedTotal(msmeRows(), 20_000)));
  const warm = successes(await h.start([ask(20_000), ask(55_000)], 0).outcomes);
  assert.deepEqual(warm.map(result => result.metrics.cacheType), ['exact', 'parameterized']);
  revision++;
  const next = h.start([ask(55_000)]);
  await next.joined;
  assert.equal(h.attempts.length, 3);
  h.respond(floorPlan);
  const [result] = successes(await next.outcomes);
  assert.equal(result.metrics.cacheType, null);
  assert.equal(result.value, expectedTotal(msmeRows(), 55_000));
  clean(h);
});

test('a host revocation signal aborts orphaned shared planning and a new grant can plan again', { timeout }, async () => {
  const h = harness();
  let controller = new AbortController();
  let revision = 1;
  h.client.registerDataset({ id: 'msme', data: msmeRows(),
    authorizationState: () => ({ revision, signal: controller.signal }) });
  const callers = [h.managed({ requestId: 'a' }), h.managed({ requestId: 'b' })];
  const pending = h.start(callers);
  await pending.joined;
  controller.abort(new Error('SYNTHETIC_PRIVATE_REVOCATION'));
  failures(await pending.outcomes, 'ACCESS_DENIED');
  assert.equal(h.attempts[0].signal.aborted, true);
  assert.equal(h.client.cancel('a'), false);
  assert.equal(h.client.cancel('b'), false);
  assert.equal(h.client.cacheSize, 0);
  clean(h);
  controller = new AbortController();
  revision++;
  const next = h.start(callers);
  await next.joined;
  assert.equal(h.attempts.length, 2);
  h.respond(totalPlan);
  assert.ok(successes(await next.outcomes).every(result => result.value === expectedTotal(msmeRows())));
  clean(h);
});

test('a change while awaiting database planning prevents adapter execution', { timeout }, async () => {
  const started = barrier(1);
  const finish = Promise.withResolvers();
  let revision = 1;
  let executions = 0;
  const client = createJsonQueryClient({ planDatabaseQuery() { started.arrive(); return finish.promise; } });
  client.registerDataset({ id: 'msme', source: 'postgresql', scope: 'entireTable',
    authorizationState: () => ({ revision }), adapter: {
      authorize() {}, async execute() { executions++; return 42; }
    } });
  const outcome = Promise.allSettled([client.ask({ dataset: 'msme', question: totalQuestion })]);
  await waitForBatch(started, outcome);
  revision++;
  finish.resolve(totalPlan);
  failures(await outcome, 'ACCESS_DENIED');
  assert.equal(executions, 0);
});

for (const mode of ['ask', 'execute']) {
  test(`database ${mode} rejects revocation during asynchronous execution`, { timeout }, async () => {
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    const controller = new AbortController();
    let revision = 1;
    const client = createJsonQueryClient({ planDatabaseQuery: () => totalPlan });
    client.registerDataset({ id: 'msme', source: 'postgresql', scope: 'entireTable',
      authorizationState: () => ({ revision, signal: mode === 'ask' ? controller.signal : undefined }), adapter: {
        authorize() {}, execute({ signal }) { started.resolve(signal); return response.promise; }
      } });
    const request = { dataset: 'msme', question: totalQuestion, plan: totalPlan };
    const outcome = Promise.allSettled([client[mode](request)]);
    const signal = await started.promise;
    revision++;
    if (mode === 'ask') {
      controller.abort(new Error('SYNTHETIC_PRIVATE_REVOCATION'));
      failures(await outcome, 'ACCESS_DENIED');
      assert.equal(signal.aborted, true);
      response.reject(new Error('SYNTHETIC_LATE_DB_ERROR'));
    } else {
      response.resolve(42);
      failures(await outcome, 'ACCESS_DENIED');
    }
    await setImmediate();
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    assert.equal(client.cacheSize, 0);
  });
}

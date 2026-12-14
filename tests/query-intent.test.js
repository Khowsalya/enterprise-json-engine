import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { createJsonQueryClient, createPlannerHandler, getSchema } from '../src/server/index.js';
import { createBrowserQueryClient, executeInWorker } from '../src/browser/index.js';
import { createPostgresAdapter } from '../src/server/postgresql.js';
import { observePlanStage } from '../src/core/telemetry.js';
import { PlanCache } from '../src/core/cache.js';

const rows = [{ amount: 4, units: 2, privateTag: 'SYNTHETIC_HIDDEN_VALUE' }, { amount: 8, units: 3 }];
const pipeline = (...stages) => ({ version: 2, pipeline: stages });
const sum = { op: 'sum', path: 'data', field: 'amount' };
const count = pipeline({ op: 'count' });
const select = (...fields) => pipeline({ op: 'select', fields });
const outcome = { outcome: 'cannot_answer' };
const mismatch = { code: 'QUERY_INTENT_MISMATCH' };
const bindings = [{ field: 'amount', operator: 'gt', parameter: 'floor' }];
const required = { operation: 'sum', fields: ['amount'], bindings };
const parameterPlan = pipeline({ op: 'filter', ...bindings[0] }, { op: 'sum', field: 'amount' });

function fixture(reply, options = {}) {
  const calls = [];
  const stages = [];
  const client = createJsonQueryClient({ maxCorrections: 0, telemetry: true, deniedPaths: ['data[*].privateTag'],
    [observePlanStage]: stage => stages.push(stage),
    llm: async (_, __, context) => {
      calls.push(context);
      return JSON.stringify(typeof reply === 'function' ? await reply(context) : reply);
    }, ...options });
  return { client, calls, stages };
}

for (const [question, plan, code] of [
  ['Return the privateTag of every row', select('privateTag'), 'INVALID_QUERY_PLAN'],
  ['Return the privateTag of every row', select('amount'), mismatch.code],
  ['Return the neverExisted of every row', select('amount'), mismatch.code],
  ['Return amount and privateTag', select('amount'), mismatch.code],
  ['Return amount and amount', select('amount', 'units'), mismatch.code],
  ['Select amount', pipeline({ op: 'filter', field: 'amount', operator: 'gt', value: 0 }, { op: 'count' }), mismatch.code],
  ['Return amount for each row', { op: 'get', path: 'data[0].amount' }, mismatch.code],
  ['Select amount', { op: 'get', path: 'data[1].amount' }, mismatch.code],
  ['Total amount and privateTag', sum, mismatch.code],
  ['Total amount and units', sum, mismatch.code],
  ['Sum of amount', { ...sum, op: 'avg' }, mismatch.code],
  ['Sum of amount', { ...sum, field: 'units' }, mismatch.code],
  ['Total amount', pipeline({ op: 'limit', value: 1 }, { op: 'sum', field: 'amount' }), mismatch.code],
  ['Total amount', pipeline({ op: 'groupBy', field: 'units', aggregations: [{ op: 'sum', field: 'units', as: 'amount' }] },
    { op: 'sum', field: 'amount' }), mismatch.code],
  ['Explore @amount', select('units'), mismatch.code]
]) {
  test(question + ' rejects ' + JSON.stringify(plan), async () => {
    const { client, stages, calls } = fixture(plan, { pruneSchema: false });
    await assert.rejects(client.ask(rows, question), error => {
      assert.equal(error.code, code);
      assert.doesNotMatch(inspect(error, { showHidden: true }), /privateTag|neverExisted|SYNTHETIC_HIDDEN_VALUE/);
      return true;
    });
    assert.equal(calls.length, 1);
    assert.equal(stages.includes('execution'), false);
    assert.equal(stages.includes('field-denied'), code === 'INVALID_QUERY_PLAN');
    assert.equal(client.cacheSize, 0);
  });
}

for (const [reply, code] of [
  [outcome, 'QUERY_UNSUPPORTED'], [{ outcome: 'clarification_required' }, 'QUERY_CLARIFICATION_REQUIRED'],
  [{ outcome: 'cannot_answer', reason: 'SYNTHETIC_HIDDEN_VALUE' }, 'INVALID_QUERY_PLAN'],
  [{ ...outcome, ...count }, 'INVALID_QUERY_PLAN'], [{ outcome: 'authorized' }, 'INVALID_QUERY_PLAN']
]) {
  test('closed outcome contract ' + JSON.stringify(reply), async () => {
    const { client, calls, stages } = fixture(reply, { maxCorrections: code === 'INVALID_QUERY_PLAN' ? 0 : 2 });
    for (let i = 0; i < 2; i++) {
      await assert.rejects(client.ask(rows, 'What would help?'), error => {
        assert.equal(error.code, code);
        assert.doesNotMatch(inspect(error), /SYNTHETIC_HIDDEN_VALUE/);
        return true;
      });
      assert.equal(client.cacheSize, 0);
    }
    assert.deepEqual(stages, []);
    assert.equal(calls.length, 2);
  });
}

test('only authorized business labels resolve, including across metadata grants', async () => {
  const { client, calls } = fixture(select('amount'));
  client.registerDataset({ id: 'items', data: rows, authorize: c => ['a', 'b'].includes(c.tenantId),
    metadataPolicy: c => ({ allowedPaths: ['data[*].amount'], fieldDescriptions: c.tenantId === 'a'
      ? { amount: 'Invoice principal', privateTag: 'SYNTHETIC_HIDDEN_LABEL' } : {} }) });
  const ask = (tenantId, field) => client.ask({ dataset: 'items', context: { tenantId },
    question: 'Return the ' + field + ' of each item' });
  assert.deepEqual((await ask('a', 'invoice principal')).value, [{ amount: 4 }, { amount: 8 }]);
  assert.equal((await ask('a', 'invoice principal')).metrics.cacheType, 'exact');
  await assert.rejects(ask('b', 'invoice principal'), mismatch);
  await assert.rejects(ask('b', 'unrecognized phrase'), mismatch);
  for (const { question, ...context } of calls) assert.doesNotMatch(inspect(context), /privateTag|SYNTHETIC_HIDDEN/);
  assert.deepEqual(calls[1].descriptions, {});
  assert.equal(client.cacheSize, 1);
});

test('ambiguous prose retains the legacy custom string planner and exact reuse', async () => {
  const { client, calls } = fixture(sum);
  const question = 'What should the team review?';
  assert.equal((await client.ask(rows, question)).value, 12);
  assert.equal((await client.ask(rows, question)).metrics.plannerCalls, 0);
  assert.equal(calls.length, 1);
});

test('an explicit first-row request accepts a scalar, and structured select requires a projection', async () => {
  const { client, stages } = fixture({ op: 'get', path: 'data[0].amount' });
  assert.equal((await client.ask(rows, "Show the first row's amount")).value, 4);
  stages.length = 0;
  await assert.rejects(client.ask(rows, 'Prepare the report', {
    requirements: { operation: 'select', fields: ['amount'] }
  }), mismatch);
  assert.equal(stages.includes('execution'), false);
  assert.equal(client.cacheSize, 1);
});

test('structured constraints bind current values and partition cache and concurrent planning', async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { client, calls } = fixture(async context => {
    if (context.requirements.operation === 'count') return count;
    started.resolve();
    await release.promise;
    return parameterPlan;
  });
  const ask = (requirements, floor) => client.ask(rows, 'Prepare the report', { requirements, parameters: { floor } });
  const mutable = structuredClone(required);
  const first = ask(mutable, 3);
  const second = ask(required, 3);
  await started.promise;
  mutable.fields[0] = 'units';
  try { assert.equal((await ask({ operation: 'count' }, 3)).value, 2); }
  finally { release.resolve(); }
  const pair = await Promise.all([first, second]);
  assert.equal(pair.filter(result => result.metrics.deduplicated).length, 1);
  assert.deepEqual(pair.map(result => result.value), [12, 12]);
  assert.equal((await ask(required, 3)).metrics.cacheType, 'exact');
  const rebound = await ask(required, 6);
  assert.deepEqual([rebound.value, rebound.metrics.cacheType], [8, 'parameterized']);
  assert.equal(calls.length, 2);
});

test('explicit bindings reject missing, inverted or literal substitutes and keep both caches empty', async () => {
  for (const filter of [
    { field: 'amount', operator: 'gt', value: 4 }, { ...bindings[0], field: 'units' },
    { ...bindings[0], operator: 'lt' }, { operator: 'NOT', conditions: bindings }
  ]) {
    const { client, stages } = fixture(pipeline({ op: 'filter', ...filter }, { op: 'sum', field: 'amount' }));
    await assert.rejects(client.ask(rows, 'Prepare the report', { requirements: required, parameters: { floor: 4 } }), mismatch);
    assert.equal(client.cacheSize, 0);
    assert.equal(stages.includes('execution'), false);
  }
  const { client, calls } = fixture(sum);
  await assert.rejects(client.ask(rows, 'Total amount', { requirements: required }), mismatch);
  await assert.rejects(client.ask(rows, 'Total amount', { requirements: { operation: 'raw' } }), { code: 'INVALID_REQUEST' });
  assert.equal(calls.length, 0);
});

for (const type of ['exact', 'parameterized']) {
  test('revalidates an incompatible restored ' + type + ' entry', async t => {
    const { client, stages, calls } = fixture(parameterPlan);
    const ask = floor => client.ask(rows, 'Prepare report', { requirements: required, parameters: { floor } });
    await ask(0);
    stages.length = 0;
    const get = PlanCache.prototype.get;
    t.mock.method(PlanCache.prototype, 'get', function (key) {
      const hit = get.call(this, key);
      return hit && key.endsWith(':parameters') === (type === 'parameterized') ? count : hit;
    });
    await assert.rejects(ask(type === 'exact' ? 0 : 1), mismatch);
    assert.equal(calls.length, 1);
    assert.equal(stages.includes('execution'), false);
  });
}

test('templates and correction candidates pass the same compatibility check', async () => {
  const template = fixture(sum, { templates: new Map([['Select privateTag', select('units')]]) });
  await assert.rejects(template.client.ask(rows, 'Select privateTag'), mismatch);
  assert.equal(template.calls.length, 0);
  let attempts = 0;
  const corrected = fixture(() => attempts++ ? count : { op: 'invalid' }, { maxCorrections: 1 });
  await assert.rejects(corrected.client.ask(rows, 'Total amount'), mismatch);
  assert.equal(corrected.client.cacheSize, 0);
});

test('browser endpoint transports refusals and rechecks caller requirements at both boundaries', async t => {
  const history = [];
  let reply = outcome;
  const handler = createPlannerHandler({ authenticate: () => true, authorize: () => ({ schema: getSchema(rows) }),
    plan(input) { history.push(input); return reply; } });
  t.mock.method(globalThis, 'fetch', (url, init) => handler(new Request(url, init)));
  const client = createBrowserQueryClient({ plannerEndpoint: 'https://local.test/plan', plannerDatasetId: 'items' });
  const ask = () => client.ask(rows, 'Prepare the report', { requirements: required, parameters: { floor: 6 } });
  await assert.rejects(ask(), { code: 'QUERY_UNSUPPORTED' });
  reply = { outcome: 'clarification_required' };
  await assert.rejects(ask(), { code: 'QUERY_CLARIFICATION_REQUIRED' });
  reply = count;
  await assert.rejects(ask(), mismatch);
  reply = parameterPlan;
  assert.equal((await ask()).value, 8);
  assert.equal(history.length, 4);
  assert.deepEqual(history[0].requirements, required);
  assert.equal(Object.hasOwn(history[0], 'parameters'), false);
  assert.equal(client.cacheSize, 0);
  t.mock.method(globalThis, 'fetch', () => Response.json(count));
  await assert.rejects(ask(), mismatch);
});

test('worker rejects a refusal before dispatch', async () => {
  let created = 0;
  await assert.rejects(executeInWorker(rows, outcome, { workerFactory() { created++; } }), { code: 'INVALID_QUERY_PLAN' });
  assert.equal(created, 0);
});

test('database outcomes and mismatches exit before obtaining a connection', async () => {
  let connections = 0;
  let reply = outcome;
  const adapter = createPostgresAdapter({
    pool: { async connect() { connections++; return { async query() { return { rows: [{ value: 12 }] }; }, release() {} }; } },
    tables: { items: { table: 'items', columns: ['amount', 'units'], tenantColumn: 'tenant_id', authorize: () => true } }
  });
  const client = createJsonQueryClient({ planDatabaseQuery: () => reply });
  client.registerDataset({ id: 'items', scope: 'entireTable', source: 'postgresql', adapter });
  const ask = () => client.ask({ dataset: 'items', context: { tenantId: 'demo' }, question: 'Sum amount' });
  await assert.rejects(ask(), { code: 'QUERY_UNSUPPORTED' });
  reply = { outcome: 'clarification_required' };
  await assert.rejects(ask(), { code: 'QUERY_CLARIFICATION_REQUIRED' });
  reply = count;
  await assert.rejects(ask(), mismatch);
  assert.equal(connections, 0);
  reply = sum;
  assert.equal((await ask()).value, 12);
  assert.equal(connections, 1);
});

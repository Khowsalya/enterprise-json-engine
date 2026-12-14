import assert from 'node:assert/strict';
import test from 'node:test';
import { createJsonQueryClient, createPlannerHandler, getSchema } from '../src/server/index.js';
import { createBrowserQueryClient } from '../src/browser/index.js';
import { PlanCache } from '../src/core/cache.js';
import { observePlanStage } from '../src/core/telemetry.js';

const rows = [
  { identity: { code: 'a', alias: 'b' }, payload: { labels: ['outside', 'later'], alternate: ['wrong'] } },
  { identity: { code: 'b', alias: 'a' }, payload: { labels: ['earliest', 'later'], alternate: ['wrong'] } },
  { identity: { code: 'b', alias: 'a' }, payload: { labels: ['later'], alternate: ['wrong'] } }
];
const schema = getSchema(rows);
const mismatch = { code: 'QUERY_INTENT_MISMATCH' };
const question = 'In the first row in input order where @identity.code equals the supplied chosen, what is the first value of @payload.labels?';
const unbound = 'In the first row in input order, what is the first value of payload.labels?';
const parameters = { chosen: 'b', other: 'b' };
const filter = { op: 'filter', field: 'identity.code', operator: 'eq', parameter: 'chosen' };
const get = path => ({ op: 'get', path });
const selection = get('data[0].payload.labels[0]');
const pipeline = (...stages) => ({ version: 2, pipeline: stages });
const valid = pipeline(filter, selection);
const wrongRow = pipeline(filter, get('data[1].payload.labels[0]'));

function fixture(registered, reply, options = {}) {
  const executions = [];
  const calls = [];
  const client = createJsonQueryClient({ maxCorrections: 0,
    [observePlanStage]: stage => { if (stage === 'execution') executions.push(stage); },
    llm: async (_prompt, _report, context) => {
      calls.push(context);
      return JSON.stringify(typeof reply === 'function' ? await reply(calls.length, context) : reply);
    }, ...options });
  if (registered) client.registerDataset({ id: 'example', data: rows, schema });
  const ask = (text = question, value = parameters) => registered
    ? client.ask({ dataset: 'example', question: text, parameters: value })
    : client.ask(rows, text, { parameters: value });
  return { client, ask, calls, executions };
}

for (const registered of [false, true]) {
  const mode = registered ? 'registered' : 'raw';
  test(`${mode} first element validates the identifier, the exact predicate and the named binding`, async () => {
    const invalid = [
      pipeline({ ...filter, field: 'identity.alias' }, selection),
      pipeline({ ...filter, parameter: 'other' }, selection),
      pipeline({ ...filter, operator: 'neq' }, selection),
      pipeline({ op: 'filter', field: 'identity.code', operator: 'eq', value: 'b' }, selection),
      pipeline({ op: 'filter', operator: 'OR', conditions: [
        { field: filter.field, operator: 'eq', parameter: 'chosen' },
        { field: filter.field, operator: 'eq', parameter: 'other' }
      ] }, selection),
      pipeline(filter, filter, selection),
      pipeline(filter, { op: 'sort', field: 'identity.code', direction: 'asc' }, selection),
      pipeline(filter, { op: 'offset', value: 1 }, selection),
      wrongRow,
      pipeline(filter, get('data[0].payload.labels[1]')),
      pipeline(filter, get('data[0].payload.alternate[0]')),
      pipeline(filter, get('data[0].payload.labels')),
      pipeline(filter, { op: 'select', fields: ['payload'] }),
      selection
    ];
    for (const plan of invalid) {
      const { ask, client, calls, executions } = fixture(registered, plan, { maxCorrections: 2 });
      await assert.rejects(ask(), mismatch, JSON.stringify(plan));
      assert.equal(calls.length, 1);
      assert.equal(executions.length, 0);
      assert.equal(client.cacheSize, 0);
    }
    const good = fixture(registered, pipeline(get('data'), filter, get('data.0.payload'), get('data.labels[0]')));
    assert.equal((await good.ask()).value, 'earliest');
    await assert.rejects(good.ask(question, { other: 'b' }), { code: 'INVALID_QUERY_PLAN' });
    const denied = fixture(registered, valid, { deniedPaths: ['data[*].payload.labels[*]'] });
    await assert.rejects(denied.ask(), { code: 'INVALID_QUERY_PLAN' });
    assert.equal(denied.executions.length, 0);
    assert.equal(denied.client.cacheSize, 0);
  });

  test(`${mode} first element rechecks exact hits and parameterized hits with current bindings`, async t => {
    const { ask, calls, executions } = fixture(registered, valid);
    assert.equal((await ask()).value, 'earliest');
    assert.equal((await ask()).metrics.cacheType, 'exact');
    const rebound = await ask(question, { chosen: 'a', other: 'a' });
    assert.deepEqual([rebound.value, rebound.metrics.cacheType], ['outside', 'parameterized']);
    executions.length = 0;
    const read = PlanCache.prototype.get;
    const mock = t.mock.method(PlanCache.prototype, 'get', function (key) {
      const hit = read.call(this, key);
      return hit?.version === 2 && key.endsWith(':parameters') ? wrongRow : hit;
    });
    await assert.rejects(ask(question, { chosen: 'a', other: 'b' }), mismatch);
    mock.mock.restore();
    t.mock.method(PlanCache.prototype, 'get', function (key) {
      const hit = read.call(this, key);
      return hit?.version === 2 && !key.endsWith(':parameters') ? wrongRow : hit;
    });
    await assert.rejects(ask(), mismatch);
    assert.deepEqual([calls.length, executions.length], [1, 0]);
  });

  test(`${mode} first element rejects mismatching corrections before execution or publication`, async () => {
    const malformed = { op: 'get', path: '$.payload.labels[0]' };
    const invalid = fixture(registered, attempt => attempt === 1 ? malformed : wrongRow, { maxCorrections: 1 });
    await assert.rejects(invalid.ask(), mismatch);
    assert.deepEqual([invalid.calls.length, invalid.executions.length, invalid.client.cacheSize], [2, 0, 0]);
    const good = fixture(registered, attempt => attempt === 1 ? malformed : valid, { maxCorrections: 1 });
    assert.equal((await good.ask()).value, 'earliest');
    assert.equal((await good.ask()).metrics.cacheType, 'exact');
    assert.deepEqual([good.calls.length, good.executions.length], [2, 2]);
    const executionRetry = fixture(registered, attempt => attempt === 1 ? valid : wrongRow, { maxCorrections: 1 });
    await assert.rejects(executionRetry.ask(question, { chosen: 'unmatched' }), mismatch);
    assert.deepEqual([executionRetry.calls.length, executionRetry.executions.length, executionRetry.client.cacheSize],
      [2, 1, 0]);
  });

  test(`${mode} concurrent first-element requests share plans without sharing binding values or publishing a mismatch`, async () => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const { ask, calls, client, executions } = fixture(registered, async (_attempt, context) => {
      if (context.question === unbound) return selection;
      entered.resolve();
      await release.promise;
      return wrongRow;
    });
    const pending = Promise.allSettled([ask(), ask()]);
    await entered.promise;
    try { assert.equal((await ask(unbound)).value, 'outside'); }
    finally { release.resolve(); }
    assert.deepEqual((await pending).map(result => result.reason?.code), [mismatch.code, mismatch.code]);
    assert.deepEqual([calls.length, executions.length, client.cacheSize], [2, 1, 1]);

    const compatible = fixture(registered, valid);
    const rebound = await Promise.all([compatible.ask(), compatible.ask(question, { chosen: 'a' })]);
    assert.deepEqual(rebound.map(result => result.value), ['earliest', 'outside']);
  });

  test(`${mode} keeps multi-row projections and structured clarification`, async () => {
    const all = fixture(registered, pipeline({ op: 'select', fields: ['payload'] }));
    const result = await all.ask('Return the payload for every row');
    assert.deepEqual(JSON.parse(JSON.stringify(result.value)), rows.map(({ payload }) => ({ payload })));
    const clarification = fixture(registered, { outcome: 'clarification_required' }, { maxCorrections: 2 });
    await assert.rejects(clarification.ask(question, {}), { code: 'QUERY_CLARIFICATION_REQUIRED' });
    assert.deepEqual([clarification.calls.length, clarification.executions.length, clarification.client.cacheSize], [1, 0, 0]);
  });
}

test('planner endpoint and browser each enforce first-element intent without transporting parameter values', async t => {
  let reply = wrongRow;
  const api = createPlannerHandler({ authenticate: () => true, authorize: () => ({ schema }), plan: () => reply });
  const transport = t.mock.method(globalThis, 'fetch', (url, request) => {
    assert.deepEqual(Object.keys(JSON.parse(request.body)).sort(), ['datasetId', 'question']);
    return api(new Request(url, request));
  });
  const client = createBrowserQueryClient({ plannerEndpoint: 'https://local.test/planner', plannerDatasetId: 'example' });
  const ask = () => client.ask(rows, question, { parameters });
  await assert.rejects(ask(), mismatch);
  reply = valid;
  assert.equal((await ask()).value, 'earliest');
  transport.mock.mockImplementation(() => Response.json(wrongRow));
  await assert.rejects(ask(), mismatch);
  assert.equal(client.cacheSize, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient } from '../src/server/index.js';
import { createBrowserQueryClient } from '../src/browser/index.js';
import { barrier, observedClient, waitForBatch } from '../examples/msme-credit/concurrency-fixtures.js';

const sum = JSON.stringify({ op: 'sum', path: 'data', field: 'amount' });
const count = JSON.stringify({ op: 'count', path: 'data' });
const rows = (...amounts) => amounts.map(amount => ({ amount }));
const total = { dataset: 'loans', question: 'Total @amount' };

for (const [platform, createClient] of [['server', createJsonQueryClient], ['browser', createBrowserQueryClient]]) {
  test(`${platform} reuses a plan for inserts, edits and deletes, then replans after clear`, async () => {
    const client = createClient({ llm: async () => sum });
    client.registerDataset({ id: 'loans', data: rows(1000000, 950000, 300000), version: 'import-1' });
    const check = async (amount, calls, cacheType) => {
      const result = await client.ask(total);
      assert.equal(result.value, amount);
      assert.equal(result.metrics.plannerCalls, calls);
      assert.equal(result.metrics.cacheType, cacheType);
      assert.equal(result.datasetVersion, 'import-1');
    };
    await check(2250000, 1, null);
    await check(2250000, 0, 'exact');
    client.updateDataset('loans', rows(1000000, 950000, 300000, 500000));
    await check(2750000, 0, 'exact');
    client.updateDataset('loans', rows(1100000, 950000, 300000, 500000));
    await check(2850000, 0, 'exact');
    client.updateDataset('loans', rows(1100000, 950000, 500000));
    await check(2550000, 0, 'exact');
    client.clearCache();
    await check(2550000, 1, null);
  });
}

test('schema type, field and completeness changes prevent stale plan reuse', async () => {
  let calls = 0;
  const client = createJsonQueryClient({ sampleSize: 2, maxCorrections: 0, llm: async () => { calls++; return sum; } });
  client.registerDataset({ id: 'loans', data: rows(1, 2) });
  await client.ask(total);
  client.updateDataset('loans', rows(1, 2, 3));
  assert.equal((await client.ask(total)).metrics.plannerCalls, 1);
  client.updateDataset('loans', rows(4, 5, 6));
  assert.equal((await client.ask(total)).metrics.plannerCalls, 1);
  client.updateDataset('loans', rows('invalid'));
  await assert.rejects(client.ask(total), { code: 'INVALID_QUERY_PLAN' });
  assert.equal(calls, 4);
  client.updateDataset('loans', [{ balance: 4 }]);
  await assert.rejects(client.ask(total));
  assert.equal(calls, 4);
});

test('declared schemas retain parameterized plans and reject invalid updates atomically', async () => {
  const client = createJsonQueryClient({ llm: async () => JSON.stringify({ version: 2, pipeline: [
    { op: 'filter', field: 'amount', operator: 'gt', parameter: 'threshold' }, { op: 'count' }
  ] }) });
  client.registerDataset({ id: 'loans', data: rows(1, 4), schema: {
    type: 'array', items: { type: 'object', properties: { amount: { type: 'number' } } }
  } });
  const ask = threshold => client.ask({ dataset: 'loans', question: 'Count above threshold', parameters: { threshold } });
  assert.equal((await ask(2)).value, 1);
  assert.throws(() => client.updateDataset('loans', rows('bad')), { code: 'INVALID_SCHEMA' });
  assert.equal((await ask(2)).metrics.cacheType, 'exact');
  client.updateDataset('loans', rows(6, 7, 8));
  const result = await ask(6);
  assert.equal(result.value, 2);
  assert.equal(result.metrics.cacheType, 'parameterized');
  assert.equal(result.metrics.plannerCalls, 0);
});

test('replacement and recreation isolate authorization without evicting another dataset', async () => {
  const client = createJsonQueryClient({ llm: async () => count });
  const register = (id, extra = {}) => client.registerDataset({ id, data: rows(1), ...extra });
  const ask = (dataset, context) => client.ask({ dataset, question: 'Count rows', context });
  register('other');
  register('loans', { tenantId: 'a' });
  await ask('other');
  await ask('loans', { tenantId: 'a' });
  register('loans', { tenantId: 'b', policy: { deniedPaths: ['data[*].amount'] } });
  await assert.rejects(ask('loans', { tenantId: 'a' }), { code: 'ACCESS_DENIED' });
  assert.equal((await ask('loans', { tenantId: 'b' })).metrics.plannerCalls, 1);
  client.disposeDataset('loans');
  register('loans', { tenantId: 'b', policy: { deniedPaths: ['data[*].amount'] } });
  assert.equal((await ask('loans', { tenantId: 'b' })).metrics.plannerCalls, 1);
  assert.equal((await ask('other')).metrics.cacheType, 'exact');
});

test('updates preserve row and history filtering and isolate authorization scopes', async () => {
  const client = createJsonQueryClient({ llm: async () => sum });
  const recent = new Date(Date.now() - 86400000).toISOString();
  const data = amount => [
    { amount, tenant: 'a', date: recent },
    { amount: 99, tenant: 'b', date: recent },
    { amount: 999, tenant: 'a', date: '2000-01-01' }
  ];
  client.registerDataset({ id: 'loans', data: data(2), rowFilter: (row, context) => row.tenant === context.tenantId,
    policy: { dateField: 'date', maxWindowMonths: 6, deniedPaths: ['data[*].tenant'] } });
  const ask = (tenantId, authorizationScope = tenantId, parameters) =>
    client.ask({ ...total, context: { tenantId, authorizationScope }, parameters });
  assert.equal((await ask('a')).value, 2);
  assert.equal((await ask('b')).metrics.plannerCalls, 1);
  client.updateDataset('loans', data(5));
  const result = await ask('a');
  assert.equal(result.value, 5);
  assert.equal(result.metrics.cacheType, 'exact');
  assert.equal((await ask('a', 'another-scope')).metrics.plannerCalls, 1);
  await assert.rejects(ask('a', 'a', { lastMonths: 12 }), { code: 'DATE_RANGE_EXCEEDED' });
});

test('pending planning can be shared across compatible snapshots while stale output is rejected', async () => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const waiting = barrier(3);
  let calls = 0;
  const client = observedClient({ llm: async () => {
    calls++;
    started.resolve();
    return finish.promise;
  } }, () => waiting.arrive());
  client.registerDataset({ id: 'loans', data: rows(1) });
  const old = assert.rejects(client.ask(total), { code: 'DATASET_CHANGED' });
  await started.promise;
  client.updateDataset('loans', rows(2, 3));
  const controller = new AbortController();
  const cancelled = assert.rejects(client.ask({ ...total, signal: controller.signal }), { code: 'QUERY_CANCELLED' });
  const fresh = client.ask(total);
  await waitForBatch(waiting, Promise.allSettled([old, cancelled, fresh]));
  controller.abort();
  await cancelled;
  finish.resolve(sum);
  await old;
  assert.equal((await fresh).value, 5);
  assert.equal(calls, 1);
});

test('content updates preserve plan LRU and original expiry', async t => {
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  const client = createJsonQueryClient({ maxCacheSize: 2, cacheTTL: 100, llm: async () => count });
  client.registerDataset({ id: 'loans', data: rows(1) });
  const ask = question => client.ask({ dataset: 'loans', question });
  await ask('A');
  await ask('B');
  time += 50;
  client.updateDataset('loans', rows(2, 3));
  assert.equal((await ask('A')).metrics.cacheType, 'exact');
  await ask('C');
  assert.equal((await ask('A')).metrics.cacheType, 'exact');
  assert.equal((await ask('B')).metrics.plannerCalls, 1);
  time += 50;
  assert.equal((await ask('A')).metrics.plannerCalls, 1);
});

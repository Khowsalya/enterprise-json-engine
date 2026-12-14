import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient } from '../src/server/index.js';

test('tenant and row authorization precede execution and denied fields remain hidden', () => {
  const client = createJsonQueryClient({ deniedPaths: ['data[*].secret'] });
  client.registerDataset({
    id: 'sales', tenantId: 'alpha', complete: true,
    data: [{ owner: 'A', secret: 1 }, { owner: 'B', secret: 2 }],
    rowFilter: (row, context) => row.owner === context.user,
    policy: { allowedPaths: ['data[*].owner', 'data[*].secret'] }
  });
  const query = { dataset: 'sales', scope: 'entireTable', plan: { op: 'get', path: 'data' } };
  assert.throws(() => client.execute({ ...query, context: { tenantId: 'beta', user: 'A' } }), { code: 'ACCESS_DENIED' });
  assert.equal(JSON.stringify(client.execute({ ...query, context: { tenantId: 'alpha', user: 'A' } })), '[{"owner":"A"}]');
});

test('partial snapshots fail whole-table execution', () => {
  const client = createJsonQueryClient();
  client.registerDataset({ id: 'page', data: [1], scope: 'entireTable' });
  assert.throws(() => client.execute({ dataset: 'page', plan: { op: 'count', path: 'data' } }),
    { code: 'ADAPTER_NOT_AVAILABLE' });
});
test('interprets date-only range boundaries in the dataset timezone', () => {
  const client = createJsonQueryClient();
  const now = new Date();
  now.setUTCDate(now.getUTCDate() - 4);
  const day = now.toISOString().slice(0, 10);
  const next = new Date(+new Date(day) + 86400000).toISOString().slice(0, 10);
  const start = +new Date(day) - 19800000;
  client.registerDataset({
    id: 'dated', complete: true, policy: { dateField: 'date', timeZone: 'Asia/Kolkata' },
    data: [{ date: new Date(start - 1).toISOString() }, { date: new Date(start).toISOString() }, { date: next }]
  });
  assert.equal(client.execute({ dataset: 'dated', scope: 'dateRange',
    parameters: { dateRange: [day, next] }, plan: { op: 'count', path: 'data' } }), 1);
});
test('separates current page from explicitly loaded rows and keeps the page snapshot immutable', () => {
  const page = [1, 2];
  const client = createJsonQueryClient({ datasetCache: true });
  client.registerDataset({ id: 'pages', data: [1, 2, 3], currentPage: page });
  page.push(4);
  const query = { dataset: 'pages', plan: { op: 'count', path: 'data' } };
  assert.equal(client.execute({ ...query, scope: 'currentPage' }), 2);
  assert.equal(client.execute(query), 3);
});
test('routes a partial snapshot to the database only for explicitly wide scopes', async () => {
  let databaseCalls = 0;
  const client = createJsonQueryClient();
  client.registerDataset({
    id: 'paged', data: [1], scope: 'currentPage', pagination: { limit: 1, offset: 0 },
    tenantId: 'alpha', adapter: {
      authorize() {},
      async execute(request) {
        assert.equal(request.context.tenantId, 'alpha');
        databaseCalls++;
        return 300;
      }
    }
  });
  const request = { dataset: 'paged', plan: { op: 'count', path: 'data' }, context: { tenantId: 'alpha' } };
  assert.equal(client.execute(request), 1);
  assert.equal(await client.execute({ ...request, scope: 'entireTable' }), 300);
  assert.throws(() => client.execute({ ...request, context: { tenantId: 'beta' }, scope: 'entireTable' }),
    { code: 'ACCESS_DENIED' });
  assert.equal(databaseCalls, 1);
});
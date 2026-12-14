import test from 'node:test';
import assert from 'node:assert/strict';
import { createPostgresAdapter } from '../src/server/postgresql.js';

test('executes a tenant and date constrained aggregate in a read-only transaction', async () => {
  const calls = [];
  const pool = { connect: async () => ({
    query: async request => { calls.push(request); return { rows: [{ value: '15.33' }] }; },
    release: discard => calls.push(discard)
  }) };
  const adapter = createPostgresAdapter({ pool, referenceClock: () => Date.parse('2026-12-01T00:00:00Z'), tables: {
    sales: {
      table: 'sales', columns: ['amount', 'category'], tenantColumn: 'tenant_id',
      dateColumn: 'created_at', authorize: () => true,
      historyWindow: () => ['2026-01-01', '2026-02-01']
    }
  } });
  const category = "synthetic ' category";
  const request = {
    dataset: 'sales', context: { tenantId: 'tenant-1' },
    plan: { op: 'sum', path: 'data', field: 'amount',
      filters: [{ field: 'category', op: 'eq', value: category }] }
  };
  assert.equal(await adapter.execute(request), '15.33');
  assert.equal(calls[0], 'BEGIN READ ONLY');
  assert.match(calls[2].text, /"tenant_id" = \$1/);
  assert.match(calls[2].text, /"created_at" >= \$2/);
  assert.ok(!calls[2].text.includes(category));
  assert.deepEqual(calls[2].values.slice(0, 4), ['tenant-1', '2025-12-31T18:30:00.000Z', '2026-01-31T18:30:00.000Z', category]);
  assert.deepEqual(calls.slice(3), ['COMMIT', false]);
  assert.throws(() => adapter.compile({ ...request, plan: { ...request.plan, field: 'tenant_id' } }),
    { code: 'ACCESS_DENIED' });
  assert.throws(() => adapter.compile({ ...request, context: {} }), { code: 'ACCESS_DENIED' });
});

test('authorizes SQL source columns before binding and permits derived aliases', () => {
  const adapter = createPostgresAdapter({
    pool: { connect: () => assert.fail('Compilation does not connect') },
    tables: { sales: { table: 'sales', columns: ['category', 'amount'],
      tenantColumn: 'tenant_id', authorize: () => true } }
  });
  const request = { dataset: 'sales', context: { tenantId: 'synthetic' } };
  const compile = (...pipeline) => adapter.compile({ ...request, plan: { version: 2, pipeline } });
  assert.throws(() => compile({ op: 'filter', operator: 'NOT', conditions: [
    { field: 'restricted', operator: 'eq', parameter: 'absent' }
  ] }, { op: 'count' }), { code: 'ACCESS_DENIED', validation: { reason: 'field_not_authorized' } });

  const group = field => ({ op: 'groupBy', field: 'category', aggregations: [
    { op: 'sum', field, as: 'restricted' }
  ] });
  const sort = { op: 'sort', field: 'restricted', direction: 'desc' };
  assert.throws(() => compile(group('restricted'), sort), { code: 'ACCESS_DENIED' });
  const query = compile(group('amount'), sort);
  assert.match(query.text, /SUM\("amount"\)/);
  assert.match(query.text, /ORDER BY "restricted" DESC/);
});
test('invokes a cancellation hook and finishes rollback before releasing the connection', async () => {
  const controller = new AbortController();
  let beginQuery;
  let stop;
  const ready = new Promise(resolve => { beginQuery = resolve; });
  const order = [];
  const connection = {
    query(request) {
      if (typeof request === 'object' && request.text.startsWith('SELECT *')) {
        beginQuery();
        return new Promise((_, reject) => { stop = reject; });
      }
      order.push(typeof request === 'string' ? request : 'timeout');
      return Promise.resolve({ rows: [] });
    },
    release() { order.push('release'); }
  };
  const adapter = createPostgresAdapter({
    pool: { connect: async () => connection },
    tables: { data: { table: 'data', columns: ['amount'], tenantColumn: 'tenant', authorize: () => true } },
    async cancelQuery(client) {
      assert.equal(client, connection);
      stop(Object.assign(new Error('mock interruption'), { code: '57014' }));
      await new Promise(resolve => setTimeout(resolve, 5));
      order.push('cancelled');
    }
  });
  const query = adapter.execute({ dataset: 'data', context: { tenantId: 'test' },
    signal: controller.signal, plan: { op: 'count', path: 'data' } });
  const rejected = assert.rejects(query, { code: 'QUERY_CANCELLED' });
  await ready;
  controller.abort();
  await rejected;
  assert.deepEqual(order, ['BEGIN READ ONLY', 'timeout', 'cancelled', 'ROLLBACK', 'release']);
});

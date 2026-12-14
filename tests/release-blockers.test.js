import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient, QueryError, inspectSchema, parseJson } from '../src/server/index.js';
import { createPostgresAdapter } from '../src/server/postgresql.js';

test('exhaustive discovers rare fields; sampled and automatic modes expose truncation', () => {
  const data = [{ common: 1 }, { common: 2, rare: true }];
  const sampled = inspectSchema(data, { sampleSize: 1 });
  assert.equal(sampled.complete, false);
  assert.deepEqual(sampled.reasons, ['sampled-array']);
  assert.equal(sampled.schema.items.properties.rare, undefined);
  const full = inspectSchema(data, { schemaInference: 'exhaustive', sampleSize: 1 });
  assert.equal(full.complete, true);
  assert.equal(full.schema.items.properties.rare.type, 'boolean');
  const auto = inspectSchema(data, { schemaInference: 'auto', maxSchemaNodes: 3, sampleSize: 1 });
  assert.equal(auto.complete, false);
  assert.deepEqual(auto.reasons, ['exhaustive-budget', 'sampled-array']);
  assert.throws(() => inspectSchema(data, { schemaInference: 'exhaustive', maxSchemaNodes: 3 }),
    { code: 'SCHEMA_LIMIT_EXCEEDED' });
});

test('prunes a nested filter and grouped ranking without leaking field descriptions', async () => {
  const contexts = [];
  const plan = { version: 2, pipeline: [
    { op: 'filter', operator: 'AND', conditions: [
      { operator: 'gt', field: 'metrics.total', value: 1 }, { operator: 'isNotNull', field: 'team' }
    ] },
    { op: 'groupBy', field: 'team', aggregations: [{ op: 'sum', field: 'metrics.total', as: 'total' }] },
    { op: 'topK', field: 'total', value: 1 }
  ] };
  const client = createJsonQueryClient({
    deniedPaths: ['data[*].privateValue'],
    fieldDescriptions: { 'data[*].privateValue': 'never disclose', team: 'Visible team' },
    llm: (_, __, context) => { contexts.push(context); return JSON.stringify(plan); }
  });
  const result = await client.ask([{ team: 'a', metrics: { total: 3, unused: 4 }, privateValue: 5, other: 6 }],
    'Filter where @metrics.total is above one, group by @team and return top rank');
  assert.equal(contexts.length, 1);
  assert.deepEqual(Object.keys(contexts[0].schema.items.properties), ['metrics', 'team']);
  assert.deepEqual(Object.keys(contexts[0].schema.items.properties.metrics.properties), ['total']);
  assert.deepEqual(contexts[0].descriptions, { team: 'Visible team' });
  assert.deepEqual(result.value, [{ team: 'a', total: 3 }]);
});

test('advanced pruning falls back once when an output requires omitted fields', async () => {
  const widths = [];
  const client = createJsonQueryClient({ llm: (_, __, context) => {
    widths.push(Object.keys(context.schema.items.properties).length);
    return JSON.stringify({ version: 2, pipeline: [
      { op: 'filter', field: 'amount', operator: 'gt', value: 1 }
    ] });
  } });
  const output = await client.ask([{ amount: 4, label: 'preserved' }], 'Filter @amount above one');
  assert.deepEqual(widths, [1, 2]);
  assert.equal(output.value[0].label, 'preserved');
});

test('snapshot replacement and authorization changes invalidate pending output', async () => {
  let authorized = true;
  let supply;
  let start;
  const started = new Promise(resolve => { start = resolve; });
  const client = createJsonQueryClient({ llm: () => {
    start();
    return new Promise(resolve => { supply = resolve; });
  } });
  client.registerDataset({ id: 'x', data: [1], authorize: () => authorized });
  const running = client.ask({ dataset: 'x', question: 'count' });
  const rejected = assert.rejects(running, { code: 'ACCESS_DENIED' });
  await started;
  authorized = false;
  supply('{"op":"count","path":"data"}');
  await rejected;
  authorized = true;
  client.updateDataset('x', [1, 2]);
  assert.equal(client.execute({ dataset: 'x', plan: { op: 'count', path: 'data' } }), 2);
});

test('registry memory limit is atomic and is reclaimed on disposal', () => {
  const client = createJsonQueryClient({ maxRegistryBytes: 9, deniedPaths: [] });
  client.registerDataset({ id: 'one', data: ['abcd'] });
  assert.throws(() => client.registerDataset({ id: 'two', data: [2] }), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.throws(() => client.updateDataset('one', ['abcdefgh']), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.equal(client.execute({ dataset: 'one', plan: { op: 'count', path: 'data' } }), 1);
  client.disposeDataset('one');
  client.registerDataset({ id: 'two', data: [2] });
});

test('public failures use safe structured errors', () => {
  assert.throws(() => parseJson('{"synthetic-secret":'), error =>
    error instanceof QueryError && error.code === 'INVALID_DATA' && !error.message.includes('synthetic-secret'));
  assert.throws(() => createPostgresAdapter(), { name: 'QueryError', code: 'INVALID_SCHEMA' });
});

test('PostgreSQL binds tenant, history and nested parameters with ordered top-K', () => {
  const adapter = createPostgresAdapter({ pool: { connect() {} }, referenceClock: () => Date.parse('2026-12-01T00:00:00Z'), tables: { report: {
    table: 'purchases', columns: ['amount', 'team'], tenantColumn: 'tenant_id', dateColumn: 'created_at',
    authorize: context => context.tenantId === 'alpha',
    historyWindow: (_, requested) => requested
  } } });
  const plan = { version: 2, pipeline: [
    { op: 'filter', operator: 'OR', conditions: [
      { operator: 'between', field: 'amount', parameter: 'range' },
      { operator: 'isNull', field: 'team' }
    ] },
    { op: 'groupBy', field: 'team', aggregations: [{ op: 'sum', field: 'amount', as: 'total' }] },
    { op: 'topK', field: 'total', value: 2 }
  ] };
  const request = { dataset: 'report', context: { tenantId: 'alpha' }, dateRange: ['2026-10-01', '2026-11-01'],
    parameters: { range: [3, 9] }, plan };
  const sql = adapter.compile(request);
  assert.deepEqual(sql.values, ['alpha', '2026-09-30T18:30:00.000Z', '2026-10-31T18:30:00.000Z', 3, 9, 2]);
  assert.match(sql.text, /"created_at" >= \$2::timestamptz AND "created_at" < \$3::timestamptz/);
  assert.match(sql.text, /"team" IS NULL/);
  assert.match(sql.text, /SUM\("amount"\)/);
  assert.match(sql.text, /ORDER BY "total" DESC NULLS LAST LIMIT \$6$/);
  assert.throws(() => adapter.compile({ ...request, context: { tenantId: 'beta' } }), { code: 'ACCESS_DENIED' });
  assert.throws(() => adapter.compile({ ...request, dateRange: ['2026-02-30', '2026-03-01'] }),
    { code: 'DATE_RANGE_EXCEEDED' });
  assert.throws(() => adapter.compile({ ...request, parameters: {} }), { code: 'INVALID_QUERY_PLAN' });
});

test('PostgreSQL maps statement timeout and discards a connection after rollback failure', async () => {
  let released;
  const pool = { connect: async () => ({
    async query(input) {
      if (input === 'ROLLBACK') throw Error('synthetic rollback failure');
      if (typeof input === 'object' && input.text.startsWith('SELECT *')) {
        throw Object.assign(Error('synthetic timeout'), { code: '57014' });
      }
    },
    release(discard) { released = discard; }
  }) };
  const adapter = createPostgresAdapter({ pool, tables: { report: {
    table: 'purchases', columns: ['amount'], tenantColumn: 'tenant_id', authorize: () => true
  } } });
  await assert.rejects(adapter.execute({ dataset: 'report', context: { tenantId: 'alpha' },
    plan: { op: 'sum', path: 'data', field: 'amount' } }), { code: 'EXECUTION_TIMEOUT' });
  assert.equal(released, true);
});
test('explicit fields omitted by sampling fail before invoking the planner', async () => {
  const client = createJsonQueryClient({ sampleSize: 1, llm() { assert.fail('unexpected provider call'); } });
  await assert.rejects(client.ask([{ common: 1 }, { missing: 2 }], 'Select @missing'),
    { code: 'SCHEMA_INCOMPLETE' });
  await assert.rejects(client.ask([{ common: 1 }], 'Select @missing'), { code: 'FIELD_UNAVAILABLE' });
});
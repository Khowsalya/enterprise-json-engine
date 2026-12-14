import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { createJsonQueryClient } from '../src/server/index.js';
import { createPostgresAdapter } from '../src/server/postgresql.js';

const scope = { tenantId: 'alpha', department: 'finance' };
const dateRange = ['2026-10-01', '2026-11-01'];
const operands = [scope.tenantId, scope.department, ...dateRange];
const datePolicy = { timeZone: 'UTC', defaultWindowMonths: 6, maxWindowMonths: 6 };
const pipeline = (...stages) => ({ version: 2, pipeline: stages });
const aggregate = op => ({ op, ...(op === 'count' ? {} : { field: 'amount' }) });
const sumPlan = pipeline(aggregate('sum'));
const amountColumns = ['id', 'department', 'occurred_on', 'category', 'amount'];
const base = table => `FROM eje_test12.${table} WHERE tenant_id = $1 AND department = $2
  AND occurred_on >= $3::date AND occurred_on < $4::date`;
const decimal = value => value === null ? null : String(value);
const ms = value => Number(value.toFixed(3));

function makeAdapter(pool, table, options = {}) {
  return createPostgresAdapter({
    pool, statementTimeoutMs: 3000,
    referenceClock: () => Date.parse('2026-12-01T00:00:00Z'),
    tables: { report: {
      schema: 'eje_test12', table, columns: amountColumns, tenantColumn: 'tenant_id',
      dateColumn: 'occurred_on', dateColumnType: 'date', historicalPolicy: datePolicy,
      rowColumns: ['department'], rowConstraints: context => [{ column: 'department', value: context.department }],
      authorize: context => context.tenantId === scope.tenantId && context.department === scope.department
    } },
    ...options
  });
}

const request = (plan, options = {}) => ({ dataset: 'report', scope: 'dateRange', dateRange, context: scope, plan, ...options });

async function seedVerification(admin) {
  await admin.query(`
    CREATE SCHEMA eje_test12;
    GRANT USAGE ON SCHEMA eje_test12 TO eje_test_reader;
    CREATE TABLE eje_test12.fixture (
      id integer PRIMARY KEY, tenant_id text NOT NULL, department text NOT NULL,
      occurred_on date NOT NULL, category text, amount numeric(18,2), private_note text
    );
    INSERT INTO eje_test12.fixture VALUES
      (1, 'alpha', 'finance', '2026-10-01', 'domestic', 100.25, 'private-synthetic'),
      (2, 'alpha', 'finance', '2026-10-31', 'domestic', 116.25, 'private-synthetic'),
      (3, 'alpha', 'finance', '2026-10-20', 'domestic', NULL, 'private-synthetic'),
      (4, 'alpha', 'finance', '2026-10-20', 'supplier''s export', NULL, 'private-synthetic'),
      (5, 'beta', 'finance', '2026-10-20', 'domestic', 999.00, 'private-synthetic'),
      (6, 'alpha', 'other', '2026-10-20', 'domestic', 999.00, 'private-synthetic'),
      (7, 'alpha', 'finance', '2026-09-30', 'domestic', 999.00, 'private-synthetic'),
      (8, 'alpha', 'finance', '2026-11-01', 'domestic', 999.00, 'private-synthetic');
    GRANT SELECT (id, tenant_id, department, occurred_on, category, amount)
      ON eje_test12.fixture TO eje_test_reader;
  `);
}

async function verifyOperations(admin, pool) {
  const queries = [];
  const releases = [];
  const observedPool = { async connect() {
    const connection = await pool.connect();
    return {
      async query(query) {
        queries.push(query);
        if (query === 'BEGIN READ ONLY') {
          const result = await connection.query(query);
          const { rows } = await connection.query('SHOW transaction_read_only');
          assert.equal(rows[0].transaction_read_only, 'on');
          return result;
        }
        return connection.query(query);
      },
      release(discard) { releases.push(discard); connection.release(discard); }
    };
  } };
  const adapter = makeAdapter(observedPool, 'fixture');
  const table = base('fixture');
  const verified = [];
  const select = (...fields) => ({ op: 'select', fields });
  const filter = (field, operator, value) => ({ op: 'filter', field, operator, value });
  const sort = (field, direction) => ({ op: 'sort', field, direction });
  const limit = value => ({ op: 'limit', value });
  const ids = select('id');
  const checkRows = async (label, plan, nativeSQL, values = operands, parameters) => {
    const actual = await adapter.execute(request(plan, parameters ? { parameters } : undefined));
    const expected = (await pool.query(nativeSQL, values)).rows;
    assert.deepEqual(actual, expected, label);
    verified.push(label);
    return actual;
  };
  const checkValue = async (label, plan, nativeSQL, expected, values = operands) => {
    const native = (await pool.query(nativeSQL, values)).rows[0].value;
    const actual = await adapter.execute(request(plan));
    assert.equal(decimal(actual), decimal(native), label);
    if (expected !== undefined) assert.equal(decimal(actual), expected);
    verified.push(label);
  };

  await checkRows('projection and numeric filter', pipeline(filter('amount', 'gte', 105), ids, sort('id', 'asc')),
    `SELECT id ${table} AND amount >= $5 ORDER BY id`, [...operands, 105]);
  const quote = "supplier's export";
  const bound = pipeline({ op: 'filter', field: 'category', operator: 'eq', parameter: 'category' }, ids);
  const compiled = adapter.compile(request(bound, { parameters: { category: quote } }));
  assert.ok(!compiled.text.includes(quote));
  assert.equal(compiled.values[4], quote);
  await checkRows('bound text with an apostrophe', bound, `SELECT id ${table} AND category = $5`,
    [...operands, quote], { category: quote });
  await checkRows('parameter rebound', bound, `SELECT id ${table} AND category = $5 ORDER BY id`,
    [...operands, 'missing'], { category: 'missing' });
  await checkRows('half-open date constraints and sort', pipeline(ids, sort('id', 'asc')), `SELECT id ${table} ORDER BY id`);
  await checkRows('sort plus limit', pipeline(ids, sort('id', 'desc'), limit(2)), `SELECT id ${table} ORDER BY id DESC LIMIT 2`);
  await checkRows('top-K', pipeline(select('id', 'amount'), { op: 'topK', field: 'amount', value: 2 }),
    `SELECT id, amount ${table} ORDER BY amount DESC NULLS LAST LIMIT 2`);
  await checkRows('bottom-K', pipeline(select('id', 'amount'), { op: 'bottomK', field: 'amount', value: 2 }),
    `SELECT id, amount ${table} ORDER BY amount ASC NULLS LAST LIMIT 2`);
  await checkRows('isNull', pipeline({ op: 'filter', field: 'amount', operator: 'isNull' }, ids, sort('id', 'asc')),
    `SELECT id ${table} AND amount IS NULL ORDER BY id`);
  await checkRows('isNotNull', pipeline({ op: 'filter', field: 'amount', operator: 'isNotNull' }, ids, sort('id', 'asc')),
    `SELECT id ${table} AND amount IS NOT NULL ORDER BY id`);
  for (const [op, sql, expected] of [
    ['count', 'COUNT(*)', '4'], ['sum', 'SUM(amount)', '216.50'], ['avg', 'AVG(amount)'],
    ['min', 'MIN(amount)', '100.25'], ['max', 'MAX(amount)', '116.25']
  ]) await checkValue(op, pipeline(aggregate(op)), `SELECT ${sql} AS value ${table}`, expected);
  for (const [op, sql, expected] of [
    ['sum', 'COALESCE(SUM(amount), 0)', '0'], ['avg', 'AVG(amount)', null],
    ['min', 'MIN(amount)', null], ['max', 'MAX(amount)', null]
  ]) await checkValue('empty ' + op, pipeline(filter('id', 'eq', 0), aggregate(op)),
    `SELECT ${sql} AS value ${table} AND id = 0`, expected);
  await checkRows('grouping', pipeline({ op: 'groupBy', field: 'category', aggregations: [
    { op: 'sum', field: 'amount', as: 'total' }, { op: 'count', as: 'rows' }
  ] }, sort('category', 'asc')), `SELECT category, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS rows
    ${table} GROUP BY category ORDER BY category`);
  const input = { dataset: 'report', question: 'Synthetic finance aggregate', context: scope,
    scope: 'dateRange', parameters: { dateRange } };
  const client = createJsonQueryClient({ planDatabaseQuery: () => sumPlan });
  client.registerDataset({ id: 'report', source: 'postgresql', adapter, complete: true });
  assert.equal((await client.ask(input)).value, '216.50');
  await admin.query("UPDATE eje_test12.fixture SET amount = 100.26 WHERE id = 1");
  const nativeFresh = (await pool.query(`SELECT SUM(amount) AS value ${table}`, operands)).rows[0].value;
  assert.equal((await client.ask(input)).value, nativeFresh);
  assert.equal(nativeFresh, '216.51');
  verified.push('fresh value through repeated managed ask');
  await admin.query('UPDATE eje_test12.fixture SET amount = $1 WHERE id = 3', ['9007199254740993.01']);
  await checkValue('decimal beyond JavaScript safe integer precision',
    pipeline(filter('id', 'eq', 3), aggregate('sum')), `SELECT SUM(amount) AS value ${table} AND id = 3`,
    '9007199254740993.01');
  await admin.query('UPDATE eje_test12.fixture SET amount = NULL WHERE id = 3');

  const { rows: [privileges] } = await pool.query(`
    SELECT has_column_privilege('eje_test12.fixture', 'amount', 'SELECT') AS may_read_amount,
           has_column_privilege('eje_test12.fixture', 'private_note', 'SELECT') AS may_read_note,
           has_table_privilege('eje_test12.fixture', 'INSERT, UPDATE, DELETE') AS may_write
  `);
  assert.deepEqual(privileges, { may_read_amount: true, may_read_note: false, may_write: false });
  const beforeDenials = queries.length;
  for (const [input, code] of [
    [request(sumPlan, { dataset: 'unlisted' }), 'ACCESS_DENIED'],
    [request(sumPlan, { context: { ...scope, tenantId: 'beta' } }), 'ACCESS_DENIED'],
    [request(sumPlan, { context: { ...scope, department: 'other' } }), 'ACCESS_DENIED'],
    [request(pipeline(select('private_note'))), 'ACCESS_DENIED'],
    [request(sumPlan, { dateRange: ['2026-01-01', '2026-11-01'] }), 'DATE_RANGE_EXCEEDED'],
    [request(pipeline({ op: 'distinct', field: 'category' })), 'UNSUPPORTED_OPERATION'],
    [request(pipeline(sort('id', 'asc'), { op: 'offset', value: 2 })), 'UNSUPPORTED_OPERATION'],
    [request(pipeline({ op: 'offset', value: 2 })), 'UNSUPPORTED_OPERATION']
  ]) await assert.rejects(adapter.execute(input), { code });
  assert.equal(queries.length, beforeDenials);
  assert.ok(releases.every(discard => discard === false));
  assert.throws(() => makeAdapter(pool, 'invalid table name'), { code: 'INVALID_SCHEMA' });
  return { verified, unsupported: ['distinct', 'offset'], privileges, successfulReleases: releases.length,
    decimalSum: '216.50', freshSum: nativeFresh };
}

async function verifyInterrupts(admin, pool) {
  const blocker = await admin.connect();
  const control = await pool.connect();
  let activePid;
  const calls = [];
  const trackedPool = { async connect() {
    const connection = await pool.connect();
    activePid = connection.processID;
    return {
      query(query) { if (typeof query === 'string') calls.push(query); return connection.query(query); },
      release(discard) { calls.push(discard ? 'discard' : 'release'); connection.release(discard); }
    };
  } };
  const cancellation = new AbortController();
  try {
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE eje_test12.fixture IN ACCESS EXCLUSIVE MODE');
    const timeout = makeAdapter(trackedPool, 'fixture', { statementTimeoutMs: 100 });
    await assert.rejects(timeout.execute(request(sumPlan)), { code: 'EXECUTION_TIMEOUT', message: 'EXECUTION_TIMEOUT' });
    assert.deepEqual(calls.splice(0), ['BEGIN READ ONLY', 'ROLLBACK', 'release']);
    const cancellable = makeAdapter(trackedPool, 'fixture', {
      statementTimeoutMs: 5000,
      async cancelQuery() {
        const { rows } = await control.query('SELECT pg_cancel_backend($1) AS cancelled', [activePid]);
        if (rows[0].cancelled) calls.push('cancel');
      }
    });
    const outcome = assert.rejects(cancellable.execute(request(sumPlan, { signal: cancellation.signal })),
      { code: 'QUERY_CANCELLED', message: 'QUERY_CANCELLED' });
    try {
      const stopAt = performance.now() + 1500;
      let locked = false;
      while (performance.now() < stopAt) {
        if (activePid !== undefined) {
          const { rows } = await control.query(`SELECT 1 FROM pg_stat_activity
            WHERE pid = $1 AND wait_event_type = 'Lock'`, [activePid]);
          if (rows.length) { locked = true; break; }
        }
        await sleep(10);
      }
      assert.ok(locked, 'The managed SELECT reached the lock before cancellation');
    } finally {
      cancellation.abort();
      await outcome;
    }
    assert.deepEqual(calls.splice(0), ['BEGIN READ ONLY', 'cancel', 'ROLLBACK', 'release']);
  } finally {
    await blocker.query('ROLLBACK').finally(() => blocker.release());
    control.release();
  }
  const recovered = await makeAdapter(trackedPool, 'fixture').execute(request(sumPlan));
  assert.equal(recovered, '216.51');
  return { timeout: 'EXECUTION_TIMEOUT', cancellation: 'QUERY_CANCELLED',
    driverCancellationObserved: true, rolledBackAndReleased: true, recovered };
}

function median(times) {
  times.sort((a, b) => a - b);
  return ms(times[Math.floor(times.length / 2)]);
}

async function measure(work, repetitions = 5) {
  const times = [];
  let value;
  for (let index = 0; index < repetitions; index++) {
    const start = performance.now();
    value = await work();
    times.push(performance.now() - start);
  }
  return { value, samples: times.length, p50Ms: median(times) };
}

async function benchmark(admin, pool, sizes) {
  const results = [];
  const domains = [
    { table: 'msme', label: 'MSME credits', tenantEvery: 5, otherDepartmentEvery: 7, amountModulo: 10001 },
    { table: 'supply', label: 'Supply-chain purchases', tenantEvery: 4, otherDepartmentEvery: 9, amountModulo: 50001 }
  ];
  for (const { table, label, tenantEvery, otherDepartmentEvery, amountModulo } of domains) {
    await admin.query(`CREATE TABLE eje_test12.${table} (LIKE eje_test12.fixture INCLUDING ALL);
      CREATE INDEX ON eje_test12.${table} (tenant_id, department, occurred_on);
      GRANT SELECT (id, tenant_id, department, occurred_on, category, amount)
        ON eje_test12.${table} TO eje_test_reader`);
    const adapter = makeAdapter(pool, table);
    let populated = 0;
    for (const size of sizes) {
      if (size === 1_000_000 && (process.availableMemory?.() ?? 0) < 512 * 1024 ** 2) {
        results.push({ domain: label, rows: size, skipped: 'Available process memory below 512 MiB' });
        continue;
      }
      await admin.query(`INSERT INTO eje_test12.${table}
        SELECT i, CASE WHEN i % $4 = 0 THEN 'beta' ELSE 'alpha' END,
          CASE WHEN i % $5 = 0 THEN 'other' ELSE 'finance' END,
          '2026-09-20'::date + (i % 45), $3, (i % $6)::numeric / 100, NULL
        FROM generate_series($1::integer, $2::integer) AS i`,
      [populated + 1, size, label, tenantEvery, otherDepartmentEvery, amountModulo]);
      populated = size;
      await admin.query(`ANALYZE eje_test12.${table}`);
      const nativeSQL = `SELECT COALESCE(SUM(amount), 0) AS value ${base(table)}`;
      const qualified = await pool.query(`SELECT COUNT(*) AS value ${base(table)}`, operands);
      const samples = size === 1_000_000 ? 3 : 5;
      const native = await measure(() => pool.query(nativeSQL, operands), samples);
      const expected = native.value.rows[0].value;
      const compiled = adapter.compile(request(sumPlan));
      const generated = await measure(() => pool.query(compiled.text, compiled.values), samples);
      const transactional = await measure(() => adapter.execute(request(sumPlan)), samples);
      assert.equal(generated.value.rows[0].value, expected);
      assert.equal(transactional.value, expected);
      const explanation = await pool.query('EXPLAIN (FORMAT JSON) ' + compiled.text, compiled.values);
      const hasAggregate = node => node['Node Type'] === 'Aggregate' || (node.Plans ?? []).some(hasAggregate);
      assert.ok(hasAggregate(explanation.rows[0]['QUERY PLAN'][0].Plan));
      const concurrent = await measure(() => Promise.all(Array.from({ length: 4 }, () =>
        adapter.execute(request(sumPlan)))), 3);
      assert.deepEqual(concurrent.value, Array(4).fill(expected));
      await admin.query(`UPDATE eje_test12.${table} SET amount = amount + 0.01
        WHERE id = (SELECT min(id) ${base(table)})`, operands);
      const fresh = (await pool.query(nativeSQL, operands)).rows[0].value;
      assert.equal(await adapter.execute(request(sumPlan)), fresh);
      assert.notEqual(fresh, expected);
      results.push({ domain: label, rows: size, qualifyingRows: Number(qualified.rows[0].value),
        transferredRows: generated.value.rowCount, serverAggregate: true, fresh: true,
        serialSamples: native.samples, nativeP50Ms: native.p50Ms, generatedP50Ms: generated.p50Ms,
        readOnlyAdapterP50Ms: transactional.p50Ms, concurrentFourSamples: concurrent.samples,
        concurrentFourP50Ms: concurrent.p50Ms, nodeRssBytes: process.memoryUsage().rss,
        nodeRssHighWaterBytes: process.resourceUsage().maxRSS * 1024 });
    }
  }
  return results;
}

async function measurePlanning() {
  const rows = [{ amount: '100.25' }, { amount: '116.25' }];
  let mockCalls = 0;
  const makeClient = () => createJsonQueryClient({
    llm() { mockCalls++; return JSON.stringify(sumPlan); }, decimalScale: 2
  });
  const client = makeClient();
  const coldPlanning = [];
  const cachedPlanning = [];
  const timedAsk = async (queryClient, timings) => {
    const result = await queryClient.ask(rows, 'Sum amount');
    timings.push(result.metrics.planningTimeMs);
    return result;
  };
  const cold = await measure(() => timedAsk(makeClient(), coldPlanning));
  assert.equal(cold.value.value, '216.50');
  await client.ask(rows, 'Sum amount');
  const before = mockCalls;
  const cached = await measure(() => timedAsk(client, cachedPlanning));
  assert.equal(cached.value.metrics.cacheType, 'exact');
  assert.equal(mockCalls, before);
  return { samples: cold.samples, coldMockPlanningP50Ms: median(coldPlanning),
    cachedPlanningP50Ms: median(cachedPlanning),
    coldEndToEndP50Ms: cold.p50Ms, cachedEndToEndP50Ms: cached.p50Ms, cachedMockCalls: 0,
    source: 'synthetic JSON snapshot, scripted plan, no provider HTTP or database' };
}

export async function verifyPostgres({ admin, pool, sizes = [100, 1000, 10000, 100000] }) {
  assert.ok(sizes.every((size, index) => [100, 1000, 10000, 100000, 1000000].includes(size) &&
    (index === 0 || sizes[index - 1] < size)));
  await seedVerification(admin);
  const operations = await verifyOperations(admin, pool);
  const interruption = await verifyInterrupts(admin, pool);
  return { server: (await pool.query('SHOW server_version')).rows[0].server_version,
    operations, interruption, databaseBenchmark: await benchmark(admin, pool, sizes), planningBenchmark: await measurePlanning() };
}

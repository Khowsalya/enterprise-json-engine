import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient, executePlan } from '../src/server/index.js';
import { createPostgresAdapter } from '../src/server/postgresql.js';

const count = { op: 'count' };
const sum = { op: 'sum', field: 'amount' };
const pipeline = (...stages) => ({ version: 2, pipeline: stages });
const dateFilter = (field = 'date') => ({ op: 'filter', field, operator: 'dateRange', parameter: 'window' });
const clock = () => Date.parse('2026-12-01T00:00:00+05:30');
const day = ['2026-11-15', '2026-11-16'];
const midnightRows = [
  '2026-11-14T18:29:59.999Z', '2026-11-15T00:00:00+05:30',
  '2026-11-15T18:29:59.999Z', '2026-11-15T19:30:00+01:00'
].map((date, i) => ({ date, amount: 10 ** i }));
const question = 'How many applications were received in the last three months?';

test('three-month count tells a mocked HTTP planner that history is already enforced', async () => {
  let calls = 0;
  const client = createJsonQueryClient({
    referenceClock: clock, provider: 'gemini', model: 'synthetic', apiKey: 'synthetic',
    aiBudget: { maxAICalls: 2 },
    fetchImpl: async (_url, { body }) => {
      calls++;
      const prompt = JSON.parse(body).contents[0].parts[0].text;
      const context = JSON.parse(prompt.split('\n')[1]);
      assert.equal(context.question, question);
      assert.deepEqual(context.historicalScope,
        { mode: 'rolling', timeZone: 'Asia/Kolkata', referenceDate: '2026-12-01', dateField: 'date' });
      assert.equal(context.parameterTypes, undefined);
      assert.match(prompt, /already enforces historicalScope/);
      const plan = calls === 1
        ? pipeline({ ...dateFilter(), parameter: 'lastMonths' }, count)
        : pipeline(count);
      if (calls === 2) assert.match(prompt, /"reason":"missing_parameter"/);
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }] });
    }
  });
  client.registerDataset({ id: 'applications', complete: true, policy: { dateField: 'date' },
    data: ['2026-08-31', '2026-09-01', '2026-10-01', '2026-11-30', '2026-12-01'].map(date => ({ date })) });
  const request = { dataset: 'applications', scope: 'dateRange', question };
  assert.equal((await client.ask(request)).value, 3);
  assert.equal((await client.ask(request)).cached, true);
  assert.equal(calls, 2);
});

test('Kolkata authorization and a repeated parameterized pipeline filter include the same midnight rows', async () => {
  const client = createJsonQueryClient({ referenceClock: clock,
    llm: async () => JSON.stringify(pipeline(dateFilter(), sum)) });
  client.registerDataset({ id: 'applications', data: midnightRows, complete: true, policy: { dateField: 'date' } });
  const request = { dataset: 'applications', scope: 'dateRange', parameters: { dateRange: day, window: day } };
  assert.equal(client.execute({ ...request, plan: pipeline(sum) }), 110);
  assert.equal(client.execute({ ...request, plan: pipeline(dateFilter(), sum) }), 110);
  assert.equal((await client.ask({ ...request, question: 'Sum amount on the selected business day.' })).value, 110);
});

test('UTC and New York day boundaries use wall-clock midnight through both DST transitions', () => {
  for (const [timeZone, days, start, end] of [
    ['UTC', day, '2026-11-15T00:00:00Z', '2026-11-16T00:00:00Z'],
    ['America/New_York', ['2024-03-10', '2024-03-11'], '2024-03-10T05:00:00Z', '2024-03-11T04:00:00Z'],
    ['America/New_York', ['2024-11-03', '2024-11-04'], '2024-11-03T04:00:00Z', '2024-11-04T05:00:00Z']
  ]) {
    const rows = [Date.parse(start) - 1, Date.parse(start), Date.parse(end) - 1, Date.parse(end)]
      .map(time => ({ date: new Date(time).toISOString() }));
    assert.equal(executePlan(rows, pipeline(dateFilter(), count), { timeZone, parameters: { window: days } }), 2);
  }
  assert.throws(() => executePlan([], pipeline(dateFilter(), count), {
    parameters: { window: ['2025-02-29T10:00:00+05:30', '2025-03-01'] }
  }), { code: 'INVALID_QUERY_PLAN' });
});

test('financial year, last month and rolling month use the trusted business calendar in a leap year', async () => {
  let now = Date.parse('2024-03-31T18:30:00Z');
  const client = createJsonQueryClient({ referenceClock: () => now, llm: async () => JSON.stringify(pipeline(count)) });
  client.registerDataset({ id: 'leap', complete: true, policy: { dateField: 'date', fiscalYearStartMonth: 4 },
    data: ['2024-02-28', '2024-02-29', '2024-03-01', '2024-03-31', '2024-04-01'].map(date => ({ date })) });
  const ask = question => client.ask({ dataset: 'leap', question, scope: 'dateRange' });
  assert.equal((await ask('Count this financial year')).value, 0);
  assert.equal((await ask('Count last month')).value, 2);
  now = Date.parse('2024-03-31T12:00:00Z');
  assert.equal((await ask('Count this financial year')).value, 4);
  assert.equal((await ask('Count last one month')).value, 3);
  assert.equal((await ask('Count last month')).value, 2);
});

test('history caches isolate reference day, dataset, timezone and replacement policy while keeping independent bindings', async () => {
  let now = clock();
  const client = createJsonQueryClient({ referenceClock: () => now,
    llm: async () => JSON.stringify(pipeline(dateFilter('reviewDate'), count)) });
  const register = (id, timeZone, maxWindowMonths = 24) => client.registerDataset({
    id, complete: true, policy: { dateField: 'date', timeZone, maxWindowMonths },
    data: midnightRows.map(row => ({ ...row, reviewDate: row.date }))
  });
  register('a', 'Asia/Kolkata');
  register('b', 'UTC');
  const ask = (dataset, window = day) => client.ask({
    dataset, question: 'Count applications whose reviewDate is within the window parameter.', parameters: { window }
  });
  assert.equal((await ask('a')).value, 2);
  const warm = await ask('a', ['2026-11-15T18:29:59.999Z', '2026-11-15T18:30:00.000Z']);
  assert.equal(warm.metrics.cacheType, 'parameterized');
  assert.equal(warm.value, 1);
  const utc = await ask('b');
  assert.equal(utc.value, 2);
  assert.equal(utc.cached, false);
  now += 86400000;
  assert.equal((await ask('a')).cached, false);
  register('a', 'UTC');
  assert.equal((await ask('a')).cached, false);
  register('a', 'UTC', 12);
  assert.equal((await ask('a')).cached, false);
});

test('full history and oversized history reject before planning without trusting context or parameters', async () => {
  let calls = 0;
  const client = createJsonQueryClient({ referenceClock: clock, llm: async () => {
    calls++;
    return JSON.stringify(pipeline(count));
  } });
  const data = ['2000-01-01', '2026-11-20'].map(date => ({ date }));
  client.registerDataset({ id: 'restricted', data, complete: true, policy: { dateField: 'date' } });
  const request = { dataset: 'restricted', question: 'Count records', context: { allowFullHistory: true } };
  await assert.rejects(client.ask({ ...request, scope: 'fullHistory' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(client.ask({ ...request, question: 'Count records across the full history' }), { code: 'ACCESS_DENIED' });
  await assert.rejects(client.ask({ ...request, question: 'Count the last 36 months' }), { code: 'DATE_RANGE_EXCEEDED' });
  assert.throws(() => client.execute({ ...request, scope: 'fullHistory', plan: pipeline(count) }), { code: 'ACCESS_DENIED' });
  assert.throws(() => client.execute({ ...request, plan: pipeline(count),
    parameters: { dateRange: ['2000-01-01', '2026-11-30'] } }), { code: 'DATE_RANGE_EXCEEDED' });
  assert.equal(calls, 0);
  assert.equal(client.execute({ ...request, scope: 'entireTable', plan: pipeline(count) }), 1);

  client.registerDataset({ id: 'granted', data, complete: true, tenantId: 'a', policy: { dateField: 'date', allowFullHistory: true },
    rowFilter: row => row.date === '2000-01-01' });
  const full = { dataset: 'granted', scope: 'fullHistory', plan: pipeline(count) };
  assert.throws(() => client.execute(full), { code: 'ACCESS_DENIED' });
  assert.equal(client.execute({ ...full, context: { tenantId: 'a' } }), 1);
});

test('safe diagnostics identify nested rejected filters and never include unknown operator or binding names', async () => {
  const client = createJsonQueryClient({ maxCorrections: 0, llm: async () => JSON.stringify(pipeline(
    { op: 'filter', operator: 'AND', conditions: [{ operator: 'dateRange', field: 'date', parameter: 'syntheticSecret' }] }, count
  )) });
  await assert.rejects(client.ask(midnightRows, 'Count'), error => {
    assert.deepEqual(error.planning.validationDiagnostics, [
      { phase: 'validation', stageIndex: 0, operation: 'filter', operator: 'dateRange', reason: 'missing_parameter' }
    ]);
    assert.doesNotMatch(JSON.stringify(error), /syntheticSecret/);
    return true;
  });
});

test('PostgreSQL compiles native mandatory and parameterized history in the same timezone', () => {
  const adapter = createPostgresAdapter({ referenceClock: clock, pool: { connect() {} }, tables: {
    timestamps: { table: 'events', columns: ['date'], tenantColumn: 'tenant', dateColumn: 'date',
      authorize: () => true, historicalPolicy: { timeZone: 'Asia/Kolkata', maxWindowMonths: 6 } },
    days: { table: 'daily', columns: ['date'], tenantColumn: 'tenant', dateColumn: 'date', dateColumnType: 'date',
      authorize: () => true, historicalPolicy: { timeZone: 'Asia/Kolkata' } }
  } });
  const request = { dataset: 'timestamps', context: { tenantId: 'test' }, dateRange: day,
    parameters: { window: day }, plan: pipeline(dateFilter(), count) };
  const sql = adapter.compile(request);
  assert.deepEqual(sql.values.slice(0, 5), ['test', ...Array(2).fill(['2026-11-14T18:30:00.000Z', '2026-11-15T18:30:00.000Z']).flat()]);
  assert.match(sql.text, /"date" >= \$2::timestamptz AND "date" < \$3::timestamptz/);
  const dates = adapter.compile({ ...request, dataset: 'days',
    dateRange: ['2026-11-15T01:00:00+05:30', '2026-11-16T01:00:00+05:30'] });
  assert.deepEqual(dates.values.slice(0, 5), ['test', '2026-11-16', '2026-11-17', ...day]);
  assert.match(dates.text, /"date" >= \$2::date AND "date" < \$3::date/);
  assert.throws(() => adapter.compile({ ...request, dateRange: undefined, scope: 'fullHistory' }), { code: 'ACCESS_DENIED' });
  assert.throws(() => adapter.compile({ ...request, dateRange: ['2026-01-01', day[1]] }), { code: 'DATE_RANGE_EXCEEDED' });
});

test('registered PostgreSQL planning receives native history and authorized full history still binds the tenant', async () => {
  const queries = [];
  const pool = { connect: async () => ({
    query: async input => { if (input.text?.includes('FROM')) queries.push(input); return { rows: [{ value: 3 }] }; },
    release() {}
  }) };
  const adapter = createPostgresAdapter({ referenceClock: clock, pool, tables: {
    ledger: { table: 'ledger', columns: ['date'], tenantColumn: 'tenant', dateColumn: 'date',
      authorize: context => context.tenantId === 'a', historicalPolicy: { allowFullHistory: true } }
  } });
  const client = createJsonQueryClient({ planDatabaseQuery: ({ historicalScope }) => {
    assert.equal(historicalScope.mode, 'rolling');
    assert.equal(historicalScope.referenceDate, '2026-12-01');
    return pipeline(count);
  } });
  client.registerDataset({ id: 'ledger', source: 'postgresql', adapter, complete: true });
  const request = { dataset: 'ledger', context: { tenantId: 'a' } };
  assert.equal((await client.ask({ ...request, scope: 'dateRange', question })).value, 3);
  assert.deepEqual(queries[0].values.slice(0, 3), ['a', '2026-08-31T18:30:00.000Z', '2026-11-30T18:30:00.000Z']);
  assert.equal(await client.execute({ ...request, scope: 'fullHistory', plan: pipeline(count) }), 3);
  assert.deepEqual(queries[1].values, ['a', 1001]);
  await assert.rejects(client.ask({ ...request, context: { tenantId: 'b' }, scope: 'fullHistory', question }), { code: 'ACCESS_DENIED' });
});

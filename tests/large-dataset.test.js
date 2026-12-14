import assert from 'node:assert/strict';
import test from 'node:test';
import { createJsonQueryClient, executePlan, inspectSchema, validatePlan } from '../src/server/index.js';
import { mockGeminiOptions, mockGeminiResponse, promptContext } from '../examples/msme-credit/concurrency-fixtures.js';
import { benchmarkLimits, declaredSchema, domains, makeRows, pipeline, workloads } from '../benchmarks/large-dataset-fixtures.js';

const json = value => JSON.parse(JSON.stringify(value));

for (const domain of Object.keys(domains)) {
  test(`${domain} fixture is seeded and stable across size tiers`, () => {
    assert.deepEqual(makeRows(domain, 100), makeRows(domain, 1000).slice(0, 100));
    assert.notDeepEqual(makeRows(domain, 100, 1), makeRows(domain, 100, 2));
  });

  test(`${domain} deterministic plans match the independent oracle at 10,000 rows`, async t => {
    const data = makeRows(domain, 10_000);
    const limits = benchmarkLimits(data.length);
    const client = createJsonQueryClient(limits);
    client.registerDataset({ id: domain, data, schema: declaredSchema(domain), complete: true });
    for (const { name, plan, parameters, oracle } of workloads(domain)) await t.test(name, () => {
      const expected = oracle(data, parameters);
      const validated = validatePlan(plan, { ...limits, parameters });
      assert.deepEqual(json(client.execute({ dataset: domain, plan: validated, parameters })), expected);
      assert.deepEqual(json(executePlan(data, validated, { ...limits, parameters })), expected);
    });
  });

  for (const schemaInference of ['sample', 'exhaustive', 'declared']) {
    test(`${domain} ${schemaInference} schema preserves cold, exact and parameterized results`, async () => {
      const data = makeRows(domain, 1000);
      const limits = benchmarkLimits(data.length);
      const workload = workloads(domain).find(item => item.name === 'filtered-sum');
      let attempts = 0;
      const client = createJsonQueryClient(mockGeminiOptions(async (_url, { body }) => {
        attempts++;
        assert.doesNotMatch(JSON.stringify(promptContext(body).schema), /internalMarker/);
        return mockGeminiResponse(workload.plan);
      }, { ...limits, maxSchemaNodes: limits.maxDataNodes, requireCompleteSchema: false,
        schemaInference: schemaInference === 'declared' ? 'sample' : schemaInference }));
      client.registerDataset({ id: domain, data, complete: true,
        ...(schemaInference === 'declared' && { schema: declaredSchema(domain) }) });
      const { question } = workload;
      for (const [floor, cacheType] of [[5000, null], [5000, 'exact'], [6500, 'parameterized']]) {
        const parameters = { floor };
        const result = await client.ask({ dataset: domain, question, parameters });
        assert.equal(result.value, workload.oracle(data, parameters));
        assert.equal(result.metrics.cacheType, cacheType);
        assert.equal(result.metrics.schemaStatus.mode, schemaInference);
        assert.doesNotMatch(JSON.stringify(result.plan), /internalMarker/);
      }
      assert.equal(attempts, 1);
      if (schemaInference !== 'declared') {
        const schema = inspectSchema(data, { ...limits, maxSchemaNodes: limits.maxDataNodes, schemaInference });
        assert.equal(schema.complete, schemaInference === 'exhaustive');
      }
    });
  }
}

test('10,000-row tenant, row, field, metadata and historical grants survive elevated benchmark limits', async () => {
  const data = makeRows('msme', 10_000).map(row => row.tenantId === 'tenant-b' ? { ...row, loanAmount: 999_999_999 } : row);
  const limits = benchmarkLimits(data.length);
  const plan = pipeline({ op: 'filter', field: 'loanAmount', operator: 'gte', value: 7000 }, { op: 'sum', field: 'loanAmount' });
  const question = 'What is the total @loanAmount for the selected records?';
  const context = { tenantId: 'tenant-a', authorizationScope: 'north-reviewer' };
  let controller = new AbortController(), revision = 1, calls = 0;
  const client = createJsonQueryClient({ ...limits, maxCorrections: 0, referenceClock: () => Date.parse('2025-12-01T00:00:00Z'),
    llm: async prompt => {
      calls++;
      assert.doesNotMatch(prompt, /internalMarker|synthetic-private-marker|annualTurnover|hidden-field-metadata|999999999/);
      return JSON.stringify(plan);
    } });
  client.registerDataset({ id: 'protected', data, schema: declaredSchema('msme'), complete: true, tenantId: 'tenant-a',
    authorizationState: () => ({ revision, signal: controller.signal }),
    rowFilter: (row, scope) => row.tenantId === scope.tenantId && row.branch === 'north',
    metadataPolicy: () => ({ allowedPaths: ['data[*].loanAmount'], fieldDescriptions: { loanAmount: 'Approved amount' } }),
    policy: { dateField: 'applicationDate', allowedPaths: ['data[*].loanAmount', 'data[*].applicationDate'], timeZone: 'UTC' } });
  const request = { dataset: 'protected', context, question, scope: 'dateRange',
    parameters: { dateRange: ['2025-09-01', '2025-11-01'] } };
  const expected = data.filter(row => row.tenantId === 'tenant-a' && row.branch === 'north' && row.loanAmount >= 7000 &&
    row.applicationDate >= '2025-09-01' && row.applicationDate < '2025-11-01').reduce((sum, row) => sum + row.loanAmount, 0);
  assert.ok(expected > 0);
  for (const cacheType of [null, 'exact']) {
    const result = await client.ask(request);
    assert.equal(result.value, expected);
    assert.equal(result.metrics.cacheType, cacheType);
    assert.doesNotMatch(JSON.stringify(result.plan), /7000|internalMarker|tenantId/);
  }
  await assert.rejects(client.ask({ ...request, context: { ...context, tenantId: 'tenant-b' } }), { code: 'ACCESS_DENIED' });
  await assert.rejects(client.ask({ ...request, parameters: { dateRange: ['2020-01-01', '2025-11-01'] } }), { code: 'DATE_RANGE_EXCEEDED' });
  assert.throws(() => client.execute({ ...request, plan: pipeline({ op: 'sum', field: 'annualTurnover' }) }), { code: 'INVALID_QUERY_PLAN' });
  await assert.rejects(client.ask({ ...request, question: 'What is the total @annualTurnover?' }));
  assert.equal(calls, 1);
  controller.abort();
  await assert.rejects(client.ask(request), { code: 'ACCESS_DENIED' });
  controller = new AbortController();
  revision++;
  const restored = await client.ask(request);
  assert.equal(restored.value, expected);
  assert.equal(restored.metrics.cacheType, null);
  assert.equal(calls, 2);
});

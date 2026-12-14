import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureSchema, runComparison } from '../benchmarks/raw-json-comparison.js';
import { authorizedRows, comparisonData, comparisonWorkloads, updatedRows } from '../benchmarks/raw-json-fixtures.js';
import { pipeline } from '../benchmarks/large-dataset-fixtures.js';
import { createLiveBudget, liveConfig } from '../benchmarks/raw-json-live.js';
import { createJsonQueryClient } from '../src/server/index.js';
import { observePlanStage } from '../src/core/telemetry.js';

const size = 100;
const domain = 'supply';
const workload = comparisonWorkloads(domain).find(item => item.name === 'average');
const average = field => pipeline({ op: 'avg', field });
const expected = 4832.64;
const rows = authorizedRows(comparisonData(domain, size));
const fresh = updatedRows(domain, rows).slice(0, size);
const dataset = 'synthetic';
const unavailable = { phase: 'validation', reason: 'field_unavailable', stageIndex: 0 };
const arms = ['engine-raw-cold', 'registered-cold', 'registered-exact', 'registered-fresh'];

function response(plan) {
  return Response.json({
    candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 584, candidatesTokenCount: 20, totalTokenCount: 604 }
  });
}

function capture(prompts, next) {
  return async (_url, { body }) => {
    const [instructions, context, feedback] = JSON.parse(body).contents[0].parts[0].text.split('\n');
    prompts.push({ instructions, context: JSON.parse(context), feedback });
    return next(prompts.length);
  };
}

function managedClient(transport, observe, overrides) {
  const client = createJsonQueryClient({ provider: 'gemini', model: 'synthetic', apiKey: 'mock-key', fetchImpl: transport,
    maxRetries: 0, maxCorrections: 1, aiBudget: { maxAICalls: 2 }, [observePlanStage]: observe, ...overrides });
  client.registerDataset({ id: dataset, schema: fixtureSchema(domain), data: rows, complete: true,
    tenantId: 'synthetic-tenant', policy: { deniedPaths: ['data[*].warehouse'] },
    metadataPolicy: () => ({ allowedPaths: ['data'] }) });
  return client;
}

const managedRequest = { dataset, question: workload.question, context: { tenantId: 'synthetic-tenant' },
  requirements: { operation: 'avg', fields: ['procurementCost'] } };

test('Test 10F both versions compute the same raw and registered average with the full authorized prompt schema', async () => {
  for (const plan of [workload.plan, { op: 'avg', path: 'data', field: 'procurementCost' }]) {
    const prompts = [];
    const { results } = await runComparison({ domain, size, test10f: 'single-attempt',
      transport: capture(prompts, () => response(plan)) });
    assert.deepEqual(results.map(item => item.arm), arms);
    assert.deepEqual(results.map(item => item.status), arms.map(() => 'correct'));
    assert.deepEqual(results.map(item => item.comparison.actual), [expected, expected, expected, workload.oracle(fresh)]);
    assert.notEqual(workload.oracle(fresh), expected);
    assert.deepEqual(results.map(item => item.attempts.length), [1, 1, 0, 0]);
    assert.deepEqual(results.map(item => item.cacheType), [null, null, 'exact', 'exact']);
    assert.ok(results.every(item => item.attempts.every(attempt => !Object.hasOwn(attempt, 'syntheticPlan'))));

    const [raw, registered] = prompts;
    assert.equal(raw.instructions, registered.instructions);
    assert.match(raw.instructions, /path rooted at data/);
    assert.match(raw.instructions, /Start directly on root arrays/);
    assert.deepEqual(raw.context.schemaStatus, { complete: false, reasons: ['sampled-array'], mode: 'sample' });
    assert.deepEqual(registered.context.schemaStatus, { complete: true, mode: 'declared', reasons: [] });
    for (const prompt of prompts) {
      const { schema, question, descriptions } = prompt.context;
      assert.equal(question, workload.question);
      assert.equal(schema.type, 'array');
      assert.equal(schema.items.type, 'object');
      const fields = schema.items.properties;
      assert.deepEqual(fields.procurementCost, { type: 'number' });
      assert.deepEqual(fields.orderQuantity, { type: 'number' });
      assert.deepEqual(fields.warehouse, { type: 'string' });
      assert.equal(Object.keys(fields).length, 12);
      assert.ok(Object.hasOwn(descriptions, 'data[*].procurementCost'));
      assert.ok(!Object.hasOwn(fields, 'internalMarker'));
      assert.ok(!Object.hasOwn(prompt.context, 'datasetId'));
      assert.equal(prompt.feedback, undefined);
    }
    assert.deepEqual(raw.context.schema, registered.context.schema);
  }
});

test('Test 10F the bare aggregate question prunes schema on both paths', async () => {
  const prompts = [];
  const transport = capture(prompts, () => response(workload.plan));
  const client = managedClient(transport);
  const question = 'What is the average procurementCost?';
  assert.equal((await client.ask(rows, question)).value, expected);
  const { requirements, ...request } = managedRequest;
  assert.equal((await client.ask({ ...request, question })).value, expected);
  for (const { context } of prompts) {
    assert.deepEqual(context.schema.items.properties, { procurementCost: { type: 'number' } });
  }
});

test('Test 10F plausible candidates reproduce the stage-zero rejection with strict declared fields', async () => {
  const examples = [
    [average('procurement_cost'), unavailable],
    [average('ProcurementCost'), unavailable],
    [average('data.procurementCost'), unavailable],
    [average('data[0].procurementCost'), unavailable],
    [pipeline({ op: 'get', path: 'data.items' }, workload.plan.pipeline[0]), unavailable],
    [{ op: 'avg', path: 'data', field: 'procurement_cost' }, { phase: 'validation', reason: 'field_unavailable' }],
    [average('warehouse'), { ...unavailable, reason: 'incompatible_field_type' }]
  ];
  for (const [badPlan, diagnostic] of examples) {
    const prompts = [];
    const { results } = await runComparison({ domain, size, test10f: 'single-attempt',
      transport: capture(prompts, call => response(call === 1 ? workload.plan : badPlan)) });
    const [raw, registered, exact, updated] = results;
    assert.equal(raw.status, 'correct');
    assert.equal(registered.status, 'malformed');
    assert.equal(registered.reason, 'INVALID_QUERY_PLAN');
    assert.deepEqual(registered.validationDiagnostics, [diagnostic]);
    assert.equal(exact.status, 'skipped');
    assert.equal(updated.status, 'skipped');
    assert.equal(prompts.length, 2);
  }
});

test('Test 10F sampled raw input still rejects an unknown reference and dataset binding is host scoped', async () => {
  const prompts = [];
  const plans = [average('procurement_cost'), { ...workload.plan, dataset }, { ...workload.plan, dataset }];
  const client = managedClient(capture(prompts, call => response(plans[call - 1])), undefined, { maxCorrections: 0 });
  const askRaw = () => client.ask(rows, workload.question);
  await assert.rejects(askRaw(), error => {
    assert.equal(error.code, 'INVALID_QUERY_PLAN');
    assert.deepEqual(error.planning.validationDiagnostics, [{ phase: 'execution', reason: 'invalid_execution' }]);
    return true;
  });
  await assert.rejects(askRaw(), { code: 'INVALID_QUERY_PLAN' });
  assert.equal((await client.ask(managedRequest)).value, expected);
  assert.equal(prompts.length, 3);
});

test('Test 10F one registered correction leaves the rejected plan unexecuted and uncached', async () => {
  const prompts = [];
  const stages = [];
  const invalidField = 'unavailableAmount';
  const client = managedClient(capture(prompts, call => {
    assert.equal(client.cacheSize, 0);
    assert.ok(!stages.includes('execution'));
    assert.ok(call <= 2);
    return response(call === 1 ? average(invalidField) : { ...workload.plan, dataset });
  }), stage => stages.push(stage));
  await assert.rejects(client.ask({ ...managedRequest, context: { tenantId: 'wrong' } }), { code: 'ACCESS_DENIED' });
  assert.equal(prompts.length, 0);
  const corrected = await client.ask(managedRequest);
  assert.equal(corrected.value, expected);
  assert.equal(corrected.metrics.plannerCalls, 2);
  assert.equal(corrected.metrics.httpAttempts, 2);
  assert.equal(corrected.metrics.inputTokens, 1168);
  assert.equal(corrected.metrics.outputTokens, 40);
  assert.equal(client.cacheSize, 1);
  assert.equal(stages.filter(stage => stage === 'execution').length, 1);
  assert.equal(prompts[1].feedback, 'Previous plan was invalid or could not execute. Return a corrected plan.' +
    ' Validation diagnostic: {"reason":"field_unavailable","stageIndex":0,"operation":"avg"}');
  assert.ok(!JSON.stringify(prompts).includes(invalidField));
  assert.ok(prompts.every(({ context }) => !Object.hasOwn(context.schema.items.properties, 'warehouse')));
  assert.deepEqual(prompts[1].context, prompts[0].context);
  const exact = await client.ask(managedRequest);
  client.updateDataset(dataset, fresh);
  const updated = await client.ask(managedRequest);
  for (const [result, value] of [[exact, expected], [updated, workload.oracle(fresh)]]) {
    assert.equal(result.value, value);
    assert.equal(result.metrics.cacheType, 'exact');
    assert.equal(result.metrics.plannerCalls, 0);
    assert.equal(result.metrics.httpAttempts, 0);
  }
  assert.equal(prompts.length, 2);
});

test('Test 10F a second invalid candidate fails closed under schema, field, dataset, intent and resource checks', async () => {
  const cases = [
    [average('data.procurementCost'), 'INVALID_QUERY_PLAN', 'field_unavailable'],
    [average('warehouse'), 'INVALID_QUERY_PLAN', 'field_not_authorized'],
    [{ ...workload.plan, dataset: 'different-dataset' }, 'INVALID_QUERY_PLAN', 'invalid_plan_or_schema'],
    [average('orderQuantity'), 'QUERY_INTENT_MISMATCH'],
    [pipeline(...Array.from({ length: 11 }, () => ({ op: 'count' }))), 'QUERY_TOO_COMPLEX']
  ];
  for (const [badPlan, code, reason] of cases) {
    const prompts = [];
    const stages = [];
    const client = managedClient(capture(prompts, call => response(call === 1 ? average('missing') : badPlan)),
      stage => stages.push(stage));
    await assert.rejects(client.ask(managedRequest), error => {
      assert.equal(error.code, code);
      assert.equal(error.planning.plannerCalls, 2);
      assert.equal(error.planning.httpAttempts, 2);
      assert.equal(error.planning.validationDiagnostics[0].reason, 'field_unavailable');
      if (reason) assert.equal(error.planning.validationDiagnostics[1].reason, reason);
      return true;
    });
    assert.ok(!stages.includes('execution'));
    assert.equal(client.cacheSize, 0);
    assert.equal(prompts.length, 2);
  }
});

test('Test 10F profiles account for bounded recovery and emit only opted-in sanitized candidates', async () => {
  const markers = { field: 'privateFieldMarker', value: 'privateLiteralMarker', dataset: 'privateDatasetMarker',
    alias: 'privateAliasMarker', extra: 'privatePropertyMarker' };
  const invalidRoot = pipeline({ op: 'avg', field: 'data[12345].ProcurementCost' });
  const cases = [
    ['single-attempt', 2, [workload.plan, invalidRoot], ['correct', 'malformed', 'skipped', 'skipped'], 0],
    ['bounded-correction', 3, [workload.plan, invalidRoot, workload.plan], arms.map(() => 'correct'), 1]
  ];
  for (const [profile, maxRequests, replies, statuses, corrections] of cases) {
    const options = liveConfig(['--live', `--test-10f=${profile}`, '--capture-synthetic-plans'], {});
    assert.deepEqual(options.sizes, [100]);
    assert.deepEqual(options.selectedDomains, ['supply']);
    assert.deepEqual(options.workloadNames, ['average']);
    assert.equal(options.limits.maxRequests, maxRequests);
    assert.equal(options.limits.maxTotalOutputTokens, maxRequests * 1024);
    const budget = createLiveBudget(options.limits);
    const prompts = [];
    const { results, summary } = await runComparison({ ...options, domain, size, budget,
      transport: capture(prompts, call => response(replies[call - 1])) });
    assert.deepEqual(results.map(item => item.arm), arms);
    assert.deepEqual(results.map(item => item.status), statuses);
    const [raw, registered] = results;
    assert.equal(prompts.length, maxRequests);
    assert.equal(budget.report().requests, maxRequests);
    assert.equal(summary['engine-raw-cold'].firstAttemptAccuracy, 1);
    const cold = summary['registered-cold'];
    assert.equal(cold.firstAttemptAccuracy, 0);
    assert.equal(cold.finalAccuracy, corrections);
    assert.equal(cold.correctionCount, corrections);
    assert.equal(cold.httpAttempts, corrections + 1);
    assert.equal(cold.inputTokens, 584 * (corrections + 1));
    assert.equal(cold.outputTokens, 20 * (corrections + 1));
    assert.ok(cold.endToEnd.meanMs >= 0 && cold.provider.meanMs >= 0);
    assert.equal(summary['registered-fresh'].httpAttempts, 0);
    assert.equal(summary['registered-fresh'].firstAttemptAccuracy, null);
    assert.equal(raw.attempts[0].syntheticPlan.schema.procurementCost, 'number');
    assert.deepEqual(registered.attempts[0].syntheticPlan.candidate.stages,
      [{ op: 'avg', field: { kind: 'case-mismatch', path: 'data[index].procurementCost' } }]);
    assert.ok(!JSON.stringify(results).includes('12345'));
  }
  const unsafe = { ...pipeline({ op: 'filter', field: markers.field, operator: 'eq', value: markers.value },
    { op: 'groupBy', field: 'internalMarker', aggregations: [{ op: 'avg', field: 'procurementCost', as: markers.alias }] }),
  dataset: markers.dataset, [markers.extra]: markers.value };
  const { results } = await runComparison({ domain, size, test10f: 'single-attempt', captureSyntheticPlans: true,
    transport: capture([], call => response(call === 1 ? workload.plan : unsafe)) });
  const candidate = results[1].attempts[0].syntheticPlan.candidate;
  assert.equal(candidate.dataset, 'redacted');
  assert.deepEqual(candidate.stages.map(stage => stage.field.kind), ['redacted', 'redacted']);
  for (const marker of [...Object.values(markers), 'internalMarker']) assert.ok(!JSON.stringify(results).includes(marker));
});

test('Test 10F rejects incompatible profile settings and does not retry transport failures', async () => {
  assert.throws(() => liveConfig(['--live', '--capture-synthetic-plans'], {}), /diagnostics require/);
  assert.throws(() => liveConfig(['--live', '--test-10f=single-attempt', '--sizes=10'], {}), /fixed Test 10F/);
  assert.throws(() => liveConfig(['--live', '--test-10f=bounded-correction'], { EJE_LIVE_MAX_REQUESTS: '2' }), /global request/);
  assert.throws(() => liveConfig(['--live', '--test-10f=bounded-correction'], { EJE_LIVE_MAX_TOTAL_OUTPUT_TOKENS: '2048' }),
    /global request and output budget/);
  let calls = 0;
  const { results } = await runComparison({ domain, size, test10f: 'bounded-correction',
    transport: async () => ++calls === 1 ? response(workload.plan) : new Response(null, { status: 503 }) });
  assert.equal(calls, 2);
  assert.equal(results[1].status, 'provider-failure');
  assert.equal(results[1].attempts.length, 1);
  assert.equal(results[1].correctionCount, 0);
});

test('Test 10F bounded correction adds no request when the first registered candidate is valid', async () => {
  const options = liveConfig(['--live', '--test-10f=bounded-correction'], {});
  const budget = createLiveBudget(options.limits);
  const { results, summary } = await runComparison({ ...options, domain, size, budget,
    transport: async () => response(workload.plan) });
  assert.deepEqual(results.map(item => item.status), arms.map(() => 'correct'));
  assert.equal(budget.report().requests, 2);
  assert.equal(summary['registered-cold'].firstAttemptAccuracy, 1);
  assert.equal(summary['registered-cold'].finalAccuracy, 1);
  assert.equal(summary['registered-cold'].correctionCount, 0);
});

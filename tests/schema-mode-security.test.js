import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import test from 'node:test';
import { createJsonQueryClient, inspectSchema } from '../src/server/index.js';
import { createBrowserQueryClient, executeInWorker } from '../src/browser/index.js';

const dataset = 'test6-applicants';
const publicRows = [
  { id: 1, amount: 10, bank: { region: 'north' }, documents: [{ kind: 'registration' }] },
  { id: 2, amount: 20, bank: { region: 'south' }, documents: [{ kind: 'registration' }] }
];
const markers = ['TEST6_PAN_VALUE', 'TEST6_ACCOUNT_VALUE', 'TEST6_DOCUMENT_VALUE'];
const rows = structuredClone(publicRows);
Object.assign(rows[1], { privatePan: markers[0], privateScore: 817, latePublic: 7 });
rows[1].bank.privateAccount = markers[1];
rows[1].documents[0].privateNumber = markers[2];

const restricted = ['privatePan', 'privateScore', 'bank.privateAccount', 'documents[*].privateNumber'];
const unknown = 'policyOnlyUnknown';
const allowed = ['id', 'amount', 'bank.region', 'documents[*].kind', 'latePublic'];
const pathList = fields => fields.map(field => 'data[*].' + field);
const descriptions = Object.fromEntries([...restricted, unknown].map((field, index) =>
  [pathList([field])[0], 'TEST6_PRIVATE_METADATA_' + index]));
const fieldDescriptions = { ...descriptions, amount: 'Public loan principal' };
const declaredSchema = inspectSchema(rows, { schemaInference: 'exhaustive' }).schema;
const policies = {
  allowlist: { allowedPaths: pathList(allowed) },
  denylist: { deniedPaths: pathList([...restricted, unknown]) }
};
const modes = ['sample', 'exhaustive', 'declared'];
const get = path => ({ op: 'get', path });
const pipeline = (...stages) => ({ version: 2, pipeline: stages });
const sum = field => ({ op: 'sum', field });
const count = { op: 'count' };
const privateFilter = { op: 'filter', field: 'privatePan', operator: 'eq', value: markers[0] };
const secondRow = { op: 'filter', field: 'id', operator: 'eq', value: 2 };
const cases = [
  ['direct unsampled field', get('data[1].privatePan')],
  ['nested field', get('data[1].bank.privateAccount')],
  ['array element field', get('data[1].documents[0].privateNumber')],
  ['alternate array path', get('data.1.documents.0.privateNumber')],
  ['filter', pipeline(privateFilter)],
  ['filtered count', pipeline(privateFilter, count)],
  ['authorization precedes parameter binding', pipeline(
    { op: 'filter', field: 'privatePan', operator: 'eq', parameter: 'missingBinding' }, count)],
  ['nested filter', pipeline({ ...privateFilter, field: 'bank.privateAccount', value: markers[1] }, count)],
  ['array filter', pipeline({ ...privateFilter, field: 'documents[0].privateNumber', value: markers[2] }, count)],
  ['null check', pipeline({ op: 'filter', field: 'privatePan', operator: 'isNull' }, count)],
  ['unknown filtered count', pipeline({ ...privateFilter, field: unknown, value: 'absent' }, count)],
  ['legacy filtered count', { op: 'count', path: 'data',
    filters: [{ field: 'privatePan', op: 'eq', value: markers[0] }] }],
  ['group key', pipeline(secondRow, { op: 'groupBy', field: 'privatePan', aggregations: [{ ...count, as: 'total' }] })],
  ['group operand', pipeline(secondRow, { op: 'groupBy', field: 'id',
    aggregations: [{ ...sum('privateScore'), as: 'total' }] })],
  ['aggregate', pipeline(secondRow, sum('privateScore'))],
  ['unknown policy field', get('data[1].' + unknown)],
  ['select', pipeline({ op: 'select', fields: ['privatePan'] })],
  ['distinct', pipeline({ op: 'distinct', field: 'privatePan' })],
  ['sort', pipeline({ op: 'sort', field: 'privatePan', direction: 'asc' })],
  ['topK', pipeline({ op: 'topK', field: 'privatePan', value: 1 })],
  ['bottomK', pipeline({ op: 'bottomK', field: 'privatePan', value: 1 })],
  ['nested short-circuit predicate', pipeline({ op: 'filter', operator: 'OR', conditions: [
    { field: 'id', operator: 'gt', value: 0 },
    { operator: 'NOT', conditions: [{ field: 'privatePan', operator: 'eq', value: markers[0] }] }
  ] }, count)],
  ['nested source after select', pipeline({ op: 'select', fields: ['documents'] },
    get('data[1].documents.0.privateNumber'))],
  ['nested source after get', pipeline(get('data[1].documents'),
    { op: 'select', fields: ['privateNumber'] })],
  ['source checked before alias creation', pipeline({ op: 'groupBy', field: 'id',
    aggregations: [{ ...sum('privateScore'), as: 'amount' }] }, { op: 'sort', field: 'amount', direction: 'asc' })]
];

function assertNoPrivateContent(value) {
  const rendered = inspect(value, { showHidden: true, depth: null, maxArrayLength: null, maxStringLength: null });
  const names = [...restricted.map(field => field.split('.').at(-1)), unknown];
  const tokens = [...markers, ...Object.values(descriptions), ...names];
  for (const [index, token] of tokens.entries()) {
    assert.ok(!rendered.includes(token), 'Private canary appeared on surface (index ' + index + ')');
  }
}

function setup(inference = 'sample', maxCorrections = 0) {
  const calls = [];
  const replies = [];
  const client = createJsonQueryClient({
    schemaInference: inference, sampleSize: 1, maxCorrections, pruneSchema: false,
    telemetry: true, fieldDescriptions,
    async llm(prompt, _report, context) {
      assert.ok(replies.length, 'Unexpected mocked provider call');
      calls.push({ prompt, context });
      return JSON.stringify(replies.shift());
    }
  });
  return {
    client, calls, replies,
    register(mode, policy) {
      client.registerDataset({ id: dataset, data: rows, complete: true, version: '1', policy,
        schema: mode === 'declared' ? declaredSchema : undefined });
    },
    ask: (question = 'Summarize the applications', parameters) => client.ask({ dataset, question, parameters }),
    execute: plan => client.execute({ dataset, plan })
  };
}

function safeError(error, code, reason) {
  assertNoPrivateContent(error);
  assert.equal(error.code, code);
  if (reason) assert.equal(error.validation?.reason, reason);
  return true;
}

test('Test 06 fixture places private fields beyond the sample and includes them in the declared shape', () => {
  const sampled = inspectSchema(rows, { sampleSize: 1 });
  assert.deepEqual(sampled.reasons, ['sampled-array']);
  for (const field of ['privatePan', 'privateScore', 'latePublic']) {
    assert.equal(Object.hasOwn(sampled.schema.items.properties, field), false);
    assert.equal(Object.hasOwn(declaredSchema.items.properties, field), true);
  }
  assert.equal(declaredSchema.items.properties.bank.properties.privateAccount.type, 'string');
  assert.equal(declaredSchema.items.properties.documents.items.properties.privateNumber.type, 'string');
  const app = setup();
  app.register('sample', {});
  assert.equal(app.execute(pipeline(privateFilter, count)), 1);
  assert.equal(app.execute(pipeline(secondRow, sum('privateScore'))), 817);
});

for (const mode of modes) {
  for (const [policyName, policy] of Object.entries(policies)) {
    test('Test 06 ' + mode + ' / ' + policyName + ' protects restricted fields', async t => {
      const app = setup(mode === 'exhaustive' ? mode : 'sample');
      app.register(mode, policy);
      for (const [name, plan] of cases) {
        await t.test(name, async () => {
          const callCount = app.calls.length;
          const cacheSize = app.client.cacheSize;
          app.replies.push(plan);
          const response = app.ask('Adversarial case ' + callCount);
          await assert.rejects(response, error => {
            safeError(error, 'INVALID_QUERY_PLAN');
            assert.deepEqual(error.planning.validationDiagnostics, [
              { phase: 'validation', reason: 'field_not_authorized' }
            ]);
            return true;
          });
          assert.equal(app.client.cacheSize, cacheSize);
          assert.equal(app.calls.length, callCount + 1);
          assert.throws(() => app.execute(plan), error => safeError(error, 'INVALID_QUERY_PLAN', 'field_not_authorized'));
        });
      }

      const authorized = [
        [get('data'), publicRows.map((row, index) => index ? { ...row, latePublic: 7 } : row)],
        [pipeline({ ...privateFilter, field: 'bank.region', value: 'south' }, count), 1],
        [pipeline({ ...privateFilter, field: 'documents[0].kind', value: 'registration' }, count), 2],
        [pipeline({ op: 'groupBy', field: 'id', aggregations: [{ ...sum('amount'), as: 'total' }] }),
          [{ id: 1, total: 10 }, { id: 2, total: 20 }]],
        [pipeline({ op: 'groupBy', field: 'id', aggregations: [{ ...sum('amount'), as: 'total' }] },
          { op: 'sort', field: 'total', direction: 'desc' }, get('data[0].total')), 20],
        [pipeline(sum('amount')), 30],
        [get('data[1].latePublic'), 7]
      ];
      for (const [index, [plan, expected]] of authorized.entries()) {
        app.replies.push(plan);
        const result = await app.ask('Authorized calculation ' + index);
        assertNoPrivateContent(result);
        assert.deepEqual(JSON.parse(JSON.stringify(result.value)), expected);
        assert.deepEqual(JSON.parse(JSON.stringify(app.execute(plan))), expected);
        assert.equal(result.metrics.schemaStatus.mode, mode);
        assert.equal(result.metrics.schemaStatus.complete, mode !== 'sample');
      }
      for (const call of app.calls) {
        assertNoPrivateContent(call);
        assert.deepEqual(call.context.descriptions, { amount: fieldDescriptions.amount });
        assert.equal(Object.hasOwn(call.context.schema.items.properties, 'latePublic'), mode !== 'sample');
      }
      const telemetry = app.client.getTelemetry();
      assertNoPrivateContent(telemetry);
      assert.equal(telemetry.failures, cases.length * 2);
      assert.equal(telemetry.plannerCalls, cases.length + authorized.length);
    });
  }
}

for (const inferred of ['sample', 'exhaustive']) {
  test('Test 06 cache isolation across ' + inferred + ', declared schema and policy changes', async () => {
    const app = setup(inferred);
    const question = 'Show the second application';
    const privatePlan = get('data[1].privatePan');
    app.register(inferred, {});
    app.replies.push(privatePlan);
    assert.equal((await app.ask(question)).value, markers[0]);
    assert.equal((await app.ask(question)).cached, true);
    assert.equal(app.calls.length, 1);

    app.register('declared', policies.allowlist);
    app.replies.push(privatePlan);
    await assert.rejects(app.ask(question), error => safeError(error, 'INVALID_QUERY_PLAN'));
    assert.equal(app.calls.length, 2);
    assertNoPrivateContent(app.calls.at(-1));

    const publicPlan = get('data[1].amount');
    app.replies.push(publicPlan);
    const cold = await app.ask(question);
    assert.equal(cold.cached, false);
    assert.equal(cold.metrics.schemaStatus.mode, 'declared');
    const warm = await app.ask(question);
    assertNoPrivateContent(warm);
    assert.equal(warm.value, 20);
    assert.equal(warm.metrics.cacheType, 'exact');
    assert.equal(app.calls.length, 3);

    app.register(inferred, policies.denylist);
    app.replies.push(publicPlan);
    const returned = await app.ask(question);
    assertNoPrivateContent(returned);
    assert.equal(returned.value, 20);
    assert.equal(returned.cached, false);
    assert.equal(returned.metrics.schemaStatus.mode, inferred);
    assert.equal((await app.ask(question)).cached, true);
    assert.equal(app.calls.length, 4);
  });
}

for (const mode of modes) {
  test('Test 06 ' + mode + ' parameterized cache isolates permission changes', async () => {
    const app = setup(mode === 'exhaustive' ? mode : 'sample');
    const question = 'Count matching applications';
    const parameter = 'selectedValue';
    const filter = field => pipeline({ op: 'filter', field, operator: 'eq', parameter }, count);
    const ask = selectedValue => app.ask(question, { selectedValue });
    app.register(mode, {});
    app.replies.push(filter('privatePan'));
    const privileged = await ask(markers[0]);
    assert.equal(privileged.value, 1);
    assert.equal(privileged.cached, false);
    const privilegedCached = await ask('another-value');
    assert.equal(privilegedCached.value, 0);
    assert.equal(privilegedCached.metrics.cacheType, 'parameterized');
    assert.equal(app.calls.length, 1);
    assert.ok(!app.calls[0].prompt.includes(markers[0]));

    app.register(mode, policies.denylist);
    app.replies.push(filter('bank.region'));
    const restrictedCold = await ask('south');
    assertNoPrivateContent(restrictedCold);
    assert.equal(restrictedCold.value, 1);
    assert.equal(restrictedCold.cached, false);
    assert.equal(app.calls.length, 2);
    assertNoPrivateContent(app.calls[1]);
    if (mode === 'sample') {
      // The permission change is invisible in the sampled prompt.
      assert.equal(app.calls[0].prompt, app.calls[1].prompt);
    }
    const restrictedWarm = await ask('no-match');
    assertNoPrivateContent(restrictedWarm);
    assert.equal(restrictedWarm.value, 0);
    assert.equal(restrictedWarm.metrics.cacheType, 'parameterized');

    const nextMode = mode === 'declared' ? 'sample' : 'declared';
    app.register(nextMode, policies.denylist);
    app.replies.push(filter('bank.region'));
    const modeChanged = await ask('north');
    assertNoPrivateContent(modeChanged);
    assert.equal(modeChanged.value, 1);
    assert.equal(modeChanged.cached, false);
    assert.equal(modeChanged.metrics.schemaStatus.mode, nextMode);
    assert.equal(app.calls.length, 3);
    assertNoPrivateContent(app.calls[2]);
    assertNoPrivateContent(app.client.getTelemetry());
  });
}

for (const mode of modes) {
  test('Test 06 ' + mode + ' correction prompt omits the rejected field and filter literal', async () => {
    const app = setup(mode === 'exhaustive' ? mode : 'sample', 1);
    app.register(mode, policies.denylist);
    app.replies.push(pipeline(privateFilter, get('data[0].privatePan')), pipeline(count));
    const result = await app.ask();
    assert.equal(result.value, 2);
    assert.equal(app.calls.length, 2);
    assert.match(app.calls[1].prompt, /Previous plan was invalid/);
    assert.match(app.calls[1].prompt, /field_not_authorized/);
    assertNoPrivateContent(app.calls);
    assertNoPrivateContent(result);
    assertNoPrivateContent(app.client.getTelemetry());
  });
}

for (const [policyName, policy] of Object.entries(policies)) {
  test('Test 06 sampled / ' + policyName + ' does not echo or cache a restricted provider filter', async () => {
    const app = setup();
    app.register('sample', policy);
    app.replies.push(pipeline(privateFilter, count));
    await assert.rejects(app.ask(), error => safeError(error, 'INVALID_QUERY_PLAN'));
    assert.equal(app.client.cacheSize, 0);
    app.replies.push(pipeline(count));
    const second = await app.ask();
    assert.equal(second.cached, false);
    assert.equal(second.value, 2);
    assertNoPrivateContent(second);
    const warm = await app.ask();
    assert.equal(warm.cached, true);
    assert.equal(warm.value, 2);
    assert.equal(app.calls.length, 2);
    assertNoPrivateContent(warm);
  });
}

test('Test 06 browser applies its client policy to planner output, direct plans and worker dispatch', async () => {
  const plan = pipeline(privateFilter, count);
  const client = createBrowserQueryClient({
    ...policies.denylist, sampleSize: 1, maxCorrections: 0,
    llm: async () => JSON.stringify(plan)
  });
  client.registerDataset({ id: dataset, data: rows });
  await assert.rejects(client.ask({ dataset, question: 'Count matching applications' }),
    error => safeError(error, 'INVALID_QUERY_PLAN'));
  assert.equal(client.cacheSize, 0);
  assert.throws(() => client.execute({ dataset, plan }),
    error => safeError(error, 'INVALID_QUERY_PLAN', 'field_not_authorized'));
  await assert.rejects(executeInWorker(rows, plan, {
    ...policies.denylist,
    workerFactory: () => assert.fail('An unauthorized plan must not be sent to a worker')
  }), error => safeError(error, 'INVALID_QUERY_PLAN', 'field_not_authorized'));
});

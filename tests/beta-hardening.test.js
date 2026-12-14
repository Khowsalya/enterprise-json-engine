import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient, executePlan } from '../src/index.js';

const schema = { type: 'array', items: { type: 'object', properties: {
  amount: { type: 'number' }, group: { type: 'string' }, confidential: { type: 'number' }
} } };
const plan = (op, field) => ({ op, path: 'data', field });
const v2 = (...pipeline) => ({ version: 2, pipeline });

test('declared schema rejects absent and denied fields on empty data', () => {
  const client = createJsonQueryClient();
  client.registerDataset({ id: 'empty', schema, data: [], policy: { deniedPaths: ['data[*].confidential'] } });
  for (const field of ['missing', 'confidential', 'group']) {
    assert.throws(() => client.execute({ dataset: 'empty', plan: plan('sum', field) }), { code: 'INVALID_QUERY_PLAN' });
  }
  assert.equal(client.execute({ dataset: 'empty', plan: plan('sum', 'amount') }), 0);
  assert.throws(() => client.updateDataset('empty', [{ amount: 'invalid' }]), { code: 'INVALID_SCHEMA' });
});

test('validates transformations against derived output shape', () => {
  const client = createJsonQueryClient();
  client.registerDataset({ id: 'rows', schema, data: [{ group: 'a', amount: 4 }] });
  const group = { op: 'groupBy', field: 'group', aggregations: [{ op: 'sum', field: 'amount', as: 'total' }] };
  assert.deepEqual(client.execute({ dataset: 'rows', plan: v2(group, { op: 'sort', field: 'total', direction: 'asc' }) }),
    [{ group: 'a', total: 4 }]);
  assert.throws(() => client.execute({ dataset: 'rows', plan: v2(group, { op: 'sort', field: 'amount', direction: 'asc' }) }),
    { code: 'INVALID_QUERY_PLAN' });
});

test('rejects schema getters and leaves protected snapshot immutable', async () => {
  const client = createJsonQueryClient();
  assert.throws(() => client.registerDataset({ id: 'bad', data: [], schema: {
    get type() { assert.fail('schema getter ran'); }
  } }), { code: 'INVALID_SCHEMA' });
  client.registerDataset({ id: 'data', data: [{ amount: 4 }] });
  const get = { op: 'get', path: 'data' };
  const result = client.execute({ dataset: 'data', plan: get });
  result[0].amount = 9;
  assert.equal(client.execute({ dataset: 'data', plan: get })[0].amount, 4);
});

test('prunes only a recognized aggregate and restores authorized context for correction', async () => {
  const contexts = [];
  const client = createJsonQueryClient({
    deniedPaths: ['data[*].confidential'],
    llm: async (_prompt, _report, context) => {
      contexts.push(Object.keys(context.schema.items.properties));
      return JSON.stringify(contexts.length === 1 ? plan('sum', 'confidential') : plan('sum', 'amount'));
    }
  });
  assert.equal((await client.ask([{ amount: 4, group: 'a', confidential: 9 }], 'Sum of amount')).value, 4);
  assert.deepEqual(contexts, [['amount'], ['amount', 'group']]);
});

test('shared deadline bounds custom planning and records failure without request contents', async () => {
  const keepAlive = setTimeout(() => {}, 200);
  try {
    const client = createJsonQueryClient({ maxTotalTimeMs: 15, telemetry: true, llm: () => new Promise(() => {}) });
    await assert.rejects(client.ask([1], 'Synthetic confidential question'), { code: 'QUERY_TIMEOUT' });
    assert.equal(client.getTelemetry().budgetViolations, 1);
    assert.equal(client.getTelemetry().failures, 1);
    assert.ok(!JSON.stringify(client.getTelemetry()).includes('confidential'));
    client.resetTelemetry();
    assert.equal(client.getTelemetry().latencySamples, 0);
  } finally { clearTimeout(keepAlive); }
});

test('ranks fixed scale strings by numeric value', () => {
  const result = executePlan([{ amount: '2.00' }, { amount: '10.00' }],
    v2({ op: 'topK', field: 'amount', value: 1 }), { decimalScale: 2 });
  assert.deepEqual(result.map(row => row.amount), ['10.00']);
});
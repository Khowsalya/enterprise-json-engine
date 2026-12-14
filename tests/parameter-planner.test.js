import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient } from '../src/server/index.js';

const data = [{ stock: 3 }, { stock: 8 }, { stock: 12 }];
const question = 'How many products have @stock below the supplied reorderPoint?';
const plan = parameter => JSON.stringify({ version: 2, pipeline: [
  { op: 'filter', field: 'stock', operator: 'lt', parameter }, { op: 'count' }
] });

test('natural-language planning receives a binding contract and reuses it across values', async () => {
  let calls = 0;
  const client = createJsonQueryClient({ llm: async (prompt, _, context) => {
    calls++;
    const [instructions, json] = prompt.split('\n');
    assert.match(instructions, /replacing value with parameter/);
    assert.match(instructions, /"operator":"dateRange","parameter":/);
    assert.match(instructions, /between takes \[number,number\]/);
    const expected = { privateLabel: 'string', reorderPoint: 'number', window: '[string,string]' };
    assert.deepEqual(JSON.parse(json).parameterTypes, expected);
    assert.deepEqual(context.parameterTypes, expected);
    assert.equal(Object.hasOwn(context, 'parameters'), false);
    assert.doesNotMatch(prompt, /label-only-at-runtime|2031-05-01/);
    assert.equal(context.question, question);
    return plan(Object.keys(context.parameterTypes).find(name => question.includes(name)));
  } });
  for (const [reorderPoint, expected] of [[4, 1], [10, 2], [20, 3]]) {
    const result = await client.ask(data, question, { parameters: {
      reorderPoint, window: ['2031-05-01', '2031-06-01'], privateLabel: 'label-only-at-runtime'
    } });
    assert.equal(result.value, expected);
    assert.equal(result.metrics.cacheType, reorderPoint === 4 ? null : 'parameterized');
  }
  assert.equal(calls, 1);
});

test('correction retains metadata and rejects unknown and incompatible nested bindings', async () => {
  let calls = 0;
  const client = createJsonQueryClient({
    maxCorrections: 2, aiBudget: { maxAICalls: 3, maxTotalOutputTokens: 3000 },
    llm: async (prompt, _, context) => {
      assert.deepEqual(context.parameterTypes, { label: 'string', reorderPoint: 'number' });
      assert.match(prompt, /replacing value with parameter/);
      const parameter = ['missing', 'label', 'reorderPoint'][calls++];
      return JSON.stringify({ version: 2, pipeline: [
        { op: 'filter', operator: 'AND', conditions: [{ field: 'stock', operator: 'lt', parameter }] },
        { op: 'count' }
      ] });
    }
  });
  const result = await client.ask(data, question, { parameters: { reorderPoint: 10, label: 'private' } });
  assert.equal(result.value, 2);
  assert.equal(result.metrics.plannerCalls, 3);
});

test('failed Gemini planning reports safe stages and usage without retaining the response', async () => {
  let attempts = 0;
  const client = createJsonQueryClient({
    provider: 'gemini', model: 'synthetic', apiKey: 'synthetic-key', telemetry: true,
    fetchImpl: async () => Response.json({
      candidates: [{ content: { parts: [{ text: attempts++ === 0 ? 'sensitive-response' : plan('unknown') }] } }],
      usageMetadata: { promptTokenCount: 25, candidatesTokenCount: 5 }
    })
  });
  await assert.rejects(client.ask(data, question, { parameters: { reorderPoint: 10 } }), error => {
    assert.equal(error.code, 'INVALID_QUERY_PLAN');
    assert.deepEqual(error.planning.rejections, ['json', 'validation']);
    assert.equal(error.planning.plannerCalls, 2);
    assert.ok(error.planning.estimatedInputTokens > 0);
    assert.equal(error.planning.httpAttempts, 2);
    assert.equal(error.planning.inputTokens, 50);
    assert.equal(error.planning.outputTokens, 10);
    assert.doesNotMatch(JSON.stringify(error), /synthetic-key|sensitive-response|unknown|reorderPoint/);
    return true;
  });
  assert.equal(client.getTelemetry().plannerCalls, 2);
  assert.equal(client.getTelemetry().providerAttempts, 2);
  assert.equal(client.cacheSize, 0);
});

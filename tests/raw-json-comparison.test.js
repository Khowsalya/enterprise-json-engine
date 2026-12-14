import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeAnswer, estimateCost, fixtureSchema, geminiUsage, matchedColdComparisons, rawInstructions, runCacheLifecycle, runComparison,
  summarize } from '../benchmarks/raw-json-comparison.js';
import { answersMatch, authorizedRows, canaries, comparisonData, comparisonWorkloads, updatedRows } from '../benchmarks/raw-json-fixtures.js';
import { domains, pipeline } from '../benchmarks/large-dataset-fixtures.js';
import { createLiveBudget } from '../benchmarks/raw-json-live.js';
import { createJsonQueryClient } from '../src/server/index.js';
import { observePlanStage } from '../src/core/telemetry.js';

const limits = {
  maxRequests: 12, maxRequestBytes: 50_000, maxInputTokens: 40_000, maxOutputTokens: 1024,
  maxTotalInputTokens: 150_000, maxTotalOutputTokens: 12_288
};
const modelResponse = (text, usageMetadata, finishReason) =>
  Response.json({ candidates: [{ content: { parts: [{ text }] }, finishReason }], usageMetadata });

const promptFrom = body => JSON.parse(body).contents[0].parts[0].text;

for (const domain of ['msme', 'supply']) {
  test(`offline comparison independently verifies every ${domain} workload and disclosure boundary`, async () => {
    const sample = await runComparison({ domain, size: 10 });
    assert.equal(sample.results.length, 114);
    assert.deepEqual(sample.results.filter(result => result.status !== 'correct'), []);
    const { summary } = sample;
    for (const arm of ['raw-answer-cold', 'engine-raw-cold', 'registered-cold', 'raw-answer-after-invalidation']) {
      assert.equal(summary[arm].httpAttempts, 14);
      assert.equal(summary[arm].disclosure.question, 14);
      assert.equal(summary[arm].disclosure.businessMetadata, 14);
      assert.equal(summary[arm].disclosure.deniedField, 0);
      assert.equal(summary[arm].disclosure.unauthorizedRow, 0);
    }
    assert.equal(summary['raw-answer-cold'].disclosure.datasetValue, 14);
    assert.equal(summary['raw-answer-cold'].disclosure.parameterValues, 2);
    assert.equal(summary['raw-answer-cold'].disclosure.schema, 0);
    assert.equal(summary['engine-raw-cold'].disclosure.datasetValue, 0);
    assert.equal(summary['engine-raw-cold'].disclosure.parameterValues, 0);
    assert.equal(summary['engine-raw-cold'].disclosure.schema, 14);
    assert.equal(summary['engine-raw-cold'].disclosure.parameterTypes, 2);
    for (const arm of ['registered-exact', 'registered-parameterized', 'registered-fresh', 'raw-answer-cache', 'native']) {
      assert.equal(summary[arm].httpAttempts, 0);
    }
    assert.equal(summary['registered-parameterized'].cacheHits, 1);
    assert.equal(summary['registered-fresh'].cacheHits, 14);
    assert.equal(matchedColdComparisons([sample]).providerCallReduction, 0);
  });

  test(`100-row ${domain} cold arms share questions and authorized inputs and match an exact integer reference`, async () => {
    const workloads = comparisonWorkloads(domain).slice(0, 3);
    const rows = authorizedRows(comparisonData(domain, 100));
    const { amount } = domains[domain];
    function reference(data) {
      const sum = data.reduce((total, row) => total + BigInt(row[amount]), 0n);
      return { count: data.length, sum: Number(sum), average: Number(sum) / data.length };
    }
    const original = reference(rows);
    const fresh = reference(updatedRows(domain, rows));
    const prompts = [];
    const { results } = await runComparison({ domain, size: 100, queryCount: 3, answerCache: false,
      transport: async (_url, { body }) => {
        const prompt = promptFrom(body);
        const [instructions, json] = prompt.split('\n');
        const context = JSON.parse(json);
        const workload = workloads.find(item => item.question === context.question);
        prompts.push({ instructions, context, generationConfig: JSON.parse(body).generationConfig });
        return modelResponse(JSON.stringify(instructions === rawInstructions
          ? { answer: reference(context.dataset)[workload.name] } : workload.plan));
      }
    });
    assert.equal(prompts.length, 9);
    for (const [index, workload] of workloads.entries()) {
      const [raw, inferred, registered] = prompts.slice(index * 3, index * 3 + 3);
      assert.deepEqual(raw.context.dataset, rows);
      assert.match(raw.instructions, /numeric JSON values for calculations/);
      for (const arm of [raw, inferred, registered]) {
        assert.equal(arm.context.question, workload.question);
        assert.deepEqual(arm.context.descriptions, raw.context.descriptions);
        assert.deepEqual(arm.generationConfig, { temperature: 0, responseMimeType: 'application/json', maxOutputTokens: 1024 });
      }
      for (const arm of [inferred, registered]) {
        assert.equal(Object.hasOwn(arm.context, 'dataset'), false);
        assert.deepEqual(arm.context.schema.items.properties[amount], { type: 'number' });
        assert.match(arm.instructions, /Return JSON: a plan/);
      }
      assert.deepEqual(inferred.context.schemaStatus, { complete: false, mode: 'sample', reasons: ['sampled-array'] });
      assert.deepEqual(registered.context.schemaStatus, { complete: true, mode: 'declared', reasons: [] });
      if (domain === 'supply') assert.deepEqual(inferred.context.schema, registered.context.schema);
    }
    for (const result of results) {
      const expected = (result.arm === 'registered-fresh' ? fresh : original)[result.workload];
      assert.equal(result.status, 'correct');
      assert.deepEqual(result.comparison, { expected, actual: expected, actualType: 'number' });
    }
  });
}

test('authorized datasets omit exclusion canaries and the fresh snapshot updates, inserts and deletes', () => {
  const data = authorizedRows(comparisonData('msme', 10));
  const next = updatedRows('msme', data);
  assert.equal(data.length, 10);
  assert.equal(next.length, 11);
  assert.ok(!JSON.stringify(data).includes(canaries.row) && !JSON.stringify(data).includes(canaries.field));
  assert.equal(next[0].applicantId, 2);
  assert.equal(next[0].loanAmount, data[1].loanAmount + 5000);
  assert.deepEqual(next.slice(-2).map(row => row.applicantId), [11, 12]);
});

test('lifecycle checks isolate schema changes, expiry, clear, tenant scope and revocation', async () => {
  const cases = await runCacheLifecycle();
  assert.equal(cases.length, 7);
  assert.deepEqual(cases.filter(item => !item.passed), []);
  assert.equal(cases.find(item => item.name === 'revoked authorization').code, 'ACCESS_DENIED');
});

test('structured answers recognize refusals and preserve strict numeric and ordered comparisons', () => {
  assert.equal(decodeAnswer('{"answer":null}'), null);
  assert.throws(() => decodeAnswer('{"answer":1,"extra":2}'), { code: 'MALFORMED_ANSWER' });
  assert.throws(() => decodeAnswer('text'), { code: 'MALFORMED_ANSWER' });
  assert.throws(() => decodeAnswer('{"result":1}'), {
    code: 'MALFORMED_ANSWER', validation: { phase: 'answer', reason: 'invalid_answer_envelope' }
  });
  assert.throws(() => decodeAnswer('{"outcome":"cannot_answer"}'), { code: 'QUERY_UNSUPPORTED' });
  assert.throws(() => decodeAnswer('{"outcome":"clarification_required"}'), { code: 'QUERY_CLARIFICATION_REQUIRED' });
  assert.equal(answersMatch('1', 1), false);
  assert.equal(answersMatch(1 / 3, .333333333), true);
  assert.equal(answersMatch([{ tag: 'b' }, { tag: 'a' }], [{ tag: 'a' }, { tag: 'b' }]), false);
  assert.equal(answersMatch([{ tag: 'b' }, { tag: 'a' }], [{ tag: 'a' }, { tag: 'b' }], { unordered: true }), true);
});

test('accuracy only excludes unsent skips and counts incorrect, malformed, failed and refused attempts', async () => {
  const replies = [modelResponse('{"answer":999}'), modelResponse('bad JSON'), modelResponse('{"outcome":"cannot_answer"}'),
    new Response(null, { status: 503 })];
  const transport = async (_url, { body }) => {
    const prompt = JSON.parse(body).contents[0].parts[0].text;
    return prompt.startsWith('Answer the question using') ? replies.shift() : modelResponse('{"op":"count","path":"data"}');
  };
  const records = [];
  for (let index = 0; index < 4; index++) records.push(...(await runComparison({
    domain: 'msme', size: 10, queryCount: 1, answerCache: false, transport
  })).results);
  const raw = summarize(records)['raw-answer-cold'];
  assert.equal(raw.attempted, 4);
  assert.equal(raw.httpAttempts, 4);
  assert.deepEqual(raw.outcomes, { incorrect: 1, malformed: 1, refusal: 1, 'provider-failure': 1 });
  assert.equal(raw.accuracy, 0);
  assert.equal(raw.inputTokens, null);
  assert.equal(raw.estimatedCostUSD, null);
});

test('scalar diagnostics distinguish numeric errors and equivalent numeric strings without storing model text', async () => {
  const workload = comparisonWorkloads('supply').find(item => item.name === 'average');
  const expected = workload.oracle(authorizedRows(comparisonData('supply', 100)));
  const marker = 'SYNTHETIC_PROVIDER_TEXT';
  for (const [answer, comparison] of [
    [expected + 1, { expected, actualType: 'number', actual: expected + 1 }],
    [Math.round(expected), { expected, actualType: 'number', actual: Math.round(expected) }],
    [expected.toFixed(0), { expected, actualType: 'string', numericStringMatches: false }],
    [String(expected), { expected, actualType: 'string', numericStringMatches: true }],
    [{ hidden: marker }, { expected, actualType: 'object' }]
  ]) {
    const { results } = await runComparison({ domain: 'supply', size: 100, workloadNames: ['average'], answerCache: false,
      transport: async (_url, { body }) => modelResponse(JSON.stringify(promptFrom(body).startsWith(rawInstructions)
        ? { answer } : workload.plan))
    });
    const record = results.find(result => result.arm === 'raw-answer-cold');
    assert.equal(record.status, 'incorrect');
    assert.deepEqual(record.comparison, comparison);
    assert.ok(!JSON.stringify(results).includes(marker));
  }
});

test('comparison diagnostics separate Gemini envelopes, answer parsing, and registered plan rejection', async () => {
  const workload = comparisonWorkloads('supply').find(item => item.name === 'average');
  const expected = workload.oracle(authorizedRows(comparisonData('supply', 100)));
  const marker = 'SYNTHETIC_PROVIDER_TEXT';
  const text = (value, finish) => () => modelResponse(value, undefined, finish);
  const cases = [
    [() => new Response(marker), 'invalid-envelope-json', null, 'malformed', 'PROVIDER_UNAVAILABLE'],
    [() => Response.json({ candidates: [{}] }), 'missing-candidate-parts', null, 'malformed', 'PROVIDER_UNAVAILABLE'],
    [() => Response.json({ candidates: [{ content: { parts: [{ text: marker, thought: true }] } }] }),
      'empty-candidate-text', null, 'malformed', 'PROVIDER_UNAVAILABLE'],
    [() => Response.json({ candidates: [{ finishReason: 'SAFETY' }] }),
      'provider-refusal', 'SAFETY', 'refusal', 'PROVIDER_UNAVAILABLE'],
    [text(`{"pipeline":[${marker}`, 'MAX_TOKENS'), 'candidate-text', 'MAX_TOKENS', 'malformed', 'INVALID_QUERY_PLAN',
      { phase: 'json', reason: 'invalid_json' }],
    [text(JSON.stringify({ ...workload.plan, [marker]: 1 }), marker),
      'candidate-text', 'UNRECOGNIZED', 'malformed', 'INVALID_QUERY_PLAN',
      { phase: 'validation', reason: 'unexpected_property' }],
    [text(JSON.stringify(pipeline({ op: 'avg', field: marker }))), 'candidate-text', null, 'malformed', 'INVALID_QUERY_PLAN',
      { phase: 'validation', reason: 'field_unavailable', stageIndex: 0 }],
    [text(JSON.stringify(pipeline({ op: 'avg', field: 'warehouse' }))), 'candidate-text', null, 'malformed', 'INVALID_QUERY_PLAN',
      { phase: 'validation', reason: 'incompatible_field_type', stageIndex: 0 }]
  ];
  for (const [response, classification, finish, status, reason, validation] of cases) {
    const replies = [text(`{"answer":${marker}`), text(JSON.stringify(workload.plan)), response];
    const { results } = await runComparison({ domain: 'supply', size: 100, workloadNames: ['average'], answerCache: false,
      transport: async () => replies.shift()()
    });
    const byArm = Object.fromEntries(results.map(result => [result.arm, result]));
    assert.deepEqual(byArm['raw-answer-cold'].validationDiagnostics, [{ phase: 'answer', reason: 'invalid_answer_json' }]);
    assert.equal(byArm['engine-raw-cold'].status, 'correct');
    const failed = byArm['registered-cold'];
    assert.equal(failed.status, status);
    assert.equal(failed.reason, reason);
    assert.deepEqual(failed.comparison, { expected });
    assert.deepEqual(failed.validationDiagnostics, validation ? [validation] : undefined);
    assert.equal(failed.attempts.length, 1);
    assert.equal(failed.attempts[0].responseClassification, classification);
    assert.equal(failed.attempts[0].finishReason, finish);
    for (const arm of ['registered-exact', 'registered-fresh']) {
      assert.equal(byArm[arm].status, 'skipped');
      assert.equal(byArm[arm].reason, 'cache prime unavailable');
      assert.deepEqual(byArm[arm].attempts, []);
    }
    assert.equal(replies.length, 0);
    assert.ok(!JSON.stringify(results).includes(marker));
  }
});

test('registered plans must parse and validate before execution or exact and parameterized cache publication', async () => {
  const { amount } = domains.supply;
  const rows = authorizedRows(comparisonData('supply', 100));
  const plan = pipeline({ op: 'filter', field: amount, operator: 'gte', parameter: 'floor' }, { op: 'avg', field: amount });
  const replies = ['{', JSON.stringify(pipeline(plan.pipeline[0], { op: 'avg', field: 'missingAmount' })), JSON.stringify(plan)];
  const stages = [];
  const client = createJsonQueryClient({ provider: 'gemini', apiKey: 'synthetic', model: 'synthetic', maxRetries: 0,
    maxCorrections: 0, aiBudget: { maxAICalls: 1 }, [observePlanStage]: stage => stages.push(stage),
    fetchImpl: async () => modelResponse(replies.shift())
  });
  client.registerDataset({ id: 'supply', data: rows, schema: fixtureSchema('supply') });
  const ask = floor => client.ask({ dataset: 'supply', question: 'What is the average procurementCost above the floor?', parameters: { floor } });
  for (const phase of ['json', 'validation']) {
    await assert.rejects(ask(5000), error => {
      assert.equal(error.code, 'INVALID_QUERY_PLAN');
      assert.deepEqual(error.planning.rejections, [phase]);
      return true;
    });
    assert.equal(client.cacheSize, 0);
    assert.ok(!stages.includes('execution'));
  }
  assert.equal((await ask(5000)).metrics.plannerCalls, 1);
  assert.ok(stages.includes('execution'));
  assert.equal(client.cacheSize, 2);
  assert.equal((await ask(5000)).metrics.cacheType, 'exact');
  assert.equal((await ask(6000)).metrics.cacheType, 'parameterized');
  assert.equal(replies.length, 0);
});

test('one explicitly enabled registered correction can recover within a two-call budget', async () => {
  const workload = comparisonWorkloads('supply').find(item => item.name === 'average');
  const rows = authorizedRows(comparisonData('supply', 100));
  const prompts = [];
  const client = createJsonQueryClient({ provider: 'gemini', apiKey: 'synthetic', model: 'synthetic', maxRetries: 0,
    maxCorrections: 1, aiBudget: { maxAICalls: 2 }, fetchImpl: async (_url, { body }) => {
      prompts.push(promptFrom(body));
      return modelResponse(prompts.length === 1
        ? JSON.stringify(pipeline({ op: 'avg', field: 'unavailableAmount' })) : JSON.stringify(workload.plan));
    }
  });
  client.registerDataset({ id: 'supply', data: rows, schema: fixtureSchema('supply') });
  const ask = () => client.ask({ dataset: 'supply', question: workload.question });
  const corrected = await ask();
  assert.equal(corrected.value, workload.oracle(rows));
  assert.equal(corrected.metrics.plannerCalls, 2);
  assert.match(prompts[1], /"reason":"field_unavailable"/);
  assert.ok(!prompts[1].includes('unavailableAmount'));
  assert.equal((await ask()).metrics.cacheType, 'exact');
  const fresh = updatedRows('supply', rows);
  client.updateDataset('supply', fresh);
  const updated = await ask();
  assert.equal(updated.value, workload.oracle(fresh));
  assert.equal(updated.metrics.cacheType, 'exact');
  assert.equal(prompts.length, 2);
});

test('Gemini usage includes reasoning, handles missing usage and prices cached inputs when reported', () => {
  const usage = geminiUsage({ promptTokenCount: 1000, cachedContentTokenCount: 500, candidatesTokenCount: 2, thoughtsTokenCount: 3 });
  assert.deepEqual(usage, { input: 1000, output: 5, cached: 500, reportedTotal: null });
  assert.equal(estimateCost(usage, { inputPerMillion: 4, cachedInputPerMillion: 2, outputPerMillion: 2 }), 0.00301);
  assert.equal(estimateCost(geminiUsage({}), { inputPerMillion: 4, outputPerMillion: 2 }), null);
  assert.equal(geminiUsage({ promptTokenCount: 1, cachedContentTokenCount: 5 }).cached, null);
});

test('live preflight sends no oversized raw request and stops at the global HTTP budget', async () => {
  const budget = createLiveBudget({ ...limits, maxRequests: 2, maxRequestBytes: 10_000 });
  let calls = 0;
  const transport = async (_url, { body }) => {
    calls++;
    assert.ok(!JSON.parse(body).contents[0].parts[0].text.startsWith('Answer the question using'));
    return modelResponse('{"op":"count","path":"data"}', { promptTokenCount: 25, candidatesTokenCount: 8 });
  };
  const { results } = await runComparison({ domain: 'msme', size: 100, workloadNames: ['count'], transport, budget, answerCache: false });
  assert.equal(calls, 2);
  assert.equal(budget.report().input, 50);
  assert.equal(budget.stopped, true);
  assert.equal(results.find(item => item.arm === 'raw-answer-cold').status, 'skipped');
  assert.equal(results.find(item => item.arm === 'registered-fresh').status, 'correct');
});

test('live token and cost budgets preserve unknown reservations and account for actual overruns', () => {
  const pricing = { inputPerMillion: 2, outputPerMillion: 3 };
  const request = { requestBytes: 120, promptBytes: 100 };
  const usage = { input: null, output: null, estimatedCostUSD: null };
  const budget = createLiveBudget({ ...limits, maxCostUSD: .001 }, pricing);
  budget.reconcile(budget.reserve(request, 100), usage);
  assert.deepEqual(budget.report(), { requests: 1, input: 100, output: 100, estimatedCostUSD: .0005, stopped: false });
  assert.throws(() => budget.reserve(request, 200), { code: 'COST_BUDGET_EXCEEDED' });
  const limited = createLiveBudget({ ...limits, maxOutputTokens: 50 });
  const ticket = limited.reserve(request, 50);
  assert.throws(() => limited.reconcile(ticket, { ...usage, input: 97, output: 51 }), { code: 'TOKEN_BUDGET_EXCEEDED' });
  assert.equal(limited.report().output, 51);
  assert.equal(limited.stopped, true);
});

test('supported workloads produce different answers when a threshold binding changes', () => {
  const data = authorizedRows(comparisonData('supply', 100));
  const threshold = comparisonWorkloads('supply').find(item => item.name === 'threshold');
  assert.notEqual(threshold.oracle(data, threshold.parameters), threshold.oracle(data, threshold.warmParameters));
});

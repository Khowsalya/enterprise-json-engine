import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createJsonQueryClient, executePlan } from '../src/server/index.js';
import { observePlanStage } from '../src/core/telemetry.js';
import { score } from '../benchmarks/competitor-comparison.js';
import { casesFor, dataset } from '../benchmarks/competitor-workloads.js';
import { benchmarkLimits, pipeline } from '../benchmarks/large-dataset-fixtures.js';
import { createGeminiBroker, pilotBudget, pilotModel } from '../benchmarks/live-gemini-budget.js';
import { freezePilot, runPilot, selectPilotTargets } from '../benchmarks/live-gemini-comparison.js';
import { createPilotDiagnostics } from '../benchmarks/pilot-diagnostics.js';

const key = 'offline-test-secret';
const fixture = (domain = 'msme', size = 10) => ({
  data: dataset(domain, size), workload: casesFor(domain).find(item => item.name === 'nested-leaf')
});
const get = path => ({ op: 'get', path });
const body = (text, usageMetadata = { promptTokenCount: 500, candidatesTokenCount: 12, totalTokenCount: 512 }) =>
  Response.json({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata, modelVersion: pilotModel });

async function ask(data, workload, plan, registered = false, options = {}) {
  const client = createJsonQueryClient({ ...benchmarkLimits(data.size), cache: false, maxCorrections: 0,
    fieldDescriptions: data.descriptions, ...options,
    llm: (prompt, _report, context) => {
      const wire = JSON.parse(prompt.split('\n', 2)[1]);
      assert.deepEqual(wire.schema, context.schema);
      return typeof plan === 'function' ? plan(wire) : JSON.stringify(plan);
    } });
  if (!registered) return client.ask(data.rows, workload.question, { parameters: workload.parameters });
  client.registerDataset({ id: 'synthetic', data: data.rows, schema: data.schema, complete: true });
  return client.ask({ dataset: 'synthetic', question: workload.question, parameters: workload.parameters });
}

test('Test 11C.1 both engine entry points execute first-record V1 and V2 plans against all pilot fixtures', async () => {
  for (const size of [10, 100]) for (const domain of ['msme', 'supply']) {
    const { data, workload } = fixture(domain, size);
    const expected = workload.oracle(data.rows);
    for (const registered of [false, true]) {
      const candidates = [workload.plan, pipeline(workload.plan),
        pipeline(get('data'), get('data[0]'), get('data.detail'), get('data.tags'), get('data[0]'))];
      for (const plan of candidates) {
        const result = await ask(data, workload, context => {
          assert.equal(context.question, workload.question);
          assert.deepEqual(context.descriptions, data.descriptions);
          assert.equal(context.schemaStatus.mode, registered ? 'declared' : 'sample');
          assert.equal(context.schemaStatus.complete, registered || size === 10);
          assert.deepEqual(context.schema.items.properties.detail.properties.tags,
            { type: 'array', items: { type: 'string' } });
          assert.deepEqual(Object.keys(context.schema.items.properties).sort(), Object.keys(data.schema.items.properties).sort());
          return JSON.stringify(plan);
        }, registered);
        assert.equal(result.value, expected);
        assert.equal(result.cached, false);
      }
      const [first] = data.rows;
      const field = data.fields.id;
      const bound = {
        question: `In the first record in input order where ${field} equals the supplied recordId, what is the first tag in detail.tags?`,
        parameters: { recordId: first[field] }
      };
      const matched = await ask(data, bound, pipeline({ op: 'filter', field, operator: 'eq', parameter: 'recordId' },
        get('data[0].detail.tags[0]')), registered);
      assert.equal(matched.value, expected);
      const projection = await ask(data, { question: 'Inspect the synthetic records' },
        { op: 'filter', path: 'data', filters: [{ field, op: 'eq', value: first[field] }], field: 'detail.tags[0]' }, registered);
      assert.deepEqual(projection.value, [expected]);
      assert.equal(score({ status: 'answered', actual: projection.value }, expected, workload).status, 'incorrect');
    }
  }
});

test('Test 11C.1 invalid nested candidates, authorization, intent, pruning and structured refusal stay distinct', async () => {
  const { data, workload } = fixture();
  for (const registered of [false, true]) {
    const rejected = [
      [get('detail.tags[0]'), 'validation', 'invalid_plan_or_schema'],
      [get('data.detail.tags[0]'), 'validation', 'field_unavailable'],
      [get('data[0].detail.tagz[0]'), registered ? 'validation' : 'execution',
        registered ? 'field_unavailable' : 'invalid_execution'],
      [pipeline({ op: 'select', fields: ['detail.tags'] }), 'validation', 'invalid_shape']
    ];
    for (const [plan, phase, reason] of rejected) {
      await assert.rejects(ask(data, { question: 'Inspect eligible synthetic records' }, plan, registered), error =>
        error.code === 'INVALID_QUERY_PLAN' && error.planning.validationDiagnostics.some(item =>
          item.phase === phase && item.reason === reason), JSON.stringify(plan));
    }
    const nestedPolicy = { deniedPaths: ['data[*].detail.tags[*]'] };
    await assert.rejects(ask(data, workload, workload.plan, registered, nestedPolicy), error =>
      error.code === 'INVALID_QUERY_PLAN' && error.planning.validationDiagnostics[0]?.reason === 'field_not_authorized');
    for (const [outcome, code] of [['cannot_answer', 'QUERY_UNSUPPORTED'], ['clarification_required', 'QUERY_CLARIFICATION_REQUIRED']]) {
      await assert.rejects(ask(data, workload, { outcome }, registered), { code });
    }
    await assert.rejects(ask(data, workload, { ...workload.plan, outcome: 'cannot_answer' }, registered), { code: 'INVALID_QUERY_PLAN' });
    await assert.rejects(ask(data, { question: "What is the first record's detail.tags?" },
      get('data[0].detail.score'), registered), { code: 'QUERY_INTENT_MISMATCH' });
    const field = data.fields.id;
    const question = `Select @detail.score where @${field} is 1.`;
    const result = await ask(data, { question }, context => {
      assert.deepEqual(Object.keys(context.schema.items.properties).sort(), [field, 'detail'].sort());
      assert.deepEqual(Object.keys(context.schema.items.properties.detail.properties), ['score']);
      return JSON.stringify(pipeline({ op: 'filter', field, operator: 'eq', value: 1 }, get('data[0].detail.score')));
    }, registered);
    assert.equal(result.value, data.rows[0].detail.score);
  }
});

test('Test 11C.1 the wrong row remains a valid standalone DSL request with a different oracle result', () => {
  const { data, workload } = fixture();
  const actual = executePlan(data.rows, get('data[8].detail.tags[0]'));
  assert.equal(actual, data.rows[8].detail.tags[0]);
  assert.equal(score({ status: 'answered', actual }, workload.oracle(data.rows), workload).status, 'incorrect');
});

test('Test 11C.2 the exact pilot question rejects the wrong row, field and shape before execution', async () => {
  for (const domain of ['msme', 'supply']) for (const size of [10, 100]) {
    const { data, workload } = fixture(domain, size);
    for (const registered of [false, true]) {
      const stages = [];
      for (const path of ['data[8].detail.tags[0]', 'data[0].detail.auditTag', 'data[0].detail.tags']) {
        await assert.rejects(ask(data, workload, get(path), registered, { [observePlanStage]: stage => stages.push(stage) }),
          { code: 'QUERY_INTENT_MISMATCH' });
      }
      assert.equal(stages.includes('execution'), false);
    }
  }
});

test('Test 11C.1 answer normalization stays strict and diagnostic redaction leaves only fixture vocabulary', () => {
  const { data, workload } = fixture();
  const expected = workload.oracle(data.rows);
  for (const actual of [[expected], expected.toUpperCase()]) {
    assert.equal(score({ status: 'answered', actual }, expected, workload).status, 'incorrect');
    assert.equal(score({ status: 'answered', answer: JSON.stringify({ answer: actual }) }, expected, workload).status, 'incorrect');
  }
  assert.equal(score({ status: 'answered', answer: '{"answer":"10"}' }, 10, {}).status, 'incorrect');
  assert.equal(score({ status: 'answered', answer: '{"answer":10.000000001}' }, 10, {}).status, 'incorrect');
  assert.equal(score({ status: 'answered', answer: '{"answer":1.200000001}' }, 1.2, {}).status, 'correct');
  assert.equal(score({ status: 'answered', answer: '```json\n{"answer":10}\n```' }, 10, {}).status, 'malformed');
  assert.deepEqual(score({ status: 'answered', answer: '{"answer":10,"outcome":"cannot_answer"}' }, 10, {}).validationDiagnostics,
    [{ phase: 'answer', reason: 'invalid_answer_envelope' }]);
  const diagnostic = createPilotDiagnostics(data, expected, key);
  assert.deepEqual(diagnostic.candidate(JSON.stringify(workload.plan), 'plan').path,
    { kind: 'recognized', path: 'data[0].detail.tags[0]' });
  const unsafe = diagnostic.candidate(JSON.stringify(pipeline({ op: 'filter', field: 'credentialValue', operator: 'eq', value: key })), 'plan');
  assert.deepEqual(unsafe.stages[0].field, { kind: 'unknown-field', path: '?' });
  assert.doesNotMatch(JSON.stringify(unsafe), /offline-test-secret|credentialValue/);
  assert.deepEqual(diagnostic.result([expected]), { actualType: 'array', length: 1, singleton: { actualType: 'string', actual: expected } });
});

test('Test 11C.1 tracks pending, settled, refunded and unknown token amounts and preserves invalid metadata', async () => {
  const request = { url: `https://generativelanguage.googleapis.com/v1beta/models/${pilotModel}:generateContent`,
    method: 'POST', stage: 'agent-turn', turn: 1, body: '{"contents":[{"parts":[{"text":"synthetic"}]}]}' };
  const { promise, resolve } = Promise.withResolvers();
  const budget = { ...pilotBudget, maxOutputTokens: 1024 };
  let calls = 0;
  const broker = createGeminiBroker({ model: pilotModel, budget, apiKey: key, fetchImpl: async () =>
    ++calls === 1 ? promise : body('{}', { promptTokenCount: 'bad', thoughtsTokenCount: 7, totalTokenCount: 500 }) });
  const record = { attempts: [], rejections: [] };
  const first = broker.dispatch(request, null, record);
  assert.equal(broker.accounting.inFlightRequests, 1);
  assert.equal(broker.accounting.inFlightInputTokens, record.attempts[0].estimatedInput);
  assert.equal(broker.accounting.inFlightOutputTokens, 512);
  resolve(body('{}', { promptTokenCount: 10, candidatesTokenCount: 8, thoughtsTokenCount: 2 }));
  await first;
  await broker.dispatch({ ...request, turn: 2 }, null, record);
  const [, unknown] = record.attempts;
  assert.equal(unknown.input, null);
  assert.equal(unknown.output, null);
  assert.equal(unknown.usageFields.promptTokenCount, 'invalid');
  assert.equal(unknown.usageFields.candidatesTokenCount, 'missing');
  assert.equal(broker.accounting.knownOutputTokens, 10);
  assert.equal(broker.accounting.retainedUnknownOutputTokens, 512);
  assert.equal(broker.accounting.retainedUnknownInputTokens, unknown.estimatedInput);
  assert.equal(broker.accounting.releasedOutputTokens, 502);
  assert.equal(broker.usage.reservedOutputTokens, 522);
  assert.equal(broker.accounting.inFlightRequests, 0);
  assert.equal((await broker.dispatch({ ...request, turn: 3 }, null, record)).error, 'run_output_budget');
  assert.equal(record.rejectionDetails[0].requests, 2);
});

const runtime = { skip: process.env.EJE_TEST_11C_RUNTIMES !== '1', timeout: 90_000 };
const baselineFile = 'release/test-11b-offline-final.json';
const refusal = '{"outcome":"cannot_answer"}';
const invalidPlan = '{"op":"get","path":"detail.tags[0]"}';
const wrongPlan = '{"op":"get","path":"data[8].detail.tags[0]"}';
const rootKeys = 'Thought: Inspect the root.\nAction: json_spec_list_keys\nAction Input: data';
const answer = '{"answer":"priority"}';

test('Test 11C.1 reproduces the stop after 17 mock dispatches with both installed Gemini adapters', runtime, async () => {
  const baseline = JSON.parse(await readFile(baselineFile, 'utf8'));
  const scripts = [answer, wrongPlan, invalidPlan, rootKeys,
    Response.json({ candidates: [{ finishReason: 'MALFORMED_FUNCTION_CALL' }],
      usageMetadata: { promptTokenCount: 790, totalTokenCount: 790 } }),
    '```jsonpath\nJSONPath: $.records[0].detail.tags[0]\n```',
    invalidPlan, wrongPlan, answer, 'JSONPath: $.records[0].detail.tags[', answer,
    invalidPlan, 'plain prose', answer, answer, refusal,
    Response.json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: key, details: [
      { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED', metadata: { project: key } },
      { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ subject: key }] },
      { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1.5s' }
    ] } }, { status: 429, headers: { 'Retry-After': '2', Authorization: key } })];
  const requests = [];
  const groups = freezePilot(baseline);
  const report = await runPilot({ baseline, groups, apiKey: key, async fetchImpl(_url, { body: request }) {
    const next = scripts[requests.length];
    requests.push(JSON.parse(request));
    assert.notEqual(next, undefined, 'Unexpected mock request');
    return typeof next === 'string' ? body(next) : next;
  } });
  assert.equal(requests.length, 17);
  assert.equal(report.usage.stopReason, 'provider_http_429');
  assert.deepEqual(report.budgetAccounting.stopTrigger,
    { requestNumber: 17, stage: 'agent-turn', turn: 1, httpStatus: 429 });
  assert.equal(report.budgetAccounting.inFlightRequests, 0);
  assert.equal(report.budgetAccounting.retainedUnknownOutputTokens, 1024);
  assert.equal(report.matchedCaseIds.length, 3);
  for (const [index, record] of report.results.entries()) {
    if (index < 16) assert.ok(record.attempts.length);
    else assert.equal(record.status, 'budget_or_provider_stop');
  }
  const langchain = report.results.filter(record => record.arm === 'langchain');
  assert.equal(langchain[0].attempts[1].finishReason, 'MALFORMED_FUNCTION_CALL');
  assert.equal(langchain[0].attempts[1].output, null);
  assert.equal(langchain[0].localStages[0].reference.path, 'data');
  assert.equal(langchain[1].failurePhase, 'react-parse');
  assert.equal(langchain[3].errorType, 'GoogleRateLimitError');
  assert.deepEqual(langchain[3].attempts[0].providerError, { status: 'RESOURCE_EXHAUSTED', retryAfterSeconds: 2, details: [
    { type: 'google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED' },
    { type: 'google.rpc.QuotaFailure', violationCount: 1 }, { type: 'google.rpc.RetryInfo', retryDelaySeconds: 1.5 }
  ] });
  const llama = report.results.filter(record => record.arm === 'llamaindex' && record.attempts.length);
  assert.ok(llama.every(record => record.status === 'malformed' && !record.executionCompleted &&
    record.attempts.length === 1 && record.localStages[0].stage === 'jsonpath-find'));
  assert.deepEqual(llama.map(record => record.failurePhase), Array(3).fill('jsonpath-parse'));
  assert.equal(llama[0].attempts[0].candidate.fenced, true);
  assert.equal(report.results[1].status, 'incorrect');
  assert.equal(report.results[1].errorType, 'QUERY_INTENT_MISMATCH');
  assert.equal(report.results[1].executionCompleted, false);
  assert.deepEqual(report.results[2].validationDiagnostics, [{ phase: 'validation', reason: 'invalid_plan_or_schema' }]);
  assert.equal(report.summary.langchain.reportedInputTokens, null);
  assert.equal(report.summary.langchain.reportedOutputTokens, null);
  assert.doesNotMatch(JSON.stringify(report), /offline-test-secret|broker-placeholder|Authorization|Action Input/);
});

test('Test 11C.1 isolated targets distinguish valid JSONPath execution, malformed synthesis and unavailable transport', runtime, async () => {
  const baseline = JSON.parse(await readFile(baselineFile, 'utf8'));
  const frozen = freezePilot(baseline);
  const targets = ['msme/10/nested-leaf/1:llamaindex', 'supply/10/nested-leaf/1:raw-answer-cold'];
  const groups = selectPilotTargets(frozen, targets);
  assert.throws(() => selectPilotTargets(frozen, ['other-case:langchain']), /identify a frozen case/);
  const report = await runPilot({ baseline, groups, apiKey: key, async fetchImpl(_url, { body: request }) {
    const prompt = JSON.parse(request).contents.flatMap(content => content.parts.map(part => part.text)).join('\n');
    if (prompt.includes('"dataset":[')) return new Response('invalid provider JSON');
    if (prompt.includes('Value at path: ')) {
      assert.match(prompt, /priority, standard/);
      return body('priority');
    }
    assert.match(prompt, /JSONPath: <JSONPath>/);
    assert.match(prompt, /synthetic-business-metadata/);
    assert.doesNotMatch(prompt, /JSON object with an answer key/);
    return body('JSONPath: $.records[*].detail.tags[*]');
  } });
  assert.equal(report.usage.requests, 3);
  assert.deepEqual(Object.keys(report.packages), ['llamaindex']);
  const [llama, raw] = report.results;
  assert.equal(llama.executionCompleted, true);
  assert.deepEqual(llama.attempts.map(item => item.stage), ['prediction', 'synthesis']);
  assert.equal(llama.status, 'malformed');
  assert.deepEqual(llama.validationDiagnostics, [{ phase: 'answer', reason: 'invalid_answer_json' }]);
  assert.equal(raw.status, 'provider_failure');
  assert.equal(raw.attempts[0].responseFormat, 'invalid-json');
});

test('Test 11C.1 pinned LangChain JsonSpec list-keys skips index zero while get-value reads it', runtime, async () => {
  const baseline = JSON.parse(await readFile(baselineFile, 'utf8'));
  const groups = selectPilotTargets(freezePilot(baseline), ['msme/10/nested-leaf/1:langchain']);
  const scripts = [rootKeys, 'Action: json_spec_list_keys\nAction Input: data["records"][0]',
    'Action: json_spec_get_value\nAction Input: data["records"][0]["detail"]["tags"][0]', 'Final Answer: ' + answer];
  const prompts = [];
  const report = await runPilot({ baseline, groups, apiKey: key, async fetchImpl(_url, { body: request }) {
    const prompt = JSON.parse(request).contents.flatMap(content => content.parts.map(part => part.text)).join('\n');
    prompts.push(prompt);
    return body(scripts[prompts.length - 1]);
  } });
  assert.equal(report.usage.requests, 4);
  assert.match(prompts[2], /Observation: ValueError/);
  assert.match(prompts[3], /Observation: priority/);
  const [record] = report.results;
  assert.equal(record.status, 'correct');
  assert.deepEqual(record.localStages.map(stage => [stage.reference.path, stage.toolResult]),
    [['data', 'returned'], ['data["records"][0]', 'reported-error'], ['data["records"][0]["detail"]["tags"][0]', 'returned']]);
});

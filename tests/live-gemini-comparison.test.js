import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { casesFor, dataset, naturalLanguageArms } from '../benchmarks/competitor-workloads.js';
import { freezePilot, runConsolidatedPilot, runPilot } from '../benchmarks/live-gemini-comparison.js';
import { createGeminiBroker, pilotBudget, pilotModel } from '../benchmarks/live-gemini-budget.js';

const url = `https://generativelanguage.googleapis.com/v1beta/models/${pilotModel}:generateContent`;
const request = { url, method: 'POST', stage: 'agent-turn', turn: 1,
  body: JSON.stringify({ contents: [{ parts: [{ text: 'synthetic prompt' }] }],
    generationConfig: { maxOutputTokens: 5000 } }) };
const trace = () => ({ attempts: [], rejections: [] });
const fixtureKey = 'test-key-no-network';
const response = (text, usageMetadata) => Response.json({ candidates: [
  { content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }
], modelVersion: pilotModel, usageMetadata });

test('Test 11C freezes only shared 10- and 100-row cases and verifies both fixture and case evidence', () => {
  const datasets = [10, 100].flatMap(size => ['msme', 'supply'].map(domain => dataset(domain, size)));
  const commonCaseIds = datasets.map(data => `${data.domain}/${data.size}/nested-leaf/1`);
  const results = datasets.flatMap((data, index) => naturalLanguageArms.map(arm => ({
    caseId: commonCaseIds[index], arm, status: 'correct', snapshotHash: data.snapshotHash, attempts: [{}]
  })));
  const baseline = { formatVersion: 1, mode: 'offline-scripted-gemini', liveRequests: 0, datasets, commonCaseIds, results };
  assert.deepEqual(freezePilot(baseline).flatMap(group => group.cases.map(item => item.caseId)), commonCaseIds);
  assert.throws(() => freezePilot({ ...baseline, results: results.slice(1) }), /evidence is incomplete/);
  assert.throws(() => freezePilot({ ...baseline, datasets: datasets.slice(1) }), /fixture hash mismatch/);
  assert.throws(() => freezePilot(baseline, ['topK']), /common 10- and 100-row matrix/);
});

test('Test 11C rejects unexpected transport, denied data and duplicate turns before dispatch', async () => {
  let requests = 0;
  const broker = createGeminiBroker({ model: pilotModel, budget: { ...pilotBudget, maxRequests: 2 }, apiKey: fixtureKey,
    async fetchImpl(endpoint, options) {
      requests++;
      assert.equal(endpoint, url);
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers['x-goog-api-key'], fixtureKey);
      assert.deepEqual(JSON.parse(options.body).generationConfig, { temperature: 0, candidateCount: 1,
        maxOutputTokens: pilotBudget.maxOutputPerRequest, thinkingConfig: { thinkingLevel: 'MINIMAL' } });
      return response('{}', { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 5, cachedContentTokenCount: 4 });
    } });
  const record = trace();
  assert.equal((await broker.dispatch({ ...request, url: 'https://example.invalid/' }, null, record)).error, 'unexpected_transport');
  assert.equal((await broker.dispatch({ ...request, body: request.body.replace('synthetic prompt', 'internalMarker') }, null, record)).error, 'disclosure_rejected');
  assert.equal(requests, 0);
  assert.equal((await broker.dispatch(request, null, record)).httpStatus, 200);
  assert.equal((await broker.dispatch(request, null, record)).error, 'duplicate_turn');
  assert.equal((await broker.dispatch({ ...request, turn: 2 }, null, record)).httpStatus, 200);
  assert.equal((await broker.dispatch({ ...request, turn: 3 }, null, record)).error, 'run_request_budget');
  assert.equal(requests, 2);
  assert.equal(broker.usage.reservedOutputTokens, 30);
  assert.deepEqual(record.attempts.map(item => item.thoughts), [5, 5]);
});

test('Test 11C preserves unknown usage and stops following provider overruns', async () => {
  const unknown = createGeminiBroker({ model: pilotModel, budget: { ...pilotBudget, maxOutputTokens: 512 },
    apiKey: fixtureKey, fetchImpl: async () => response('{}') });
  const record = trace();
  assert.equal((await unknown.dispatch(request, null, record)).httpStatus, 200);
  assert.equal(record.attempts[0].output, null);
  assert.equal(record.attempts[0].estimatedCostUSD, null);
  assert.equal((await unknown.dispatch({ ...request, turn: 2 }, null, record)).error, 'run_output_budget');

  const exceeded = createGeminiBroker({ model: pilotModel, budget: { ...pilotBudget, maxEstimatedInputTokens: 1000 },
    apiKey: fixtureKey, fetchImpl: async () => response('{}', { promptTokenCount: 1001, candidatesTokenCount: 1 }) });
  assert.equal((await exceeded.dispatch(request, null, trace())).error, 'provider_usage_overrun');
  assert.equal((await exceeded.dispatch({ ...request, turn: 2 }, null, trace())).error, 'provider_usage_overrun');
  assert.equal(exceeded.usage.requests, 1);
});

test('Test 11C runs all five arms with installed Python runtimes and a zero-network broker', {
  skip: process.env.EJE_TEST_11C_RUNTIMES !== '1', timeout: 90_000
}, async () => {
  const baseline = JSON.parse(await readFile('release/test-11b-offline-final.json', 'utf8'));
  const groups = freezePilot(baseline);
  async function scriptedFetch(_url, { body }) {
    const payload = JSON.parse(body);
    const prompt = payload.contents.flatMap(content => content.parts.map(part => part.text)).join('\n');
    let answer = '{"answer":"priority"}';
    if (prompt.includes('Action Input:') && prompt.includes('Thought:')) {
      if (!prompt.includes('Observation: [\'records\']')) {
        answer = 'Thought: I should inspect the root.\nAction: json_spec_list_keys\nAction Input: data';
      } else if (!prompt.includes('Observation: priority')) {
        answer = 'Thought: I should read the first tag.\nAction: json_spec_get_value\nAction Input: data["records"][0]["detail"]["tags"][0]';
      } else {
        answer = 'Thought: I know the answer.\nFinal Answer: {"answer":"priority"}';
      }
    } else if (prompt.includes('JSONPath') && !prompt.includes('Value at path: ')) {
      answer = 'JSONPath: $.records[0].detail.tags[0]';
    } else if (payload.generationConfig.responseMimeType === 'application/json' && !prompt.includes('"dataset":[')) {
      answer = '{"op":"get","path":"data[0].detail.tags[0]"}';
    }
    return response(answer, { promptTokenCount: 500, candidatesTokenCount: 12, totalTokenCount: 512 });
  }
  const report = await runPilot({ baseline, groups, apiKey: fixtureKey, fetchImpl: scriptedFetch });
  assert.equal(report.matchedCaseIds.length, 4, JSON.stringify(report));
  for (const arm of naturalLanguageArms) assert.equal(report.summary[arm].correct, 4, JSON.stringify(report.results.filter(item => item.arm === arm)));
  assert.equal(report.usage.requests, 32);
  assert.ok(report.results.filter(item => item.arm === 'langchain').every(item => item.localStages.some(stage => stage.stage === 'get-value')));
  assert.ok(report.results.filter(item => item.arm === 'llamaindex').every(item => item.attempts.map(attempt => attempt.stage).join(',') === 'prediction,synthesis'));
  assert.doesNotMatch(JSON.stringify(report), /test-key-no-network|offline-placeholder|Action Input|synthetic-private-marker-value/);
});

test('Test 11 consolidated stops dispatches on quota and preserves completed results', async () => {
  const baseline = JSON.parse(await readFile('release/test-11b-offline-final.json', 'utf8'));
  const workload = casesFor('msme').find(item => item.name === 'nested-leaf');
  for (const [status, expectedStop] of [[429, 'provider_http_429'], [503, 'provider_quota_or_rate_limit']]) {
    let requests = 0;
    const report = await runConsolidatedPilot({ baseline, apiKey: fixtureKey, async fetchImpl() {
      requests++;
      return requests === 1 ? response(JSON.stringify(workload.plan)) :
        Response.json({ error: { status: 'RESOURCE_EXHAUSTED', message: 'synthetic provider details' } }, { status });
    } });
    assert.equal(requests, 2);
    assert.equal(report.usage.stopReason, expectedStop);
    assert.equal(report.budgetAccounting.stopTrigger.requestNumber, 2);
    assert.equal(report.outcomes[0].status, 'correct');
    assert.equal(report.complete, false);
    assert.equal(report.phases.correction, null);
    assert.equal(report.phases.llamaindex.results[0].status, 'budget_or_provider_stop');
    assert.equal(report.phases.langchain.results[0].status, 'budget_or_provider_stop');
    assert.doesNotMatch(JSON.stringify(report), /synthetic provider details|test-key-no-network/);
  }
  await assert.rejects(runConsolidatedPilot({ baseline, apiKey: fixtureKey, budget: { ...pilotBudget, maxRequests: 14 },
    fetchImpl: () => assert.fail('above global cap') }), /at most 13 requests/);
});

test('Test 11 consolidated runs eligible corrections and both pinned competitors within 13 requests', {
  skip: process.env.EJE_TEST_11C_RUNTIMES !== '1', timeout: 90_000
}, async () => {
  const baseline = JSON.parse(await readFile('release/test-11b-offline-final.json', 'utf8'));
  const workload = casesFor('msme').find(item => item.name === 'nested-leaf');
  const answer = JSON.stringify({ answer: workload.oracle(dataset('msme', 10).rows) });
  const usage = { promptTokenCount: 500, candidatesTokenCount: 12 };
  const stages = [];
  let engineCalls = 0;
  let turns = 0;
  const report = await runConsolidatedPilot({ baseline, apiKey: fixtureKey, async fetchImpl(_url, { body }) {
    const payload = JSON.parse(body);
    const prompt = payload.contents.flatMap(content => content.parts.map(part => part.text)).join('\n');
    if (prompt.includes('Action Input:') && prompt.includes('Thought:')) {
      stages.push('langchain');
      turns++;
      if (turns <= 3) return response('Thought: Inspect root.\nAction: json_spec_list_keys\nAction Input: data', usage);
      if (turns === 4) return response('Thought: Inspect the first tag.\nAction: json_spec_get_value\nAction Input: data["records"][0]["detail"]["tags"][0]', usage);
      return response(`Thought: I have the answer.\nFinal Answer: ${answer}`, usage);
    }
    if (prompt.includes('Value at path: ')) {
      stages.push('synthesis');
      return response(answer, usage);
    }
    if (prompt.includes('JSONPath')) {
      stages.push('prediction');
      return response('JSONPath: $.records[0].detail.tags[0]', usage);
    }
    stages.push('engine');
    engineCalls++;
    return response(JSON.stringify([4, 6].includes(engineCalls) ? workload.plan : { op: 'get', path: 'unrooted' }), usage);
  } });
  assert.deepEqual(stages, [...Array(6).fill('engine'), 'prediction', 'synthesis', ...Array(5).fill('langchain')]);
  assert.equal(report.usage.requests, 13);
  assert.equal(report.budgetAccounting.inFlightRequests, 0);
  assert.equal(report.complete, true, JSON.stringify(report.outcomes));
  assert.deepEqual(report.phases.correction.results.map(row => row.attempts.length), [2, 2]);
  assert.ok(report.phases.engine.results.every(row => row.status === 'malformed'));
});

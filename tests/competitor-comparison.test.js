import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { saveReport } from '../benchmarks/raw-json-comparison.js';
import { compare, commonResults, markdown, requestFor, score, summary } from '../benchmarks/competitor-comparison.js';
import { launchWorker } from '../benchmarks/competitor-worker.js';
import { capability, caseInput, casesFor, dataset, limits, naturalLanguageArms } from '../benchmarks/competitor-workloads.js';

const runtimeOptIn = process.env.EJE_TEST_COMPETITORS === '1';

test('Test 11B exports the same authorized rows and keeps oracle answers and DSL on the Node side', () => {
  for (const domain of ['msme', 'supply']) {
    const fixture = dataset(domain, 10);
    assert.deepEqual(JSON.parse(fixture.snapshot), fixture.rows);
    assert.equal(fixture.snapshotHash, dataset(domain, 10).snapshotHash);
    assert.equal(fixture.rows.length, 10);
    for (const denied of limits.deniedMarkers) assert.ok(!fixture.snapshot.includes(denied));
    const cases = casesFor(domain);
    assert.equal(cases.find(item => item.name === 'count').oracle(fixture.rows), 10);
    assert.equal(cases.find(item => item.name === 'nested-leaf').oracle(fixture.rows), 'priority');
    const sum = cases.find(item => item.name === 'sum');
    const amounts = fixture.rows.map(row => row[fixture.fields.amount]);
    assert.equal(sum.oracle(fixture.rows), amounts.reduce((total, amount) => total + amount, 0));
    const input = requestFor('llamaindex', sum, 15);
    assert.deepEqual(Object.keys(input.case), ['workload', 'parameters']);
    assert.ok(!input.prompt.includes(String(sum.oracle(fixture.rows))));
  }
});

test('Test 11B distinguishes unsupported workload profiles, unavailable runtime and attempted failures', () => {
  assert.equal(capability('langchain', 10, 'topK').classification, 'unsupported');
  assert.ok(capability('langchain', 100, 'sum').requiredCalls > limits.maxCalls);
  assert.equal(capability('langchain-optimized', 100, 'sum').classification, 'reasoning');
  assert.equal(capability('llamaindex', 10, 'sum', false).classification, 'runtime_unavailable');
  assert.equal(capability('llamaindex-optimized', 10, 'sum').classification, 'unsupported');
  const records = naturalLanguageArms.map((arm, index) => ({ arm, caseId: 'paired', elapsedMs: 1, logicalCalls: 1,
    status: index === 0 ? 'incorrect' : 'correct', capability: { classification: 'native' } }));
  assert.equal(commonResults(records).length, naturalLanguageArms.length);
  assert.equal(summary(records).accuracy, 4 / 5);
  assert.equal(commonResults(records.with(0, { ...records[0], status: 'budget_preflight' })).length, 0);
});

test('Test 11B classifies incorrect, malformed and refused answers without coercing result values', () => {
  assert.equal(score({ status: 'answered', answer: '{"answer":9}' }, 10, {}).status, 'incorrect');
  assert.equal(score({ status: 'answered', answer: '{"answer":"10"}' }, 10, {}).status, 'incorrect');
  assert.equal(score({ status: 'answered', answer: 'Count is 10' }, 10, {}).status, 'malformed');
  assert.equal(score({ status: 'answered', answer: '{"outcome":"cannot_answer"}' }, 10, {}).status, 'refusal');
  assert.equal(score({ status: 'timeout' }, 10, {}).status, 'timeout');
});

test('Test 11B produces offline references, explicit dependency skips, and exclusive reports', async () => {
  const report = await compare({ sizes: [10], domains: ['msme'], workloadNames: ['count', 'nested-leaf'] });
  assert.equal(report.mockRequests, 6);
  assert.equal(report.liveRequests, 0);
  assert.equal(report.summary['engine-raw-cold'].correct, 2);
  assert.equal(report.summary['registered-cold'].correct, 2);
  assert.equal(report.summary.langchain.outcomes.dependency_unavailable, 2);
  assert.deepEqual(report.commonCaseIds, []);
  const raw = report.results.find(item => item.arm === 'raw-answer-cold');
  assert.equal(raw.attempts[0].authorizedCanary, true);
  assert.equal(raw.attempts[0].deniedCanary, false);
  assert.ok(raw.attempts[0].requestBytes > report.datasets[0].datasetBytes);
  const path = join(await mkdtemp(join(tmpdir(), 'eje-11b-')), 'offline.json');
  await saveReport(path, report, { exclusive: true });
  await assert.rejects(saveReport(path, report, { exclusive: true }), { code: 'EEXIST' });
  assert.equal(JSON.parse(await readFile(path, 'utf8')).liveRequests, 0);
  assert.match(markdown(report), /Capabilities and measurements by workload/);
  assert.doesNotMatch(JSON.stringify(report), /offline-placeholder|synthetic-private-marker-value/);
});

test('Test 11B enforces request and larger-tier guards with no mock dispatch', async () => {
  const report = await compare({ sizes: [10, 10_000, 100_000], domains: ['msme'], workloadNames: ['count'],
    settings: { ...limits, maxRequestBytes: 1 } });
  assert.equal(report.mockRequests, 0);
  assert.equal(report.summary['raw-answer-cold'].outcomes.budget_preflight, 1);
  assert.equal(report.summary['registered-cold'].outcomes.budget_rejected, 1);
  assert.deepEqual(report.excludedTiers.map(item => item.size), [10_000, 100_000]);
});

test('Test 11B worker reports a missing interpreter without throwing', { skip: !runtimeOptIn }, async () => {
  const worker = launchWorker(resolve('release/no-such-test-11b-python.exe'), 'llamaindex');
  try { assert.equal((await worker.ready).status, 'dependency_unavailable'); }
  finally { worker.close(); }
});

for (const engine of ['langchain', 'llamaindex']) {
  test(`Test 11B installed ${engine} runs real tools and Gemini adapter at the mocked HTTP boundary`, { skip: !runtimeOptIn }, async t => {
    const defaultPython = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
    const executable = process.env[`EJE_${engine.toUpperCase()}_PYTHON`] ?? resolve(`release/.venv-test-11b-${engine}`, defaultPython);
    const worker = launchWorker(executable, engine);
    t.after(() => worker.close());
    const ready = await worker.ready;
    if (ready.status === 'dependency_unavailable') return t.skip(`${engine} dependency unavailable`);
    assert.equal(ready.status, 'ready');
    assert.match(ready.python, /^3\.12\./);
    assert.equal(ready.versions['google-genai'], engine === 'langchain' ? '3.7.0' : '2.1.0');
    const { snapshot, snapshotHash, schema, fields, descriptions } = dataset('msme', 10);
    const initialize = extra => worker.request({ command: 'initialize', snapshot, snapshotHash, schema, fields, descriptions,
      profiles: ['native', 'optimized'], limits: { ...limits, ...extra } });
    const setup = await initialize();
    assert.equal(setup.status, 'ready', JSON.stringify(setup));
    assert.equal(setup.snapshotHash, snapshotHash);
    const cases = casesFor('msme');
    const nested = cases.find(item => item.name === 'nested-leaf');
    const nestedResult = await worker.request(requestFor(engine, nested, 15));
    assert.equal(score(nestedResult, nested.oracle(JSON.parse(snapshot)), nested).status, 'correct', JSON.stringify(nestedResult));
    assert.ok(nestedResult.attempts.every(item => item.requestBytes > item.promptBytes && item.apiVersion === 'v1beta'));
    assert.equal(nestedResult.attempts.length, nestedResult.logicalCalls.length);
    assert.deepEqual(nestedResult.localStages.map(item => item.stage), engine === 'langchain' ? ['list-keys', 'get-value'] : ['jsonpath-find']);
    if (engine === 'llamaindex') {
      assert.deepEqual(nestedResult.attempts.map(item => item.stage), ['prediction', 'synthesis']);
      const probes = await worker.request({ command: 'probe', cases: cases.map(caseInput) });
      assert.deepEqual(probes.observations['nested-leaf'], { accepted: true, matches: 1, stockItems: 1, shapePreserved: true });
      assert.ok(Object.values(probes.observations).every(item => item.accepted && item.shapePreserved));
      assert.equal(probes.observations.topK.matches, 5);
      assert.equal(probes.observations.min.matches, 1);
      assert.equal(probes.observations.max.matches, 1);
      assert.equal(probes.observations['date-range'].matches, 3);
      const optimized = await worker.request(requestFor(`${engine}-optimized`, nested, 15));
      assert.equal(optimized.attempts.length, 1);
      assert.equal(score(optimized, 'priority', nested).status, 'correct');
      const incorrect = await worker.request(requestFor(engine, nested, 15, 'incorrect'));
      assert.equal(score(incorrect, 'priority', nested).status, 'incorrect');
      const malformedAnswer = await worker.request(requestFor(engine, nested, 15, 'malformed_answer'));
      assert.equal(score(malformedAnswer, 'priority', nested).status, 'malformed');
      assert.equal(malformedAnswer.attempts.length, 2);
    }
    for (const workload of cases.filter(item => capability(engine, 10, item.name).classification !== 'unsupported')) {
      const result = await worker.request(requestFor(engine, workload, 15));
      assert.equal(score(result, workload.oracle(JSON.parse(snapshot), workload.parameters), workload).status, 'correct', workload.name);
    }
    for (const fault of ['malformed', 'timeout', 'provider_failure']) {
      const result = await worker.request(requestFor(engine, nested, 15, fault));
      assert.equal(result.status, fault, JSON.stringify(result));
      assert.equal(result.attempts.length, 1);
    }
    assert.equal((await initialize({ maxRequestBytes: 50 })).status, 'ready');
    const denied = await worker.request(requestFor(engine, nested, 15));
    assert.equal(denied.status, 'budget_rejected', JSON.stringify(denied));
    assert.equal(denied.attempts.length, 0);
    assert.equal((await initialize()).status, 'ready');
    const watchdog = await worker.request(requestFor(engine, nested, 15, 'watchdog'), 250);
    assert.equal(watchdog.status, 'timeout');
    assert.equal(watchdog.reason, 'worker watchdog expired');
  });
}

import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createBrowserQueryClient, executeInWorker, executePlan as executeInBrowser } from '../src/browser/index.js';
import { createJsonQueryClient, createPlannerHandler, createProviderAdapter, executePlan, inspectSchema, loadExcel, QueryError, validatePlan } from '../src/server/index.js';
import { ResourceBudget } from '../src/core/budget.js';
import { barrier, mockGeminiOptions, mockGeminiResponse, observedClient, waitForBatch } from '../examples/msme-credit/concurrency-fixtures.js';
import { pipeline } from '../benchmarks/large-dataset-fixtures.js';

const count = pipeline({ op: 'count' });
const get = pipeline({ op: 'get', path: 'data' });
const question = 'Count the rows in the dataset.';
const llm = async () => JSON.stringify(count);

test('snapshot byte limit rejects above the exact UTF-8 boundary and retains the previous registration', () => {
  const client = createJsonQueryClient({ maxDatasetBytes: Buffer.byteLength(JSON.stringify(['éx'])) });
  const id = 'boundary';
  client.registerDataset({ id, data: ['é'] });
  client.updateDataset(id, ['éx']);
  assert.throws(() => client.updateDataset(id, ['éxy']), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.deepEqual(client.execute({ dataset: id, plan: get }), ['éx']);
  assert.equal(client.cacheSize, 0);
});

test('raw ask rejects above the UTF-8 byte cap before planning and refuses a higher override', async () => {
  let calls = 0;
  const client = createJsonQueryClient({ maxDatasetBytes: 7, llm: async () => { calls++; return llm(); } });
  for (const data of [['é'], ['éx']]) assert.equal((await client.ask(data, question)).value, 1);
  client.clearCache();
  await assert.rejects(client.ask(['éxy'], question), { code: 'DATASET_LIMIT_EXCEEDED' });
  await assert.rejects(client.ask(['éx'], question, { maxDatasetBytes: 6 }), { code: 'DATASET_LIMIT_EXCEEDED' });
  await assert.rejects(client.ask(['éxy'], question, { maxDatasetBytes: 8 }), { code: 'INVALID_OPTION' });
  assert.equal(calls, 1);
  assert.equal(client.cacheSize, 0);
});

test('standalone executePlan enforces the compact JSON byte boundary', () => {
  for (const data of [['é'], ['éx']]) assert.equal(executePlan(data, count, { maxDatasetBytes: 7 }), 1);
  assert.throws(() => executePlan(['éxy'], count, { maxDatasetBytes: 7 }), { code: 'DATASET_LIMIT_EXCEEDED' });
  const records = [[null, true, false, -0, 1.25e-7, -1e21], [{ payload: 'é🙂漢"\\\n\r\t\b\f\u0000\u000b\ud800x\udfff' }], [], [{}]];
  for (const rows of records) {
    const bytes = Buffer.byteLength(JSON.stringify(rows));
    assert.equal(executePlan(rows, count, { maxDatasetBytes: bytes + 1 }), rows.length);
    assert.equal(executePlan(rows, count, { maxDatasetBytes: bytes }), rows.length);
    assert.throws(() => executePlan(rows, count, { maxDatasetBytes: bytes - 1 }), { code: 'DATASET_LIMIT_EXCEEDED' });
  }
});

test('denied fields cannot reduce the charged dataset size or reach the planner', async () => {
  const options = { maxDatasetBytes: 24, deniedPaths: ['data[*].hidden'], llm: () => assert.fail('unexpected planner call') };
  const data = [{ id: 1, hidden: 'x'.repeat(20) }];
  const client = createJsonQueryClient(options);
  await assert.rejects(client.ask(data, question), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.throws(() => client.registerDataset({ id: 'protected', data }), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.throws(() => executePlan(data, count, options), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.equal(client.cacheSize, 0);
});

test('dropped JSON keys are charged without exposing them or inflating retained registry bytes', async () => {
  const data = [JSON.parse('{"__proto__":{"nested":1},"id":1,"bad-key":"é","another key":"🙂"}')];
  const bytes = Buffer.byteLength(JSON.stringify(data));
  const retainedBytes = Buffer.byteLength(JSON.stringify([{ id: 1 }]));
  for (const maxDatasetBytes of [bytes - 1, bytes, bytes + 1]) {
    const options = { maxDatasetBytes, maxRegistryBytes: retainedBytes, llm };
    const client = createJsonQueryClient(options);
    const register = () => client.registerDataset({ id: 'sanitized', data });
    if (maxDatasetBytes < bytes) {
      assert.throws(register, { code: 'DATASET_LIMIT_EXCEEDED' });
      assert.throws(() => executePlan(data, count, options), { code: 'DATASET_LIMIT_EXCEEDED' });
      await assert.rejects(client.ask(data, question), { code: 'DATASET_LIMIT_EXCEEDED' });
    } else {
      register();
      assert.deepEqual(client.execute({ dataset: 'sanitized', plan: get }), [{ id: 1 }]);
      assert.equal(JSON.stringify(executePlan(data, get, options)), '[{"id":1}]');
      assert.equal((await client.ask(data, question)).value, 1);
    }
  }
});

test('schema inspection, Excel loading and alternate registration snapshots enforce byte limits', async () => {
  for (const input of [['é'], ['éx'], ['éxy']]) {
    const options = { maxDatasetBytes: 7 };
    const client = createJsonQueryClient(options);
    const page = () => client.registerDataset({ id: 'page', data: [], currentPage: input });
    const filtered = () => client.registerDataset({ id: 'filtered', data: [], filteredData: input });
    const excel = () => loadExcel(null, { ...options, readRows: () => input });
    if (input[0].length > 2) {
      assert.throws(() => inspectSchema(input, options), { code: 'DATASET_LIMIT_EXCEEDED' });
      assert.throws(page, { code: 'DATASET_LIMIT_EXCEEDED' });
      assert.throws(filtered, { code: 'DATASET_LIMIT_EXCEEDED' });
      await assert.rejects(excel, { code: 'DATASET_LIMIT_EXCEEDED' });
    } else {
      assert.equal(inspectSchema(input, options).schema.type, 'array');
      page();
      filtered();
      assert.deepEqual(await excel(), input);
    }
  }
});

test('raw and registered data node caps reject above the boundary before planning', async () => {
  let calls = 0;
  const client = createJsonQueryClient({ maxDataNodes: 5, llm: async () => { calls++; return llm(); } });
  for (const data of [[{ a: 1, b: 2 }], [{ a: 1, b: 2, c: 3 }]]) {
    client.registerDataset({ id: 'nodes', data });
    assert.equal((await client.ask(data, question)).value, 1);
  }
  client.clearCache();
  const over = [{ a: 1, b: 2, c: 3, d: 4 }];
  assert.throws(() => client.registerDataset({ id: 'over', data: over }), { code: 'DATASET_LIMIT_EXCEEDED' });
  await assert.rejects(client.ask(over, question), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.equal(calls, 2);
  assert.equal(client.cacheSize, 0);
});

test('schema node and object-key limits distinguish exhaustive rejection from sampled truncation', async () => {
  for (const [option, limit, reason] of [['maxSchemaNodes', 4, 'node-limit'], ['maxKeysPerObject', 2, 'property-limit']]) {
    const options = { [option]: limit };
    for (const data of [[{ a: 1 }], [{ a: 1, b: 2 }]]) {
      assert.equal(inspectSchema(data, { ...options, schemaInference: 'exhaustive' }).complete, true);
    }
    const over = [{ a: 1, b: 2, c: 3 }];
    assert.throws(() => inspectSchema(over, { ...options, schemaInference: 'exhaustive' }), { code: 'SCHEMA_LIMIT_EXCEEDED' });
    const sampled = inspectSchema(over, options);
    assert.equal(sampled.complete, false);
    assert.ok(sampled.reasons.includes(reason));
    const client = createJsonQueryClient({ ...options, schemaInference: 'exhaustive', llm: () => assert.fail('must reject before planning') });
    await assert.rejects(client.ask(over, question), { code: option === 'maxKeysPerObject' ? 'DATASET_LIMIT_EXCEEDED' : 'SCHEMA_LIMIT_EXCEEDED' });
    assert.equal(client.cacheSize, 0);
  }
});

test('declared schema node cap rejects an over-budget schema and preserves the dataset registry', () => {
  const client = createJsonQueryClient({ maxSchemaNodes: 4 });
  const schema = keys => ({ type: 'array', items: { type: 'object', properties:
    Object.fromEntries(keys.map(key => [key, { type: 'number' }])) } });
  for (const keys of [['a'], ['a', 'b']]) client.registerDataset({ id: 'declared', data: [{ a: 1 }], schema: schema(keys) });
  assert.throws(() => client.registerDataset({ id: 'over', data: [{ a: 2 }], schema: schema(['a', 'b', 'c']) }), { code: 'INVALID_SCHEMA' });
  assert.equal(client.execute({ dataset: 'declared', plan: count }), 1);
  assert.equal(client.cacheSize, 0);
});

test('declared schemas cap both schema properties and actual dataset keys', () => {
  const client = createJsonQueryClient({ maxKeysPerObject: 2 });
  const register = (keys, rows = [Object.fromEntries(keys.map(key => [key, 1]))]) => {
    const properties = Object.fromEntries(keys.map(key => [key, { type: 'number' }]));
    client.registerDataset({ id: 'keys', data: rows, schema: { type: 'array', items: { type: 'object', properties } } });
  };
  for (const keys of [['a'], ['a', 'b']]) register(keys);
  assert.throws(() => register(['a', 'b', 'c'], [{ a: 1 }]), { code: 'SCHEMA_LIMIT_EXCEEDED' });
  assert.throws(() => register(['a', 'b'], [{ a: 1, b: 2, c: 3 }]), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.throws(() => client.updateDataset('keys', [{ a: 1, b: 2, c: 3 }]), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.deepEqual(client.execute({ dataset: 'keys', plan: get }), [{ a: 1, b: 1 }]);
});

test('sampled and exhaustive admission check every object before inference or planning', async () => {
  for (const schemaInference of ['sample', 'exhaustive', 'auto']) {
    const client = createJsonQueryClient({ maxKeysPerObject: 2, schemaInference, sampleSize: 1,
      llm: () => assert.fail('unexpected planner call') });
    const data = [{ a: 1 }, { a: 2, b: 2, c: 3 }];
    await assert.rejects(client.ask(data, question), { code: 'DATASET_LIMIT_EXCEEDED' });
    assert.throws(() => client.registerDataset({ id: 'keys', data }), { code: 'DATASET_LIMIT_EXCEEDED' });
    assert.equal(client.cacheSize, 0);
  }
});

test('result rows, result bytes and intermediate rows reject beyond their respective boundaries', async () => {
  for (const [options, values, plan] of [
    [{ maxResults: 2 }, [[0], [0, 1], [0, 1, 2]], get],
    [{ maxResultBytes: 7 }, [['é'], ['éx'], ['éxy']], get],
    [{ maxIntermediateRows: 2 }, [[0], [0, 1], [0, 1, 2]], pipeline({ op: 'sort', field: 'n', direction: 'asc' }, { op: 'count' })]
  ]) {
    const data = options.maxIntermediateRows ? values.map(rows => rows.map(n => ({ n }))) : values;
    for (const input of data.slice(0, 2)) assert.doesNotThrow(() => executePlan(input, plan, options));
    assert.throws(() => executePlan(data[2], plan, options), { code: 'RESULT_LIMIT_EXCEEDED' });
  }
  let calls = 0;
  const client = createJsonQueryClient({ maxResults: 2, maxCorrections: 1,
    llm: async () => { calls++; return JSON.stringify(pipeline({ op: 'select', fields: ['n'] })); } });
  await assert.rejects(client.ask([{ n: 1 }, { n: 2 }, { n: 3 }], 'Select @n.'), error => {
    assert.equal(error.code, 'RESULT_LIMIT_EXCEEDED');
    assert.deepEqual(error.planning.rejections, ['execution']);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(client.cacheSize, 0);
  assert.equal((await client.ask([{ n: 1 }, { n: 2 }], 'Select @n.')).value.length, 2);
  await assert.rejects(client.ask([{ n: 1 }, { n: 2 }, { n: 3 }], 'Select @n.'), { code: 'RESULT_LIMIT_EXCEEDED' });
  assert.equal(calls, 2);
  assert.equal((await client.ask([{ n: 5 }], 'Select @n.')).metrics.cacheType, 'exact');
});

test('pipeline stage cap applies directly and rejects an over-budget mocked plan without correction or caching', async () => {
  const stage = { op: 'limit', value: 100 };
  for (const stages of [1, 2]) validatePlan(pipeline(...Array(stages).fill(stage)), { maxPipelineStages: 2 });
  const over = pipeline(stage, stage, stage);
  assert.throws(() => validatePlan(over, { maxPipelineStages: 2 }), { code: 'QUERY_TOO_COMPLEX' });
  let calls = 0;
  const client = createJsonQueryClient({ maxPipelineStages: 2, maxCorrections: 1,
    llm: async () => { calls++; return JSON.stringify(over); } });
  await assert.rejects(client.ask([1], 'Show rows.'), error => {
    assert.equal(error.code, 'QUERY_TOO_COMPLEX');
    assert.deepEqual(error.planning.rejections, ['validation']);
    return true;
  });
  assert.equal(calls, 1);
  assert.equal(client.cacheSize, 0);
});

test('browser client registration enforces maxDatasetRows at and above its default threshold', () => {
  const client = createBrowserQueryClient({ llm });
  for (const size of [9999, 10_000]) client.registerDataset({ id: 'browser', data: Array(size).fill(1) });
  assert.throws(() => client.registerDataset({ id: 'browser', data: Array(10_001).fill(1) }), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.equal(client.execute({ dataset: 'browser', plan: count }), 10_000);
});

test('the smaller host browser row option wins and per-request options can only tighten it', async () => {
  for (const limits of [{ maxBrowserRows: 2 }, { maxDatasetRows: 2 }, { maxBrowserRows: 2, maxDatasetRows: 3 },
    { maxBrowserRows: 3, maxDatasetRows: 2 }]) {
    const client = createBrowserQueryClient({ ...limits, llm });
    for (const rows of [[1], [1, 2]]) {
      client.registerDataset({ id: 'browser', data: rows });
      assert.equal(client.execute({ dataset: 'browser', plan: count }), rows.length);
      assert.equal((await client.ask(rows, question)).value, rows.length);
      assert.equal(executeInBrowser(rows, count, limits), rows.length);
    }
    assert.throws(() => client.updateDataset('browser', [1, 2, 3]), { code: 'DATASET_LIMIT_EXCEEDED' });
    assert.throws(() => client.registerDataset({ id: 'wrapped', data: { rows: [1, 2, 3] } }), { code: 'DATASET_LIMIT_EXCEEDED' });
    await assert.rejects(client.ask({ rows: [1, 2, 3] }, question), { code: 'DATASET_LIMIT_EXCEEDED' });
    await assert.rejects(client.ask([1, 2], question, { maxBrowserRows: 1 }), { code: 'DATASET_LIMIT_EXCEEDED' });
    await assert.rejects(client.ask([1, 2, 3], question, { maxBrowserRows: 3 }), { code: 'INVALID_OPTION' });
    await assert.rejects(client.ask([1, 2, 3], question, { maxDatasetRows: 3 }), { code: 'INVALID_OPTION' });
    assert.throws(() => executeInBrowser([1, 2, 3], count, limits), { code: 'DATASET_LIMIT_EXCEEDED' });
  }
});

test('default browser row limit applies to raw asks, standalone execution and worker submission', async () => {
  const client = createBrowserQueryClient({ llm });
  const workerFactory = () => ({ postMessage({ data, plan, options }) {
    queueMicrotask(() => this.onmessage({ data: { value: executeInBrowser(data, plan, options) } }));
  }, terminate() {} });
  for (const size of [9999, 10_000]) {
    const rows = Array(size).fill(1);
    assert.equal((await client.ask(rows, question)).value, size);
    assert.equal(executeInBrowser(rows, count), size);
    assert.equal(await executeInWorker(rows, count, { workerFactory }), size);
  }
  const over = Array(10_001).fill(1);
  await assert.rejects(client.ask(over, question), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.throws(() => executeInBrowser(over, count), { code: 'DATASET_LIMIT_EXCEEDED' });
  await assert.rejects(executeInWorker(over, count, { workerFactory: () => assert.fail('worker should not start') }),
    { code: 'DATASET_LIMIT_EXCEEDED' });
  const configured = createBrowserQueryClient({ maxBrowserRows: 10_001, llm });
  configured.registerDataset({ id: 'bigger', data: over });
  assert.equal(configured.execute({ dataset: 'bigger', plan: count }), 10_001);
  assert.equal((await configured.ask(over, question)).value, 10_001);
});

test('browser and worker enforce byte limits before a planner or worker dispatch', async () => {
  const limits = { maxDatasetBytes: 7, maxBrowserRows: 2 };
  const browser = createBrowserQueryClient({ ...limits, llm });
  let starts = 0;
  const workerFactory = () => {
    starts++;
    return { postMessage({ data, plan, options }) { this.onmessage({ data: { value: executeInBrowser(data, plan, options) } }); }, terminate() {} };
  };
  for (const data of [['é'], ['éx']]) {
    browser.registerDataset({ id: 'bytes', data });
    assert.equal(browser.execute({ dataset: 'bytes', plan: count }), 1);
    assert.equal((await browser.ask(data, question)).value, 1);
    assert.equal(executeInBrowser(data, count, limits), 1);
    assert.equal(await executeInWorker(data, count, { ...limits, workerFactory }), 1);
  }
  const over = ['éxy'];
  assert.throws(() => browser.registerDataset({ id: 'bytes', data: over }), { code: 'DATASET_LIMIT_EXCEEDED' });
  await assert.rejects(browser.ask(over, question), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.throws(() => executeInBrowser(over, count, limits), { code: 'DATASET_LIMIT_EXCEEDED' });
  await assert.rejects(executeInWorker(over, count, { ...limits, workerFactory }), { code: 'DATASET_LIMIT_EXCEEDED' });
  await assert.rejects(executeInWorker({ rows: [1, 2, 3] }, count, { maxDatasetRows: 2, workerFactory }), { code: 'DATASET_LIMIT_EXCEEDED' });
  assert.equal(starts, 2);
  const padded = [{ values: [1, 2] }];
  const padding = { maxDatasetBytes: Buffer.byteLength(JSON.stringify(padded)), deniedPaths: ['data[*].values[*]'] };
  assert.equal(executeInBrowser(padded, count, padding), 1);
  assert.equal(await executeInWorker(padded, count, { ...padding, workerFactory }), 1);
  await assert.rejects(executeInWorker([{ values: [11, 2] }], count, { ...padding, workerFactory }),
    { code: 'DATASET_LIMIT_EXCEEDED' });
});

test('AI reservation boundaries cover calls, prompt bytes, per-call input, and cumulative input/output', () => {
  const calls = new ResourceBudget({ maxAICalls: 2 });
  assert.ok(calls.reserve('a') > 0);
  assert.ok(calls.reserve('b') > 0);
  assert.throws(() => calls.reserve('c'), { code: 'AI_CALL_BUDGET_EXCEEDED' });
  for (const [options, code] of [[{ maxInputBytes: 2 }, 'PROMPT_BYTE_BUDGET_EXCEEDED'],
    [{ maxInputTokensPerCall: 2 }, 'TOKEN_BUDGET_EXCEEDED']]) {
    const budget = new ResourceBudget(options);
    assert.ok(budget.reserve('x') > 0);
    assert.ok(budget.reserve('é') > 0);
    assert.throws(() => new ResourceBudget(options).reserve('éx'), { code });
  }
  for (const options of [{ maxTotalInputTokens: 4 }, { maxTotalOutputTokens: 4, maxOutputTokensPerCall: 2 }]) {
    const budget = new ResourceBudget({ maxAICalls: 3, ...options });
    assert.ok(budget.reserve('ab') > 0);
    assert.ok(budget.reserve('cd') > 0);
    assert.throws(() => budget.reserve('ef'), { code: 'TOKEN_BUDGET_EXCEEDED' });
  }
});

test('AI call budget prevents a retry from sending a second HTTP request or publishing a plan', async () => {
  let attempts = 0;
  const client = createJsonQueryClient(mockGeminiOptions(async () => {
    attempts++;
    return new Response(null, { status: 429 });
  }, { maxRetries: 1, retryDelayMs: 1, aiBudget: { maxAICalls: 1 } }));
  await assert.rejects(client.ask([1], question), { code: 'AI_CALL_BUDGET_EXCEEDED' });
  assert.equal(attempts, 1);
  assert.equal(client.cacheSize, 0);
});

test('input-token reservation prevents a mocked HTTP attempt or cache write above the call budget', async () => {
  for (const tokens of [7, 8, 9]) {
    let attempts = 0;
    const client = createJsonQueryClient(mockGeminiOptions(async () => {
      attempts++;
      return mockGeminiResponse(count, { promptTokenCount: tokens, candidatesTokenCount: 2 });
    }, { countTokens: () => tokens, aiBudget: { maxInputTokensPerCall: 8, maxTotalInputTokens: 8 } }));
    if (tokens === 9) {
      await assert.rejects(client.ask([1], question), { code: 'TOKEN_BUDGET_EXCEEDED' });
      assert.equal(attempts, 0);
      assert.equal(client.cacheSize, 0);
    } else {
      assert.equal((await client.ask([1], question)).value, 1);
      assert.equal(attempts, 1);
    }
  }
});

test('mocked output overruns preserve reported usage and reject before execution, correction or publication', async () => {
  for (const reported of [23, 24, 25]) {
    let attempts = 0;
    const client = createJsonQueryClient(mockGeminiOptions(async (_url, { body }) => {
      attempts++;
      assert.equal(JSON.parse(body).generationConfig.maxOutputTokens, 24);
      return mockGeminiResponse(count, { promptTokenCount: 50, candidatesTokenCount: reported - 5, thoughtsTokenCount: 5 });
    }, { maxCorrections: 1, maxRetries: 1, fallbackModel: 'synthetic-fallback', maxOutputTokens: 24,
      aiBudget: { maxOutputTokensPerCall: 30, maxTotalOutputTokens: 24 } }));
    if (reported > 24) {
      await assert.rejects(client.ask([1], question), error => {
        assert.equal(error.code, 'TOKEN_BUDGET_EXCEEDED');
        assert.equal(error.planning.outputTokens, 25);
        assert.equal(error.planning.httpAttempts, 1);
        assert.deepEqual(error.planning.providerFailureCodes, ['TOKEN_BUDGET_EXCEEDED']);
        return true;
      });
      assert.equal(client.cacheSize, 0);
    } else {
      const result = await client.ask([1], question);
      assert.equal(result.value, 1);
      assert.equal(result.metrics.outputTokens, reported);
    }
    assert.equal(attempts, 1);
    assert.equal(client.getTelemetry().reportedOutputTokens, reported);
  }
});

test('known output usage reconciles the request budget and unknown usage holds the reservation', async () => {
  for (const known of [true, false]) {
    let attempts = 0;
    const client = createJsonQueryClient(mockGeminiOptions(async () => {
      if (++attempts === 1) return mockGeminiResponse({ invalid: true }, known ? { candidatesTokenCount: 1 } : {});
      return mockGeminiResponse(count, { candidatesTokenCount: 24 });
    }, { maxCorrections: 1, aiBudget: { maxOutputTokensPerCall: 24, maxTotalOutputTokens: 25 } }));
    if (known) {
      const result = await client.ask([1], question);
      assert.equal(result.value, 1);
      assert.equal(result.metrics.outputTokens, 25);
      assert.equal(attempts, 2);
    } else {
      await assert.rejects(client.ask([1], question), { code: 'TOKEN_BUDGET_EXCEEDED' });
      assert.equal(attempts, 1);
      assert.equal(client.getTelemetry().unknownOutputTokenAttempts, 1);
      assert.equal(client.cacheSize, 0);
    }
  }
});

test('standalone provider adapter preserves custom cap mapping and reports overrun usage', async () => {
  const adapter = createProviderAdapter({ provider: 'openai-compatible', baseURL: 'https://example.test/v1', model: 'synthetic',
    apiKey: 'synthetic', maxOutputTokens: 4, outputTokenParameter: 'max_completion_tokens', maxRetries: 0,
    fetchImpl: async (_url, { body }) => {
      assert.equal(JSON.parse(body).max_completion_tokens, 4);
      return Response.json({ choices: [{ message: { content: '{}' } }], usage: { completion_tokens: 5 } });
    } });
  const reports = [];
  await assert.rejects(adapter('synthetic', event => reports.push(event)), { code: 'TOKEN_BUDGET_EXCEEDED' });
  assert.equal(reports.length, 1);
  assert.equal(reports[0].outputTokens, 5);
  assert.equal(reports[0].failureCode, 'TOKEN_BUDGET_EXCEEDED');
});

test('a shared over-budget plan leaves no stale entry and a new same-key request recovers', async () => {
  const waiting = barrier(2);
  const release = Promise.withResolvers();
  let attempts = 0;
  const client = observedClient(mockGeminiOptions(async () => {
    if (++attempts === 1) { await release.promise; return mockGeminiResponse(count); }
    return mockGeminiResponse(count, { candidatesTokenCount: 4 });
  }, { aiBudget: { maxOutputTokensPerCall: 5 } }), () => waiting.arrive());
  const rejected = Promise.all([1, 2].map(() => assert.rejects(client.ask([1], question), { code: 'TOKEN_BUDGET_EXCEEDED' })));
  try { await waitForBatch(waiting, rejected); }
  finally { release.resolve(); }
  await rejected;
  assert.equal(attempts, 1);
  assert.equal(client.cacheSize, 0);
  assert.equal((await client.ask([1], question)).value, 1);
  assert.equal(attempts, 2);
});

test('trusted custom usage over the cap is counted and rejected before planning execution', async () => {
  let calls = 0;
  const client = createJsonQueryClient({ telemetry: true, aiBudget: { maxOutputTokensPerCall: 2 },
    llm: async (_prompt, report) => {
      calls++;
      report({ ok: true, outputTokens: 3 });
      return llm();
    } });
  await assert.rejects(client.ask([1], question), error => {
    assert.equal(error.code, 'TOKEN_BUDGET_EXCEEDED');
    assert.equal(error.planning.outputTokens, 3);
    return true;
  });
  assert.equal(client.cacheSize, 0);
  assert.equal(calls, 1);
  assert.equal(client.getTelemetry().reportedOutputTokens, 3);
});

test('provider response byte cap survives the ask facade without retries or correction', async () => {
  let attempts = 0;
  const client = createJsonQueryClient(mockGeminiOptions(async () => {
    attempts++;
    return new Response(' '.repeat(129));
  }, { maxProviderResponseBytes: 128, maxCorrections: 1, maxRetries: 1, fallbackModel: 'synthetic-fallback' }));
  await assert.rejects(client.ask([1], question), { code: 'PROVIDER_RESPONSE_LIMIT_EXCEEDED' });
  assert.equal(attempts, 1);
  assert.equal(client.cacheSize, 0);
});

test('authenticated browser planning transport preserves safe resource rejection codes', async () => {
  let plans = 0;
  const handler = createPlannerHandler({ authenticate: () => 'reader', authorize: () => ({}), maxPipelineStages: 1,
    plan: () => { if (++plans === 1) throw new QueryError('TOKEN_BUDGET_EXCEEDED', 'synthetic private detail');
      return pipeline({ op: 'limit', value: 2 }, { op: 'count' }); } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => handler(new Request(url, init));
  try {
    const client = createBrowserQueryClient({ plannerEndpoint: 'https://example.test/planner', plannerDatasetId: 'synthetic' });
    await assert.rejects(client.ask([1], question), { code: 'TOKEN_BUDGET_EXCEEDED', message: 'TOKEN_BUDGET_EXCEEDED' });
    await assert.rejects(client.ask([1], question), { code: 'QUERY_TOO_COMPLEX' });
    assert.equal(plans, 2);
    assert.equal(client.cacheSize, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test('browser planner cancels oversized success and diagnostic bodies at the configured byte cap', async () => {
  const originalFetch = globalThis.fetch;
  let status = 200;
  let cancellations = 0;
  let attempts = 0;
  globalThis.fetch = async () => {
    attempts++;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('é'.repeat(33))); },
      cancel() { cancellations++; }
    }), { status });
  };
  try {
    const client = createBrowserQueryClient({ plannerEndpoint: 'https://example.test/planner',
      plannerDatasetId: 'synthetic', maxProviderResponseBytes: 128 });
    for (status of [200, 422, 502]) {
      await assert.rejects(client.ask([1], question, { maxProviderResponseBytes: 64 }),
        { code: 'PROVIDER_RESPONSE_LIMIT_EXCEEDED' });
    }
    assert.equal(cancellations, 3);
    assert.equal(attempts, 3);
    assert.equal(client.cacheSize, 0);
  } finally { globalThis.fetch = originalFetch; }
});

for (const [name, options, code] of [
  ['planning', { maxTotalTimeMs: 2000, aiBudget: { maxPlanningTimeMs: 200 } }, 'PLANNING_TIMEOUT'],
  ['overall', { maxTotalTimeMs: 200, aiBudget: { maxPlanningTimeMs: 2000 } }, 'QUERY_TIMEOUT']
]) {
  test(`${name} timeout aborts asynchronous planning and permits fresh planning on the same key`, async () => {
    let starts = 0, aborts = 0;
    const client = createJsonQueryClient({ ...options, llm: async (_prompt, _, { signal }) => {
      if (++starts === 1) {
        try { await delay(2000, undefined, { signal }); }
        catch (error) { aborts++; throw error; }
      }
      return llm();
    } });
    await assert.rejects(client.ask([1, 2], question), { code });
    await nextTurn();
    assert.equal(aborts, 1);
    assert.equal(client.cacheSize, 0);
    const recovered = await client.ask([1, 2], question);
    assert.equal(recovered.value, 2);
    assert.equal(recovered.metrics.cacheType, null);
    assert.equal(starts, 2);
  });
}

test('cooperative execution deadline rejects a synchronous scan and does not cache its plan', async () => {
  const rows = Array(200_000).fill(1);
  const client = createJsonQueryClient({ maxExecutionTimeMs: 1, maxDatasetRows: rows.length,
    maxTotalTimeMs: 5000, maxCorrections: 0, llm });
  client.registerDataset({ id: 'many', data: rows });
  assert.throws(() => client.execute({ dataset: 'many', plan: count }), { code: 'EXECUTION_TIMEOUT' });
  await assert.rejects(client.ask({ dataset: 'many', question }), { code: 'EXECUTION_TIMEOUT' });
  assert.equal(client.cacheSize, 0);
  assert.equal((await client.ask([1, 2], question)).value, 2);
});

test('pre-abort and repeated in-flight cancellation release request IDs and recover without stale planning', async () => {
  let starts = 0, aborts = 0, barrier;
  const client = createJsonQueryClient({ llm: async (_prompt, _, { signal }) => {
    starts++;
    if (barrier) {
      barrier.resolve();
      try { await delay(2000, undefined, { signal }); }
      catch (error) { aborts++; throw error; }
    }
    return llm();
  } });
  client.registerDataset({ id: 'cancel', data: [1, 2] });
  const request = { dataset: 'cancel', question, requestId: 'same' };
  await assert.rejects(client.ask({ ...request, signal: AbortSignal.abort() }), { code: 'QUERY_CANCELLED' });
  assert.equal(starts, 0);
  for (let i = 0; i < 5; i++) {
    barrier = Promise.withResolvers();
    const pending = assert.rejects(client.ask(request), { code: 'QUERY_CANCELLED' });
    await barrier.promise;
    assert.equal(client.cancel('same'), true);
    await pending;
    assert.equal(client.cancel('same'), false);
    assert.equal(client.cacheSize, 0);
  }
  await nextTurn();
  assert.equal(aborts, 5);
  barrier = null;
  assert.equal((await client.ask(request)).value, 2);
  assert.equal(starts, 6);
});

test('worker wrapper terminates on cancel and deadline, drops abort listeners and permits recovery', async () => {
  let created = 0, terminated = 0;
  let complete = false;
  const workerFactory = () => {
    created++;
    return { postMessage() { if (complete) queueMicrotask(() => this.onmessage({ data: { value: 2 } })); },
      terminate() { terminated++; } };
  };
  await assert.rejects(executeInWorker([1, 2], count, { workerFactory, signal: AbortSignal.abort() }), { code: 'QUERY_CANCELLED' });
  assert.equal(created, 0);
  const controller = new AbortController();
  const cancelled = assert.rejects(executeInWorker([1, 2], count, { workerFactory, signal: controller.signal }), { code: 'QUERY_CANCELLED' });
  controller.abort();
  await cancelled;
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  await assert.rejects(executeInWorker([1, 2], count, { workerFactory, maxExecutionTimeMs: 5 }), { code: 'EXECUTION_TIMEOUT' });
  complete = true;
  assert.equal(await executeInWorker([1, 2], count, { workerFactory }), 2);
  assert.equal(terminated, created);
});

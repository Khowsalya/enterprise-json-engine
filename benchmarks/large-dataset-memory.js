import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { getActiveResourcesInfo } from 'node:process';
import { setImmediate as nextTurn, setTimeout as delay } from 'node:timers/promises';
import { createJsonQueryClient } from '../src/server/index.js';
import { mockGeminiOptions, mockGeminiResponse } from '../examples/msme-credit/concurrency-fixtures.js';
import { benchmarkLimits, makeRows, seed, statistics, workloads } from './large-dataset-fixtures.js';
import { environment, memoryGuard } from './large-dataset.js';

const options = Object.fromEntries(process.argv.slice(2).map(arg => arg.split('=', 2)));
const size = Number(options['--size'] ?? 10_000);
const cycles = Number(options['--cycles'] ?? 8);
const output = options['--output'];
const emit = value => {
  const line = JSON.stringify(value);
  if (output) appendFileSync(output, line + '\n');
  else console.log(line);
};
if (!Number.isSafeInteger(size) || size < 100 || size > 100_000 || !Number.isSafeInteger(cycles) || cycles < 2 || cycles > 30) {
  throw new Error('Choose 100 to 100,000 rows and 2 to 30 cycles');
}
if (output) writeFileSync(output, '');
const guard = memoryGuard(size, { bytesPerRow: 4200 });
emit({ kind: 'environment', ...environment(), guard, seed, size, cycles, forcedGc: typeof global.gc === 'function' });
if (!guard.allowed) {
  emit({ kind: 'memory', status: 'skipped', reason: 'host memory guard' });
} else if (!global.gc) {
  emit({ kind: 'memory', status: 'skipped', reason: 'pass --expose-gc to record post-GC samples' });
} else {
  await lifecycle();
  await cacheLifecycle();
}

async function lifecycle() {
  const workload = workloads('msme').find(item => item.name === 'filtered-sum');
  const limits = benchmarkLimits(size);
  let calls = 0, aborts = 0, active = 0, barrier;
  const client = createJsonQueryClient(mockGeminiOptions(async (_url, { signal }) => {
    calls++;
    if (barrier) {
      active++;
      barrier.resolve();
      try { await delay(4000, undefined, { signal }); }
      catch (error) { aborts++; throw error; }
      finally { active--; }
    }
    return mockGeminiResponse(workload.plan);
  }, { ...limits, schemaInference: 'sample', requireCompleteSchema: false }));
  const latencies = [];
  const postGc = [];
  const request = { dataset: 'primary', question: workload.question, parameters: workload.parameters, requestId: 'reusable' };
  const run = async (ask, expected, cacheType) => {
    const queryStart = performance.now();
    const result = await ask();
    latencies.push(performance.now() - queryStart);
    assert.equal(result.value, expected);
    if (cacheType !== undefined) assert.equal(result.metrics.cacheType, cacheType);
  };
  const sample = () => ({ ...process.memoryUsage(), activeResources: getActiveResourcesInfo().toSorted(), cacheSize: client.cacheSize });
  async function each(index) {
    const started = performance.now();
    const generationStart = performance.now();
    const rows = makeRows('msme', size, seed + index);
    const update = rows.slice();
    update[0] = { ...rows[0], loanAmount: 12345 + index };
    const generationMs = performance.now() - generationStart;
    const expected = workload.oracle(rows);
    const updatedExpected = workload.oracle(update);
    const callsBefore = calls;
    const firstQuery = latencies.length;
    const cpuBefore = process.cpuUsage();
    client.registerDataset({ id: 'primary', data: rows });
    client.registerDataset({ id: 'secondary', data: update });
    const afterRegistration = sample();
    await run(() => client.ask(request), expected, null);
    for (let i = 0; i < 3; i++) {
      await run(() => client.ask(request), expected, 'exact');
      await run(() => client.ask(rows, workload.question, { parameters: workload.parameters, cache: false }), expected, null);
    }
    await run(() => client.ask({ ...request, dataset: 'secondary' }), updatedExpected, null);
    client.updateDataset('primary', update);
    await run(() => client.ask(request), updatedExpected);
    const beforeCancellation = sample();
    client.clearCache();
    barrier = Promise.withResolvers();
    const pending = assert.rejects(client.ask(request), { code: 'QUERY_CANCELLED' });
    await barrier.promise;
    assert.equal(client.cancel(request.requestId), true);
    await pending;
    await nextTurn();
    assert.equal(active, 0);
    assert.equal(client.cancel(request.requestId), false);
    assert.equal(client.cacheSize, 0);
    barrier = null;
    await run(() => client.ask(request), updatedExpected, null);
    client.disposeDataset('secondary');
    assert.throws(() => client.getDataset('secondary'), { code: 'ACCESS_DENIED' });
    client.disposeDataset('primary');
    assert.throws(() => client.getDataset('primary'), { code: 'ACCESS_DENIED' });
    const afterDisposal = sample();
    client.clearCache();
    const cpu = process.cpuUsage(cpuBefore);
    return { kind: 'cycle', index, generationMs, totalCycleMs: performance.now() - started,
      queryLatency: statistics(latencies.slice(firstQuery)), mockHttpAttempts: calls - callsBefore,
      cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000, afterRegistration, beforeCancellation, afterDisposal, beforeGc: sample() };
  }

  let baseline;
  let warmupQueries;
  for (let index = 0; index <= cycles; index++) {
    const record = await each(index);
    await nextTurn();
    const gcStart = performance.now();
    global.gc();
    const forcedGcMs = performance.now() - gcStart;
    await nextTurn();
    const afterGc = sample();
    if (index === 0) { baseline = afterGc; warmupQueries = latencies.length; }
    else postGc.push(afterGc.heapUsed);
    emit({ ...record, warmup: index === 0, forcedGcMs, afterGc });
  }
  assert.equal(aborts, cycles + 1);
  assert.equal(active, 0);
  emit({ kind: 'summary', status: 'passed', size, cycles, warmups: 1, successfulQueries: latencies.length - warmupQueries,
    cancellationCount: aborts, activeProviderAttempts: active, lastCacheSize: client.cacheSize, inFlightMapSize: null,
    baselinePostGc: baseline, postGcHeapBytes: postGc, endingMemory: sample(), peakProcessRssBytes: process.resourceUsage().maxRSS * 1024 || null });
}

async function cacheLifecycle() {
  const data = makeRows('msme', 100);
  const workload = workloads('msme').find(item => item.name === 'filtered-sum');
  const options = mockGeminiOptions(async () => mockGeminiResponse(workload.plan), { maxCacheSize: 2 });
  const records = [];
  for (const withParameters of [false, true]) {
    const literal = { ...workload.plan, pipeline: workload.plan.pipeline.map((stage, index) => index ? stage :
      { op: 'filter', field: 'loanAmount', operator: 'gte', value: 5000 }) };
    const client = createJsonQueryClient({ ...options, fetchImpl: async () => mockGeminiResponse(withParameters ? workload.plan : literal) });
    const question = withParameters ? workload.question : 'What is the total @loanAmount for the selected records?';
    const ask = async (version, floor, cacheType) => {
      const parameters = withParameters ? { floor } : undefined;
      const result = await client.ask(data, question, { parameters, cacheNamespace: version });
      assert.equal(result.value, workload.oracle(data, parameters));
      assert.equal(result.metrics.cacheType, cacheType);
      assert.ok(client.cacheSize <= 2);
      records.push({ kind: 'cache', phase: 'lru', withParameters, version, floor, cacheType,
        cacheSize: client.cacheSize, mockHttpAttempts: result.metrics.httpAttempts });
    };
    await ask('a', 5000, null);
    await ask('a', withParameters ? 5100 : 5000, withParameters ? 'parameterized' : 'exact');
    await ask('b', 5000, null);
    if (!withParameters) await ask('c', 5000, null);
    await ask('a', withParameters ? 5100 : 5000, null);
    client.clearCache();
    assert.equal(client.cacheSize, 0);
    await ask('a', 5000, null);
  }
  const ttlMs = 50;
  const expiring = createJsonQueryClient({ ...options, cacheTTL: ttlMs });
  const ask = floor => expiring.ask(data, workload.question, { parameters: { floor } });
  // Advance only the wall clock used by the cache in this isolated benchmark process.
  const clock = Date.now;
  let now = clock();
  Date.now = () => now;
  try {
    const prime = await ask(5000);
    const warm = await ask(5000);
    const parameterized = await ask(5100);
    now += ttlMs;
    const expired = await ask(5100);
    assert.deepEqual([prime, warm, parameterized, expired].map(result => result.metrics.cacheType), [null, 'exact', 'parameterized', null]);
    assert.equal(expired.value, workload.oracle(data, { floor: 5100 }));
    records.push({ kind: 'cache', phase: 'ttl', ttlMs, cacheTypes: [null, 'exact', 'parameterized', null],
      mockHttpAttempts: [prime, warm, parameterized, expired].map(result => result.metrics.httpAttempts) });
  } finally { Date.now = clock; }
  for (const record of records) emit(record);
}

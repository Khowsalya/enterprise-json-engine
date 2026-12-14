import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { resolve } from 'node:path';
import { monitorEventLoopDelay, PerformanceObserver } from 'node:perf_hooks';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createJsonQueryClient, validatePlan } from '../src/server/index.js';
import { inspectProjectedSchema } from '../src/core/schema.js';
import { project } from '../src/core/path.js';
import { mockGeminiOptions, mockGeminiResponse } from '../examples/msme-credit/concurrency-fixtures.js';
import { benchmarkLimits, declaredSchema, domains, makeRows, seed, sizes, statistics, workloads } from './large-dataset-fixtures.js';

const args = process.argv.slice(2);
const option = name => args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1);
const mib = 2 ** 20;
const approaches = ['raw', 'registered', 'exact', 'parameterized', 'direct', 'native'];
const defaultComparisons = ['count', 'filtered-sum'];
const nativeMemory = { fixedMiB: 144, bytesPerRow: 800 };

export function environment() {
  return { timestamp: new Date().toISOString(), platform: os.type(), release: os.release(), arch: os.arch(), node: process.version,
    cpu: os.cpus()[0]?.model ?? null, logicalCpus: os.cpus().length, availableParallelism: os.availableParallelism(),
    totalMemoryBytes: os.totalmem(), freeMemoryBytes: os.freemem(), processAvailableMemoryBytes: process.availableMemory?.() ?? null };
}

// Leave memory for the OS and other applications. The estimate covers JS objects, copies, serialization, and GC headroom.
export function memoryGuard(size, { fixedMiB = 144, bytesPerRow = 2850 } = {}) {
  const availableBytes = Math.min(os.freemem(), process.availableMemory?.() || Infinity);
  const reserveBytes = Math.max(512 * mib, Math.ceil(os.totalmem() * 0.06));
  const estimatedWorkingBytes = fixedMiB * mib + size * bytesPerRow;
  return { availableBytes, reserveBytes, estimatedWorkingBytes, allowed: availableBytes >= reserveBytes + estimatedWorkingBytes };
}

export function verifyValue(actual, expected) {
  // Results projected by the low-level executor can have null prototypes. Compare their JSON payloads.
  assert.deepStrictEqual(JSON.parse(JSON.stringify(actual)), expected);
}

function timed(action) {
  const start = performance.now();
  const value = action();
  return { value, ms: performance.now() - start };
}

async function measure({ run, workload, data, name, iterations, warmups, attempts }) {
  const binding = index => workload.parameters && { floor: 5001 + (index % 40) };
  const parameters = index => name === 'parameterized' ? binding(index) : workload.parameters;
  // Compute outside the measured regions and reuse each result across repetitions.
  const expected = new Map();
  function verify(result, index) {
    const params = parameters(index);
    const key = params?.floor ?? null;
    if (!expected.has(key)) expected.set(key, workload.oracle(data, params));
    verifyValue(result.value, expected.get(key));
    if (result.metrics) assert.equal(result.metrics.cacheType, ['exact', 'parameterized'].includes(name) ? name : null);
  }

  for (let i = 0; i < warmups; i++) verify(await run(parameters(i)), i);
  // Parameterized hits don't create exact entries. Avoid any repeated binding except for irrelevant warmups.
  if (name === 'parameterized' && iterations > 40) throw new Error('Increase the distinct binding range');

  const delay = monitorEventLoopDelay({ resolution: 10 });
  const gc = [];
  const observer = new PerformanceObserver(list => gc.push(...list.getEntries().map(entry => entry.duration)));
  observer.observe({ entryTypes: ['gc'] });
  delay.enable();
  await new Promise(resolve => setTimeout(resolve, 15));
  const memoryBefore = process.memoryUsage();
  let peakBetweenQueries = memoryBefore;
  const latencies = [], execution = [], planning = [], provider = [];
  const cache = { hits: 0, misses: 0, disabled: 0 };
  let cpuUser = 0, cpuSystem = 0, logicalPlannerCalls = 0, inputTokens = 0, outputTokens = 0;
  let maxTimerOvershootMs = 0;
  const httpBefore = attempts();
  try {
    for (let i = 0; i < iterations; i++) {
      const timerStart = performance.now();
      const timerProbe = new Promise(resolve => setTimeout(() => resolve(Math.max(0, performance.now() - timerStart - 1)), 1));
      const cpuBefore = process.cpuUsage();
      const start = performance.now();
      const result = await run(parameters(i));
      latencies.push(performance.now() - start);
      const cpu = process.cpuUsage(cpuBefore);
      cpuUser += cpu.user;
      cpuSystem += cpu.system;
      const memory = process.memoryUsage();
      peakBetweenQueries = { heapUsed: Math.max(peakBetweenQueries.heapUsed, memory.heapUsed), rss: Math.max(peakBetweenQueries.rss, memory.rss) };
      maxTimerOvershootMs = Math.max(maxTimerOvershootMs, await timerProbe);
      verify(result, i);
      const metric = result.metrics;
      if (metric) {
        execution.push(metric.executionTimeMs);
        planning.push(metric.planningTimeMs);
        for (const attempt of metric.providerAttempts) provider.push(attempt.elapsedMs);
        if (metric.cacheType) cache.hits++;
        else if (name === 'raw' || name === 'registered') cache.disabled++;
        else cache.misses++;
        logicalPlannerCalls += metric.plannerCalls;
        inputTokens = inputTokens === null || metric.inputTokens === null ? null : inputTokens + metric.inputTokens;
        outputTokens = outputTokens === null || metric.outputTokens === null ? null : outputTokens + metric.outputTokens;
      }
      await nextTurn();
    }
  } finally {
    delay.disable();
    observer.disconnect();
  }
  const actualMockHttpAttempts = attempts() - httpBefore;
  assert.equal(logicalPlannerCalls, actualMockHttpAttempts);
  assert.equal(actualMockHttpAttempts, ['raw', 'registered'].includes(name) ? iterations : 0);
  const memoryAfter = process.memoryUsage();
  return { status: 'passed', iterations, warmups, correct: iterations, latency: statistics(latencies),
    executionReported: statistics(execution), planningReported: statistics(planning), mockProviderReported: statistics(provider),
    intentValidationMs: null, cacheLookupMs: null, cache: execution.length ? cache : null, logicalPlannerCalls,
    actualMockHttpAttempts, inputTokens, outputTokens, cpuUserMs: cpuUser / 1000, cpuSystemMs: cpuSystem / 1000,
    memoryBefore, memoryAfter, peakBetweenQueries, peakProcessRssBytes: process.resourceUsage().maxRSS * 1024 || null,
    eventLoopDelayMaxMs: delay.count ? delay.max / 1e6 : null, maxOneMsTimerOvershootMs: maxTimerOvershootMs,
    observedGc: { count: gc.length, durationMs: gc.reduce((total, value) => total + value, 0) } };
}

async function runLevel(domain, size, nativeOnly, selectedWorkload) {
  if (size === 10_000_000 && (!nativeOnly || !args.includes('--allow-10m'))) throw new Error('Ten million rows require explicit opt-in');
  const guard = memoryGuard(size, nativeOnly ? nativeMemory : undefined);
  if (!guard.allowed) {
    console.log(JSON.stringify({ kind: 'size', domain, size, status: 'skipped', reason: 'child memory guard', guard }));
    return;
  }
  const limits = benchmarkLimits(size);
  const generated = timed(() => makeRows(domain, size));
  const data = generated.value;
  // Count row bytes incrementally to avoid making another full-size string in the harness.
  const serialized = timed(() => data.reduce((bytes, row, index) => bytes + Buffer.byteLength(JSON.stringify(row)) + Number(index > 0), 2));
  const cases = workloads(domain);
  console.log(JSON.stringify({ kind: 'size', domain, size, status: 'generated', seed, guard,
    environment: environment(), generationMs: generated.ms, jsonBytes: serialized.value, byteMeasurementMs: serialized.ms,
    nativeOnly, limits: nativeOnly ? null : limits }));

  if (nativeOnly) {
    console.log(JSON.stringify({ kind: 'coverage', domain, size, status: 'skipped', approaches: approaches.slice(0, -1),
      reason: size === 10_000_000 ? 'fixture exceeds the server client configuration maximum of 100 million data nodes' :
        'native-only benchmark selection' }));
    for (const workload of cases.filter(item => selectedWorkload ? item.name === selectedWorkload : defaultComparisons.includes(item.name))) {
      const expected = workload.name === 'count' ? size : data.reduce((total, row) =>
        total + (row[domains[domain].amount] >= 5000 ? row[domains[domain].amount] : 0), 0);
      const row = await measure({ run: params => ({ value: workload.name === 'count' ? data.length : workload.oracle(data, params) }),
        workload: { ...workload, oracle: () => expected }, data, name: 'native', iterations: 3, warmups: 1, attempts: () => 0 });
      console.log(JSON.stringify({ kind: 'comparison', domain, size, workload: workload.name, approach: 'native', ...row }));
    }
    console.log(JSON.stringify({ kind: 'coverage', domain, size, status: 'skipped', approaches: ['native'],
      reason: 'native-only benchmark runs the two shared scalar workloads' }));
    return;
  }

  function preparation() {
    const projected = timed(() => project(data, limits));
    const sampled = timed(() => inspectProjectedSchema(projected.value, limits));
    const exhaustive = timed(() => inspectProjectedSchema(projected.value, { ...limits,
      schemaInference: 'exhaustive', maxSchemaNodes: limits.maxDataNodes }));
    return { projectionMs: projected.ms, sampledSchemaMs: sampled.ms, sampledStatus: sampled.value.complete,
      exhaustiveSchemaMs: exhaustive.ms, exhaustiveVisitedNodes: exhaustive.value.visitedNodes };
  }
  const prep = preparation();
  global.gc?.();
  let currentPlan, httpAttempts = 0;
  const mocked = mockGeminiOptions(async () => { httpAttempts++; return mockGeminiResponse(currentPlan); }, {
    ...limits, schemaInference: 'sample', requireCompleteSchema: false,
    telemetry: false
  });
  const raw = createJsonQueryClient({ ...mocked, cache: false });
  const registered = createJsonQueryClient({ ...mocked, cache: false });
  const reusable = createJsonQueryClient(mocked);
  const install = client => timed(() => client.registerDataset({ id: domain, data, complete: true }));
  const registeredCost = install(registered);
  const reusableCost = install(reusable);
  const declared = createJsonQueryClient({ ...mocked, cache: false });
  const declaredCost = timed(() => declared.registerDataset({ id: domain, data, schema: declaredSchema(domain), complete: true }));
  declared.clearDatasets();
  global.gc?.();
  console.log(JSON.stringify({ kind: 'preparation', domain, size, ...prep, registrationMs: registeredCost.ms,
    cacheClientRegistrationMs: reusableCost.ms, declaredRegistrationMs: declaredCost.ms, memory: process.memoryUsage() }));

  const iterations = size <= 1000 ? 25 : size <= 10_000 ? 7 : size <= 100_000 ? 5 : 3;
  const warmups = size <= 1000 ? 5 : 2;
  for (const workload of cases.filter(item => selectedWorkload ? item.name === selectedWorkload : defaultComparisons.includes(item.name))) {
    currentPlan = workload.plan;
    const initialValidation = timed(() => validatePlan(workload.plan, { ...limits, parameters: workload.parameters }));
    const request = { dataset: domain, question: workload.question };
    const methods = {
      raw: parameters => raw.ask(data, workload.question, { parameters }),
      registered: parameters => registered.ask({ ...request, parameters }),
      exact: parameters => reusable.ask({ ...request, parameters }),
      parameterized: parameters => reusable.ask({ ...request, parameters }),
      direct: parameters => ({ value: reusable.execute({ dataset: domain, plan: initialValidation.value, parameters }) }),
      native: parameters => ({ value: workload.oracle(data, parameters) })
    };
    const ordered = domain === 'supply' ? approaches.toReversed() : approaches;
    for (const name of ordered) {
      if (name === 'parameterized' && !workload.parameters) {
        console.log(JSON.stringify({ kind: 'comparison', domain, size, approach: name, workload: workload.name,
          status: 'skipped', reason: 'count has no runtime binding' }));
        continue;
      }
      let cachePrime = null;
      try {
        if (name === 'exact' || name === 'parameterized') {
          reusable.clearCache();
          const before = httpAttempts;
          const start = performance.now();
          const primed = await methods[name](workload.parameters);
          cachePrime = { endToEndMs: performance.now() - start, actualMockHttpAttempts: httpAttempts - before, metrics: primed.metrics };
          assert.equal(primed.metrics.cacheType, null);
          verifyValue(primed.value, workload.oracle(data, workload.parameters));
        }
        const result = await measure({ run: methods[name], workload, data, name, iterations, warmups, attempts: () => httpAttempts });
        console.log(JSON.stringify({ kind: 'comparison', domain, size, approach: name, workload: workload.name,
          prevalidationMs: name === 'direct' ? initialValidation.ms : null, cachePrime, ...result }));
      } catch (error) {
        console.log(JSON.stringify({ kind: 'comparison', domain, size, approach: name, workload: workload.name,
          status: 'failed', code: error.code ?? null, message: error.message }));
        process.exitCode = 1;
      }
    }
  }

  for (const workload of cases.filter(item => !selectedWorkload && !defaultComparisons.includes(item.name))) {
    const { plan, parameters } = workload;
    try {
      const valid = validatePlan(plan, { ...limits, parameters });
      const result = await measure({ run: () => ({ value: reusable.execute({ dataset: domain, plan: valid, parameters }) }),
        workload, data, name: 'direct', iterations: size <= 10_000 ? 5 : 3, warmups: 1, attempts: () => httpAttempts });
      console.log(JSON.stringify({ kind: 'expanded', domain, size, approach: 'direct', workload: workload.name, ...result }));
    } catch (error) {
      console.log(JSON.stringify({ kind: 'expanded', domain, size, approach: 'direct', workload: workload.name,
        status: 'failed', code: error.code ?? null, message: error.message }));
      process.exitCode = 1;
    }
  }
}

function main() {
  const maximum = Number(option('--max-size') ?? 1_000_000);
  const minimum = Number(option('--min-size') ?? 100);
  const selectedDomain = option('--domain');
  const selectedWorkload = option('--workload');
  const output = option('--output');
  const nativeOnly = args.includes('--native-only');
  if (!sizes.includes(minimum) || !sizes.includes(maximum) || minimum > maximum ||
      selectedWorkload && !defaultComparisons.includes(selectedWorkload) ||
      selectedDomain && !Object.hasOwn(domains, selectedDomain)) throw new Error('Invalid benchmark selection');
  if (output) writeFileSync(output, '');
  const emit = line => { if (output) appendFileSync(output, line + '\n'); else console.log(line); };
  emit(JSON.stringify({ kind: 'environment', ...environment(), seed, minimum, maximum, nativeOnly, selectedWorkload,
    tenMillionOptIn: args.includes('--allow-10m') }));
  for (const size of sizes) for (const domain of selectedDomain ? [selectedDomain] : Object.keys(domains)) {
    const native = nativeOnly || size === 10_000_000;
    const guard = memoryGuard(size, native ? nativeMemory : undefined);
    const reason = size === 10_000_000 && !args.includes('--allow-10m') ? 'requires --allow-10m' :
      size < minimum || size > maximum ? 'outside selected size range' : !guard.allowed ? 'host memory guard' : null;
    if (reason) {
      emit(JSON.stringify({ kind: 'size', domain, size, status: 'skipped', reason, guard }));
      continue;
    }
    const deadlineMs = size <= 10_000 ? 45_000 : 150_000;
    const heapMiB = native ? Math.ceil(144 + size * 0.00064) : Math.ceil(208 + size * 0.0026);
    const child = spawnSync(process.execPath, [`--max-old-space-size=${heapMiB}`, '--expose-gc', fileURLToPath(import.meta.url),
      '--child', domain, String(size), ...(native ? ['--native-only'] : []), ...(size === 10_000_000 ? ['--allow-10m'] : []),
      ...(selectedWorkload ? [`--workload=${selectedWorkload}`] : [])],
      { encoding: 'utf8', timeout: deadlineMs, maxBuffer: 8 * mib, windowsHide: true });
    if (child.stdout) for (const line of child.stdout.trim().split(/\r?\n/)) emit(line);
    if (child.status !== 0) {
      emit(JSON.stringify({ kind: 'process', domain, size, status: 'failed', reason: child.error?.code ?? child.signal ?? child.status,
        deadlineMs, heapMiB, stderr: child.stderr?.slice(-1200) ?? null }));
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (args[0] === '--child') await runLevel(args[1], Number(args[2]), args.includes('--native-only'), option('--workload'));
  else main();
}

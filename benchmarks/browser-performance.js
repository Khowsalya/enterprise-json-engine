import { createBrowserQueryClient, executeInWorker, executePlan } from '../src/browser/index.js';
import { benchmarkLimits, makeRows, seed, sizes, statistics, workloads } from './large-dataset-fixtures.js';

const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
const attempt = async run => {
  try { return { value: await run() }; }
  catch (error) { return { code: error.code ?? error.name, message: error.message }; }
};

function observedWorkers() {
  const counters = { created: 0, terminated: 0, active: 0, started: 0, completed: 0 };
  function factory(onStarted, onDispatch) {
    const source = onStarted ? '/test9-probe-worker.js' : new URL('../src/browser/worker.js', import.meta.url);
    const worker = new Worker(source, { type: 'module' });
    counters.created++;
    counters.active++;
    let queued;
    const bridge = {
      postMessage(message) {
        if (onStarted) queued = message;
        else worker.postMessage(message);
      },
      terminate() { worker.terminate(); counters.terminated++; counters.active--; }
    };
    worker.onmessage = event => {
      if (event.data.probe === 'ready') {
        onDispatch?.();
        worker.postMessage(queued);
      } else if (event.data.probe === 'started') {
        counters.started++;
        onStarted();
      } else {
        counters.completed++;
        bridge.onmessage?.(event);
      }
    };
    worker.onerror = event => bridge.onerror?.(event);
    return bridge;
  }
  return { counters, factory };
}

async function browserRun() {
  const query = new URLSearchParams(location.search);
  const selectedSizes = query.get('sizes').split(',').filter(Boolean).map(Number);
  const { factory, counters } = observedWorkers();
  const results = [];
  const unhandled = [];
  const progress = async record => {
    results.push(record);
    await fetch('/test9-progress', { method: 'POST', body: JSON.stringify(record) });
  };
  addEventListener('unhandledrejection', event => unhandled.push(String(event.reason?.code ?? event.reason)));
  for (const size of selectedSizes) for (const domain of ['msme', 'supply']) {
    const limits = benchmarkLimits(size);
    const started = performance.now();
    const data = makeRows(domain, size);
    const generationMs = performance.now() - started;
    const cases = workloads(domain);
    const client = createBrowserQueryClient({ ...limits, llm: async () => { throw new Error('unexpected planner call'); } });
    const registrationStart = performance.now();
    client.registerDataset({ id: domain, data });
    await progress({ kind: 'preparation', domain, size, generationMs, registrationMs: performance.now() - registrationStart, limits });
    for (const workload of cases.filter(item => ['count', 'filtered-sum'].includes(item.name))) {
      const expected = workload.oracle(data, workload.parameters);
      const settings = { ...limits, parameters: workload.parameters };
      const modes = {
        'main-raw': () => executePlan(data, workload.plan, settings),
        'main-registered': () => client.execute({ dataset: domain, plan: workload.plan, parameters: workload.parameters }),
        worker: () => executeInWorker(data, workload.plan, { ...settings, workerFactory: () => factory() })
      };
      const warmups = size === 100_000 ? 1 : 2;
      const iterations = size <= 1000 ? 9 : size <= 10_000 ? 5 : 3;
      for (const approach of Object.keys(modes)) {
        const run = modes[approach];
        const latencies = [], timerLags = [];
        const longTasks = [];
        const observer = PerformanceObserver.supportedEntryTypes.includes('longtask') ?
          new PerformanceObserver(list => longTasks.push(...list.getEntries().map(entry => entry.duration))) : null;
        let correct = 0;
        const fail = [];
        for (let i = -warmups; i < iterations; i++) {
          if (i === 0) observer?.observe({ type: 'longtask' });
          const timerStart = performance.now();
          const timer = wait(0).then(() => performance.now() - timerStart);
          const start = performance.now();
          const result = await attempt(run);
          const elapsed = performance.now() - start;
          const timerDelay = await timer;
          if (result.value !== expected) fail.push({ iteration: i, code: result.code ?? 'ORACLE_MISMATCH' });
          else if (i >= 0) correct++;
          if (i >= 0) { latencies.push(elapsed); timerLags.push(timerDelay); }
        }
        if (observer) {
          longTasks.push(...observer.takeRecords().map(entry => entry.duration));
          observer.disconnect();
        }
        await progress({ kind: 'comparison', domain, size, approach, workload: workload.name, warmups, iterations,
          status: fail.length ? 'failed' : 'passed', correct, failures: fail,
          latency: statistics(latencies), mainThreadZeroMsTimerDelay: statistics(timerLags), browserCpuMs: null,
          longTasks: observer ? { count: longTasks.length, duration: statistics(longTasks) } : null,
          heapUsedBytes: null, rssBytes: null, logicalPlannerCalls: 0, actualMockHttpAttempts: 0 });
      }
    }
    client.clearDatasets();
  }

  const rowClient = createBrowserQueryClient({ llm: async () => JSON.stringify(workloads('msme')[0].plan) });
  for (const size of [9999, 10_000, 10_001]) {
    const rows = Array(size).fill(1);
    const registered = await attempt(() => { rowClient.registerDataset({ id: 'rows', data: rows }); return 'accepted'; });
    const raw = await attempt(async () => (await rowClient.ask(rows, 'Count the rows in the dataset.')).value);
    const main = await attempt(() => executePlan(rows, workloads('msme')[0].plan));
    const worker = await attempt(() => executeInWorker(rows, workloads('msme')[0].plan, { workerFactory: () => factory() }));
    const valid = size <= 10_000 ? registered.value === 'accepted' && [raw, main, worker].every(result => result.value === size)
      : [registered, raw, main, worker].every(result => result.code === 'DATASET_LIMIT_EXCEEDED');
    results.push({ kind: 'browser-row-boundary', size, status: valid ? 'passed' : 'failed', registered, raw, main, worker });
  }

  const admissionPlan = workloads('msme')[0].plan;
  const boundary = { maxDatasetBytes: 7, maxBrowserRows: 2 };
  const byteClient = createBrowserQueryClient({ ...boundary, llm: async () => JSON.stringify(admissionPlan) });
  for (const word of ['é', 'éx', 'éxy']) {
    const data = [word];
    const registered = await attempt(() => { byteClient.registerDataset({ id: 'bytes', data }); return 'accepted'; });
    const raw = await attempt(async () => (await byteClient.ask(data, 'Count the rows in the dataset.')).value);
    const main = await attempt(() => executePlan(data, admissionPlan, boundary));
    const worker = await attempt(() => executeInWorker(data, admissionPlan, { ...boundary, workerFactory: () => factory() }));
    const byteSize = new TextEncoder().encode(JSON.stringify(data)).length;
    const valid = byteSize <= 7 ? registered.value === 'accepted' && [raw, main, worker].every(result => result.value === 1)
      : [registered, raw, main, worker].every(result => result.code === 'DATASET_LIMIT_EXCEEDED');
    results.push({ kind: 'browser-byte-boundary', byteSize, status: valid ? 'passed' : 'failed', registered, raw, main, worker });
  }
  const paddedInput = [{ values: [1, 2] }];
  const padded = await attempt(() => executeInWorker(paddedInput, admissionPlan, {
    maxDatasetBytes: new TextEncoder().encode(JSON.stringify(paddedInput)).length,
    deniedPaths: ['data[*].values[*]'], workerFactory: () => factory() }));
  results.push({ kind: 'worker-null-padding', status: padded.value === 1 ? 'passed' : 'failed', ...padded });

  if (selectedSizes.length) {
    const size = Math.min(100_000, Math.max(10_000, selectedSizes.at(-1)));
    const data = makeRows('msme', size);
    const sort = workloads('msme').find(item => item.name === 'sort').plan;
    const limits = benchmarkLimits(size);
    for (let i = 0; i < 3; i++) {
      const controller = new AbortController();
      const start = performance.now();
      let dispatchMs, abortMs;
      const result = await attempt(() => executeInWorker(data, sort, { ...limits, signal: controller.signal,
        workerFactory: () => factory(() => { abortMs = performance.now(); controller.abort(); }, () => { dispatchMs = performance.now(); }) }));
      results.push({ kind: 'worker-cancel', size, iteration: i + 1, status: result.code === 'QUERY_CANCELLED' && counters.active === 0 && abortMs ? 'passed' : 'failed',
        code: result.code ?? null, dispatchToStartSignalMs: abortMs && dispatchMs ? abortMs - dispatchMs : null,
        requestToSettlementMs: performance.now() - start, abortToSettlementMs: abortMs ? performance.now() - abortMs : null, activeWorkers: counters.active });
    }
    const timeout = await attempt(() => executeInWorker(data, sort, { ...limits, maxExecutionTimeMs: 1, workerFactory: () => factory() }));
    const recovery = await attempt(() => executeInWorker([1, 2], workloads('msme')[0].plan, { workerFactory: () => factory() }));
    results.push({ kind: 'worker-recovery', status: timeout.code === 'EXECUTION_TIMEOUT' && recovery.value === 2 && counters.active === 0 ? 'passed' : 'failed',
      timeoutCode: timeout.code ?? null, recoveryValue: recovery.value ?? null });
  }
  await wait(50);
  results.push({ kind: 'worker-lifecycle', status: counters.active === 0 && !unhandled.length ? 'passed' : 'failed',
    ...counters, unhandledRejections: unhandled });
  await fetch('/test9-results', { method: 'POST', body: JSON.stringify({ userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency, deviceMemoryGiB: navigator.deviceMemory ?? null,
    timestamp: new Date().toISOString(), seed, results }) });
}

async function launchBrowser() {
  const { createServer } = await import('node:http');
  const { spawn } = await import('node:child_process');
  const { access, mkdtemp, readFile, realpath, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { basename, dirname, join, resolve, sep } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { environment, memoryGuard } = await import('./large-dataset.js');
  const args = Object.fromEntries(process.argv.slice(2).map(arg => arg.split('=', 2)));
  const minimum = Number(args['--min-size'] ?? 100);
  const maximum = Number(args['--max-size'] ?? 100_000);
  const tiers = sizes.slice(0, 4);
  if (!tiers.includes(minimum) || !tiers.includes(maximum) || minimum > maximum) {
    throw new Error('Choose a browser size range between 100 and 100,000 from the fixture tiers');
  }
  const browser = args['--browser'] ?? (process.platform === 'win32' ?
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' : '/usr/bin/chromium');
  const guards = sizes.map(size => ({ size, guard: memoryGuard(size, { fixedMiB: 280, bytesPerRow: 4000 }) }));
  const selected = guards.filter(({ size, guard }) => size >= minimum && size <= maximum && guard.allowed).map(({ size }) => size);
  const host = environment();
  const report = { environment: host, browser, seed, status: 'skipped', results: [],
    skipped: guards.filter(({ size }) => !selected.includes(size)).map(({ size, guard }) => ({ size, guard,
      reason: size > 100_000 ? 'browser harness caps tests at 100,000 rows' :
        size < minimum || size > maximum ? 'outside selected size range' : 'host memory guard' })) };
  const save = async () => {
    const formatted = JSON.stringify(report, null, 2);
    if (args['--output']) await writeFile(args['--output'], formatted + '\n');
    else console.log(formatted);
    console.error(`Browser benchmark ${report.status}${report.reason ? ` (${report.reason})` : ''}`);
  };
  if (!selected.length) { report.reason = 'host memory guard left no runnable sizes'; await save(); return; }
  try { await access(browser); }
  catch (error) { report.reason = `browser executable unavailable (${error.code})`; await save(); return; }
  const root = fileURLToPath(new URL('..', import.meta.url));
  const temp = await realpath(tmpdir());
  const profile = await mkdtemp(join(temp, 'eje-test9-browser-'));
  const received = Promise.withResolvers();
  let child, closed, watchdog;
  const served = new Set();
  const worker = `addEventListener('message', () => postMessage({ probe: 'started' }));
    await import('/src/browser/worker.js'); postMessage({ probe: 'ready' });`;
  const server = createServer(async (request, response) => {
    try {
      const path = new URL(request.url, 'http://127.0.0.1').pathname;
      served.add(path);
      if (path === '/' && request.method === 'GET') {
        response.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'self'");
        response.setHeader('content-type', 'text/html');
        response.end('<!doctype html><title>Local benchmark</title><script type="module" src="/benchmarks/browser-performance.js"></script>');
      } else if (path === '/test9-probe-worker.js' && request.method === 'GET') {
        response.setHeader('content-type', 'text/javascript'); response.end(worker);
      } else if (['/test9-progress', '/test9-results'].includes(path) && request.method === 'POST') {
        let size = 0;
        const chunks = [];
        for await (const chunk of request) {
          size += chunk.length;
          if (size > 2 ** 20) { response.writeHead(413).end(); return; }
          chunks.push(chunk);
        }
        const payload = JSON.parse(Buffer.concat(chunks));
        response.writeHead(204).end();
        if (path === '/test9-progress') report.results.push(payload);
        else received.resolve(payload);
      } else if (request.method === 'GET' && (/^\/src\/(?:[a-z-]+\/)*[a-z-]+\.js$/i.test(path) ||
          ['/benchmarks/browser-performance.js', '/benchmarks/large-dataset-fixtures.js'].includes(path))) {
        response.setHeader('content-type', 'text/javascript');
        response.end(await readFile(join(root, path)));
      } else response.writeHead(404).end();
    } catch { response.writeHead(400).end(); }
  });
  let stderr = '';
  try {
    await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
    child = spawn(browser, ['--headless', '--disable-gpu', '--disable-background-networking', '--disable-component-update',
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
      '--no-first-run', '--disable-sync', '--no-default-browser-check', '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--user-data-dir=' + profile,
      `http://127.0.0.1:${server.address().port}/?sizes=${selected.join(',')}`], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2400); });
    closed = new Promise(done => child.once('close', done));
    const exited = new Promise((_, reject) => {
      child.once('error', reject);
      closed.then(code => reject(new Error(`browser exited with status ${code}`)));
    });
    const watchdogMs = selected.includes(100_000) ? 150_000 : 60_000;
    const timeout = new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error(`browser watchdog expired after ${watchdogMs} ms`)), watchdogMs); });
    Object.assign(report, await Promise.race([received.promise, exited, timeout]));
    report.status = report.results.some(result => result.status === 'failed') ? 'failed' : 'passed';
  } catch (error) {
    report.status = 'failed';
    report.reason = error.code ?? error.message;
    report.stderr = stderr.trim();
    report.routesReached = [...served];
  } finally {
    clearTimeout(watchdog);
    child?.kill();
    if (closed) await Promise.race([closed, wait(2500)]);
    server.closeAllConnections();
    server.close();
    const target = resolve(profile);
    if (dirname(target) !== resolve(temp) || !target.startsWith(resolve(temp) + sep) || !basename(target).startsWith('eje-test9-browser-')) {
      throw new Error('Unexpected temporary browser profile path');
    }
    try { await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); }
    catch (error) { report.profileCleanupError = error.code; report.status = 'failed'; }
    await save();
    if (report.status === 'failed') process.exitCode = 1;
  }
}

if (typeof window === 'undefined') await launchBrowser();
else await browserRun().catch(async error => {
  await fetch('/test9-results', { method: 'POST', body: JSON.stringify({ results: [
    { kind: 'browser-error', status: 'failed', message: error.message }
  ] }) });
});

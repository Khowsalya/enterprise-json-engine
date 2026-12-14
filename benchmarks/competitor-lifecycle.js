import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { requestFor, score } from './competitor-comparison.js';
import { launchWorker } from './competitor-worker.js';
import { casesFor, dataset, limits } from './competitor-workloads.js';

const modes = { langchain: 'langchain-llm', llamaindex: 'host-http' };
const expectedDispatches = { langchain: 3, llamaindex: 2 };

function updatedDataset(data) {
  const rows = structuredClone(data.rows);
  rows[0].detail.tags[0] = `${data.domain}-updated-label`;
  const snapshot = JSON.stringify(rows);
  return { ...data, rows, snapshot, snapshotHash: createHash('sha256').update(snapshot).digest('hex') };
}

async function runLifecycle(baseline, executables) {
  const report = { mode: 'offline-competitor-cache-lifecycle', liveRequests: 0, packages: {}, setups: [], results: [] };
  for (const [engine, optionalMode] of Object.entries(modes)) {
    const worker = launchWorker(executables[engine], engine);
    try {
      const runtime = await worker.ready;
      const versions = baseline.packages[engine].versions;
      if (runtime.status !== 'ready' || Object.keys(versions).length !== Object.keys(runtime.versions).length ||
          Object.entries(versions).some(([pkg, version]) => runtime.versions[pkg] !== version)) {
        throw new Error(`The pinned ${engine} benchmark runtime is unavailable.`);
      }
      report.packages[engine] = runtime;
      for (const domain of ['msme', 'supply']) {
        const workload = casesFor(domain).find(item => item.name === 'nested-leaf');
        const initial = dataset(domain, 10);
        if (!baseline.datasets.some(item => item.snapshotHash === initial.snapshotHash)) throw new Error('Fixture hash mismatch.');
        for (const cacheMode of ['off', optionalMode]) {
          for (const [revision, data] of [[1, initial], [2, updatedDataset(initial)]]) {
            const { snapshot, snapshotHash, fields, descriptions, schema } = data;
            const setupStarted = performance.now();
            const setup = await worker.request({ command: 'initialize', snapshot, snapshotHash, fields, descriptions, schema,
              limits, cacheMode, profiles: ['native'] }, limits.timeoutMs);
            if (setup.status !== 'ready') throw new Error(`${engine} ${cacheMode} setup failed with ${setup.status}.`);
            report.setups.push({ engine, domain, cacheMode, revision, hostSetupMs: performance.now() - setupStarted, ...setup });
            for (const repeat of [false, true]) {
              const start = performance.now();
              const result = await worker.request(requestFor(engine, workload, limits.maxCalls), limits.timeoutMs);
              const expected = workload.oracle(data.rows);
              const { status, actual } = score(result, expected, workload);
              const expectedRequests = repeat && cacheMode !== 'off' ? 0 : expectedDispatches[engine];
              report.results.push({ engine, domain, cacheMode, revision, repeat, snapshotHash, expected, actual, status,
                expectedRequests, elapsedMs: performance.now() - start, workerMs: result.elapsedMs ?? null,
                logicalCalls: result.logicalCalls?.length ?? null, localStages: result.localStages ?? [],
                httpCacheHits: result.httpCacheHits ?? null, memory: result.memory ?? null, attempts: result.attempts ?? [] });
            }
          }
        }
      }
    } finally {
      worker.close();
    }
  }
  return report;
}

async function main() {
  const { values } = parseArgs({ options: { output: { type: 'string' },
    baseline: { type: 'string', default: 'release/test-11b-offline-final.json' },
    'langchain-python': { type: 'string' }, 'llamaindex-python': { type: 'string' } } });
  if (!values.output) throw new Error('Provide a new --output path.');
  const python = process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python';
  const executables = Object.fromEntries(Object.keys(modes).map(engine =>
    [engine, values[`${engine}-python`] ?? resolve('release', `.venv-test-11b-${engine}`, python)]));
  const baseline = JSON.parse(await readFile(values.baseline, 'utf8'));
  const report = await runLifecycle(baseline, executables);
  await writeFile(values.output, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  const failed = report.results.filter(row => row.status !== 'correct' || row.attempts.length !== row.expectedRequests);
  console.log(JSON.stringify({ output: values.output, cases: report.results.length, failed: failed.length, liveRequests: 0 }));
  if (failed.length) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

import { statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createJsonQueryClient, createProviderAdapter, QueryError } from '../src/server/index.js';
import { environment, memoryGuard } from './large-dataset.js';
import { benchmarkLimits, statistics } from './large-dataset-fixtures.js';
import { decodeAnswer, outcome, rawInstructions, saveReport, validationDiagnostics, wireTransport } from './raw-json-comparison.js';
import { answersMatch } from './raw-json-fixtures.js';
import { arms, capability, caseInput, casesFor, dataset, limits, naturalLanguageArms } from './competitor-workloads.js';
import { launchWorker } from './competitor-worker.js';

const inactive = new Set(['unsupported', 'dependency_unavailable', 'budget_preflight', 'budget_not_started']);
const pythonArms = new Set(['langchain', 'llamaindex', 'langchain-optimized', 'llamaindex-optimized']);
const wideJsonPath = new Set(['group-low-cardinality', 'filter-group-sort-limit', 'nested-sparse-nullable']);
const supported = entry => entry.classification === 'native' || entry.classification === 'reasoning';
const sum = values => values.reduce((total, value) => total + value, 0);
const total = (items, field) => items.some(item => item[field] == null) ? null : sum(items.map(item => item[field]));
const jsMemory = () => ({ rssBytes: process.memoryUsage.rss(), peakRssBytes: process.resourceUsage().maxRSS * 1024 });

function engineOptions(size, state, settings, budget) {
  const observed = wireTransport({ state, budget: {
    reserve(attempt) {
      if (attempt.requestBytes > Math.min(settings.maxRequestBytes, budget.remainingBytes) || budget.remaining < 1) {
        state.current.budgetRejected = true;
        throw new QueryError('REQUEST_BUDGET_EXCEEDED');
      }
      budget.remaining--;
      budget.remainingBytes -= attempt.requestBytes;
    },
    reconcile(_reservation, attempt) {
      if (attempt.responseBytes > settings.maxResponseBytes) {
        state.current.budgetRejected = true;
        throw new QueryError('PROVIDER_RESPONSE_LIMIT_EXCEEDED');
      }
    }
  } });
  return { ...benchmarkLimits(size), provider: 'gemini', model: 'gemini-offline-fixture', apiKey: 'offline-placeholder',
    cache: false, maxRetries: 0, maxCorrections: 0, timeoutMs: settings.timeoutMs, maxOutputTokens: 1024,
    fieldDescriptions: state.descriptions, fetchImpl(url, request) {
      state.current.logicalCalls++;
      return observed(url, request);
    } };
}

function createReferences(data, settings, budget) {
  const state = { current: null, descriptions: data.descriptions };
  const options = engineOptions(data.size, state, settings, budget);
  const raw = createProviderAdapter(options);
  const rawEngine = createJsonQueryClient(options);
  const registered = createJsonQueryClient(options);
  const start = performance.now();
  registered.registerDataset({ id: 'synthetic', data: data.rows, schema: data.schema, complete: true });
  return {
    registrationMs: performance.now() - start,
    async query(arm, workload) {
      const attempts = [];
      const query = { arm, workload, attempts, logicalCalls: 0 };
      state.current = query;
      const start = performance.now();
      const cpuStart = process.cpuUsage();
      let result;
      let planningMs = null;
      let executionMs = null;
      try {
        let actual;
        if (arm === 'native') {
          actual = workload.oracle(data.rows, workload.parameters);
          executionMs = performance.now() - start;
        } else if (arm === 'raw-answer-cold') {
          const metadata = JSON.stringify({ question: workload.question, descriptions: state.descriptions, parameters: workload.parameters });
          actual = decodeAnswer(await raw(`${rawInstructions}\n${metadata.slice(0, -1)},"dataset":${data.snapshot}}`));
        } else {
          const { question, parameters } = workload;
          const reply = arm === 'registered-cold' ? await registered.ask({ dataset: 'synthetic', question, parameters })
            : await rawEngine.ask(data.rows, question, { parameters });
          actual = reply.value;
          planningMs = reply.metrics?.planningTimeMs ?? null;
          executionMs = reply.metrics?.executionTimeMs ?? null;
        }
        result = { status: 'answered', actual };
      } catch (error) {
        result = { status: state.current.budgetRejected ? 'budget_rejected' : outcome(error, attempts).replaceAll('-', '_'),
          errorType: state.current.budgetRejected ? 'REQUEST_OR_RESPONSE_BUDGET' : error.code ?? error.name };
      } finally {
        state.current = null;
      }
      const elapsedMs = performance.now() - start;
      const cpu = process.cpuUsage(cpuStart);
      return { ...result, elapsedMs, cpuMs: (cpu.user + cpu.system) / 1000, planningMs, executionMs,
        logicalCalls: query.logicalCalls, localResidualMs: Math.max(0, elapsedMs - sum(attempts.map(item => item.providerMs))),
        memory: jsMemory(), attempts: attempts.map(item => ({ stage: arm === 'raw-answer-cold' ? 'raw-answer' : 'plan',
          requestBytes: item.requestBytes, responseBytes: item.responseBytes, promptBytes: item.promptBytes,
          estimatedInputTokens: item.input, estimatedOutputTokens: item.output, mockMs: item.providerMs,
          deniedCanary: item.disclosure.deniedField || item.disclosure.unauthorizedRow, authorizedCanary: item.disclosure.datasetValue })) };
    }
  };
}

export function score(result, expected, workload) {
  if (result.status !== 'answered') return result;
  let actual = result.actual;
  if (Object.hasOwn(result, 'answer')) {
    try { actual = decodeAnswer(result.answer); }
    catch (error) {
      const { answer: _answer, ...measurements } = result;
      return { ...measurements, status: error.code === 'MALFORMED_ANSWER' ? 'malformed' : 'refusal',
        errorType: error.code, validationDiagnostics: validationDiagnostics(error) };
    }
  }
  const { answer: _answer, ...measurements } = result;
  return { ...measurements, actual, status: answersMatch(actual, expected, workload) ? 'correct' : 'incorrect' };
}

export function summary(results) {
  const observed = results.filter(result => !inactive.has(result.status));
  const requests = observed.flatMap(result => result.attempts ?? []);
  const correct = observed.filter(result => result.status === 'correct');
  const outcomes = {};
  for (const result of results) outcomes[result.status] = (outcomes[result.status] ?? 0) + 1;
  return { scheduled: results.length, supported: results.filter(result => supported(result.capability)).length,
    attempted: observed.length, correct: correct.length, accuracy: observed.length ? correct.length / observed.length : null,
    coverage: results.length ? observed.length / results.length : null, outcomes,
    mockRequests: requests.length, logicalCalls: total(observed, 'logicalCalls'), requestBytes: total(requests, 'requestBytes'),
    estimatedInputTokens: total(requests, 'estimatedInputTokens'), estimatedOutputTokens: total(requests, 'estimatedOutputTokens'),
    latency: statistics(observed.map(result => result.elapsedMs).filter(Number.isFinite)),
    correctLatency: statistics(correct.map(result => result.elapsedMs).filter(Number.isFinite)),
    maxProcessPeakRssBytes: Math.max(0, ...observed.map(result => result.memory?.peakRssBytes ?? 0)) || null };
}

export function commonResults(results) {
  const groups = Map.groupBy(results.filter(result => naturalLanguageArms.includes(result.arm)), result => result.caseId);
  return [...groups.values()].filter(group => group.length === naturalLanguageArms.length &&
    group.every(result => supported(result.capability) && !inactive.has(result.status))).flat();
}

export function requestFor(arm, workload, remaining, fault, remainingBytes = limits.maxRunRequestBytes) {
  const parameters = workload.parameters ? `\nSupplied parameters: ${JSON.stringify(workload.parameters)}.` : '';
  return { command: 'query', profile: arm.endsWith('-optimized') ? 'optimized' : 'native', remaining, remainingBytes,
    case: { ...caseInput(workload), ...(fault ? { fault } : {}) },
    prompt: `${workload.question}${parameters}\nReturn exactly one JSON object with an answer key.` };
}

async function pythonQuery(worker, arm, workload, settings, budget) {
  const start = performance.now();
  const result = await worker.request(requestFor(arm, workload, budget.remaining, undefined, budget.remainingBytes), settings.timeoutMs);
  const elapsedMs = performance.now() - start;
  const workerMs = result.elapsedMs ?? null;
  const logicalEvents = Array.isArray(result.logicalCalls) ? result.logicalCalls : null;
  if (result.attempts) {
    budget.remaining -= result.attempts.length;
    budget.remainingBytes -= total(result.attempts, 'requestBytes') ?? 0;
  }
  const status = result.status === 'unsupported' ? 'refusal' : result.status;
  return { ...result, status, elapsedMs, workerMs, ipcAndHostMs: workerMs === null ? null : Math.max(0, elapsedMs - workerMs),
    logicalCalls: logicalEvents?.length ?? null, logicalEvents,
    planningMs: logicalEvents ? total(logicalEvents.filter(event => event.stage !== 'synthesis'), 'elapsedMs') : null,
    synthesisMs: logicalEvents ? total(logicalEvents.filter(event => event.stage === 'synthesis'), 'elapsedMs') : null,
    executionMs: result.localStages ? total(result.localStages, 'elapsedMs') : null,
    localResidualMs: workerMs === null ? null : Math.max(0, workerMs - sum(result.attempts.map(item => item.mockMs))) };
}

function selectedWorkloads(domain, names) {
  return casesFor(domain).filter(workload => !names || names.includes(workload.name));
}

export async function compare({ sizes = [10, 100, 1000], domains = ['msme', 'supply'], workloadNames,
  repetitions = 1, executables = {}, settings = limits, allowLarge = false } = {}) {
  const workers = Object.fromEntries(Object.entries(executables).map(([engine, path]) => [engine, launchWorker(path, engine)]));
  const report = { formatVersion: 1, mode: 'offline-scripted-gemini', liveRequests: 0, providerReportedUsage: null,
    tokenMethod: 'Estimated text tokens, rounded up from UTF-8 bytes divided by four per dispatch',
    environment: environment(), settings, repetitions, rotation: 'rotate arm order by scheduled question index',
    packages: {}, datasets: [], excludedTiers: [], results: [] };
  const budget = { remaining: settings.maxRunCalls, remainingBytes: settings.maxRunRequestBytes };
  let sequence = 0;
  try {
    for (const engine of ['langchain', 'llamaindex']) {
      report.packages[engine] = workers[engine] ? await workers[engine].ready : { status: 'dependency_unavailable', reason: 'competitor runtime not enabled' };
    }
    for (const size of sizes) {
      const memory = memoryGuard(size, { fixedMiB: 96, bytesPerRow: 4800 });
      if (!memory.allowed || (size === 100_000 && !allowLarge) || (size >= 10_000 && !smallerTiersPassed(report.results, size))) {
        report.excludedTiers.push({ size, memory, reason: 'memory, opt-in, or successful smaller-tier gate' });
        continue;
      }
      for (const domain of domains) {
        const data = dataset(domain, size);
        const workloads = selectedWorkloads(domain, workloadNames);
        const refs = createReferences(data, settings, budget);
        const setup = {};
        for (const [engine, worker] of Object.entries(workers)) {
          if (report.packages[engine].status !== 'ready') continue;
          const { snapshot, snapshotHash, fields, descriptions, schema } = data;
          const start = performance.now();
          setup[engine] = { ...await worker.request({ command: 'initialize', snapshot, snapshotHash, fields, descriptions,
            schema, limits: settings, profiles: ['native', 'optimized'] }), hostSetupMs: performance.now() - start };
          if (engine === 'llamaindex' && setup[engine].status === 'ready' && size <= 1000) {
            setup[engine].probes = await worker.request({ command: 'probe', cases: workloads.map(caseInput) });
          }
        }
        report.datasets.push({ domain, size, seed: data.seed, datasetBytes: data.datasetBytes, snapshotHash: data.snapshotHash,
          memory, registrationMs: refs.registrationMs, setup });
        for (let repetition = 1; repetition <= repetitions; repetition++) {
          for (const workload of workloads) {
            const expected = workload.oracle(data.rows, workload.parameters);
            const caseId = `${domain}/${size}/${workload.name}/${repetition}`;
            const shift = sequence % arms.length;
            const rotation = arms.slice(shift).concat(arms.slice(0, shift));
            sequence++;
            for (const arm of rotation) {
              const engine = arm.split('-')[0];
              const available = setup[engine]?.status === 'ready';
              const availableCapability = capability(arm, size, workload.name, available);
              const record = { arm, caseId, domain, size, workload: workload.name, configuration: arm.endsWith('-optimized') ? 'optimized' : 'cold',
                repetition, sequence: report.results.length + 1, snapshotHash: data.snapshotHash, capability: availableCapability, expected };
              let result;
              if (!supported(availableCapability)) {
                result = { status: availableCapability.classification === 'unsupported' ? 'unsupported' : 'dependency_unavailable',
                  reason: setup[engine]?.errorType ?? availableCapability.reason };
              } else if (availableCapability.preflight || availableCapability.requiredCalls > settings.maxCalls ||
                  data.datasetBytes > settings.maxSnapshotBytes ||
                  (arm === 'raw-answer-cold' && data.datasetBytes >= settings.maxRequestBytes) ||
                  (arm === 'llamaindex' && wideJsonPath.has(workload.name) && data.datasetBytes >= settings.maxRequestBytes)) {
                result = { status: 'budget_preflight', reason: availableCapability.preflight ?? 'snapshot, evidence payload or call budget' };
              } else if (arm !== 'native' && (budget.remaining < 1 || budget.remainingBytes < 1)) {
                result = { status: 'budget_not_started' };
              } else {
                const response = pythonArms.has(arm) ? await pythonQuery(workers[engine], arm, workload, settings, budget)
                  : await refs.query(arm, workload);
                result = score(response, expected, workload);
              }
              report.results.push({ ...record, ...result });
            }
          }
        }
      }
    }
  } finally {
    for (const worker of Object.values(workers)) worker.close();
  }
  const common = commonResults(report.results);
  report.commonCaseIds = [...new Set(common.map(result => result.caseId))];
  report.summary = byArm(report.results);
  report.common = byArm(common);
  report.series = Object.fromEntries([...Map.groupBy(report.results, item => `${item.domain}/${item.size}/${item.workload}/${item.arm}`)]
    .map(([key, values]) => [key, summary(values)]));
  report.mockRequests = settings.maxRunCalls - budget.remaining;
  return report;
}

function smallerTiersPassed(results, size) {
  const required = size === 100_000 ? [10, 100, 1000, 10_000] : [10, 100, 1000];
  return required.every(tier => {
    const subset = results.filter(result => result.size === tier);
    return naturalLanguageArms.every(arm => subset.some(result => result.arm === arm && result.status === 'correct')) &&
      subset.every(result => result.status === 'correct' || inactive.has(result.status));
  });
}

function byArm(results) {
  return Object.fromEntries(arms.map(arm => [arm, summary(results.filter(item => item.arm === arm))]));
}

const formatMs = value => value == null ? '—' : value.toFixed(3);
const cleanCell = value => String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');

export function markdown(report) {
  const lines = ['# Test 11B offline competitor benchmark', '',
    'Actual framework execution with scripted Gemini responses and zero live requests. Latencies include offline mock work. Tokens are estimates from UTF-8 text bytes. Accuracy is measured against the independent JavaScript oracle for each scripted case. Live planning accuracy remains unverified.', '',
    `Environment: ${report.environment.node}, ${report.environment.platform} ${report.environment.arch}. Matched natural-language cases: ${report.commonCaseIds.length}. Mock dispatches: ${report.mockRequests}.`, '',
    ...Object.entries(report.packages).map(([arm, item]) => item.status === 'ready'
      ? `- ${arm}, Python ${item.python} ${item.architecture}. ${Object.entries(item.versions).map(pair => pair.join('==')).join(', ')}.`
      : `- ${arm}, ${item.status}.`), ''];
  const printTable = (title, stats) => {
    lines.push(`## ${title}`, '', '| Arm | Attempted / scheduled | Correct | Mock requests | Request body bytes | Estimated input tokens | Timing detail | Outcomes |',
      '| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |');
    for (const [arm, row] of Object.entries(stats)) lines.push(`| ${arm} | ${row.attempted} / ${row.scheduled} | ${row.correct} | ${row.mockRequests} | ${row.requestBytes} | ${row.estimatedInputTokens ?? '—'} | See homogeneous series | ${Object.entries(row.outcomes).map(pair => pair.join(' ')).join(', ') || '—'} |`);
    lines.push('');
  };
  printTable('Common workload results', report.common);
  printTable('All scheduled cases', report.summary);
  lines.push('## Capabilities and measurements by workload', '',
    '| Domain / rows / workload / arm | Mechanism | Correct / attempted | Requests | Request bytes | P50 ms | P95 ms | Process peak RSS bytes | Outcomes |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  const caseSeries = Map.groupBy(report.results, result => `${result.domain}/${result.size}/${result.workload}/${result.arm}`);
  for (const [series, info] of Object.entries(report.series)) {
    const entry = caseSeries.get(series)[0].capability;
    lines.push(`| ${series} | ${cleanCell(`${entry.classification}: ${entry.mechanism ?? entry.reason}`)} | ${info.correct} / ${info.attempted} | ${info.mockRequests} | ${info.requestBytes} | ${formatMs(info.latency?.p50Ms)} | ${formatMs(info.latency?.p95Ms)} | ${info.maxProcessPeakRssBytes ?? '—'} | ${Object.entries(info.outcomes).map(pair => pair.join(' ')).join(', ')} |`);
  }
  lines.push('', 'Initialization, per-query CPU and memory, IPC timing, matched case IDs, expected and actual synthetic results, and per-dispatch metrics are included in the JSON report. Process peak RSS is cumulative within each runtime. The JavaScript arms share the coordinator process.',
    'P95 requires 100 samples within a homogeneous series. Setup, mocked model work and wire sizes differ by framework. Coverage exclusions and failures are reported separately. Caching, freshness, and broader security comparisons are deferred.', '');
  return lines.join('\n');
}

function defaultExecutable(engine) {
  const base = resolve(`release/.venv-test-11b-${engine}`);
  return process.platform === 'win32' ? resolve(base, 'Scripts/python.exe') : resolve(base, 'bin/python');
}

async function main() {
  const { values } = parseArgs({ options: { competitors: { type: 'boolean' }, 'allow-100k': { type: 'boolean' },
    sizes: { type: 'string', default: '10,100,1000' }, domains: { type: 'string', default: 'msme,supply' },
    workloads: { type: 'string' }, repetitions: { type: 'string', default: '1' }, output: { type: 'string' },
    'langchain-python': { type: 'string' }, 'llamaindex-python': { type: 'string' } } });
  const sizes = [...new Set(values.sizes.split(',').map(Number))].sort((a, b) => a - b);
  const domains = [...new Set(values.domains.split(','))];
  const workloadNames = values.workloads?.split(',');
  const repetitions = Number(values.repetitions);
  if (!values.output?.endsWith('.json') || !sizes.every(size => [10, 100, 1000, 10_000, 100_000].includes(size)) ||
      !domains.every(domain => ['msme', 'supply'].includes(domain)) || !Number.isInteger(repetitions) || repetitions < 1 || repetitions > 100 ||
      (workloadNames && !workloadNames.every(name => casesFor('msme').some(workload => workload.name === name)))) {
    throw new Error('Supply --output=<new report>.json and valid sizes, domains, workloads and repetitions (1–100).');
  }
  const textPath = values.output.replace(/\.json$/, '.md');
  if ([values.output, textPath].some(path => statSync(path, { throwIfNoEntry: false }))) throw new Error('Choose a new report path.');
  const executables = values.competitors ? Object.fromEntries(['langchain', 'llamaindex']
    .map(engine => [engine, values[`${engine}-python`] ?? defaultExecutable(engine)])) : {};
  const report = await compare({ sizes, domains, workloadNames, repetitions, executables, allowLarge: values['allow-100k'] });
  await saveReport(values.output, report, { exclusive: true });
  await writeFile(textPath, markdown(report), { flag: 'wx' });
  console.log(JSON.stringify({ output: values.output, commonCases: report.commonCaseIds.length, mockRequests: report.mockRequests,
    datasets: report.datasets.length, outcomes: Object.fromEntries(Object.entries(report.summary).map(([arm, row]) => [arm, row.outcomes])) }));
  if (values.competitors && Object.values(report.packages).some(item => item.status !== 'ready')) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

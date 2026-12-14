import { mkdir, open, readFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createJsonQueryClient, createProviderAdapter } from '../src/server/index.js';
import { observePlanStage } from '../src/core/telemetry.js';
import { environment } from './large-dataset.js';
import { benchmarkLimits, statistics } from './large-dataset-fixtures.js';
import { requestFor, score } from './competitor-comparison.js';
import { launchWorker } from './competitor-worker.js';
import { casesFor, dataset, naturalLanguageArms, limits } from './competitor-workloads.js';
import { createGeminiBroker, inputEstimateMethod, modelSettings, pilotBudget, pilotModel } from './live-gemini-budget.js';
import { createPilotDiagnostics } from './pilot-diagnostics.js';
import { decodeAnswer, outcome, rawInstructions, validationDiagnostics } from './raw-json-comparison.js';

const engines = ['langchain', 'llamaindex'];
const engineArms = ['engine-raw-cold', 'registered-cold'];
const consolidatedTargets = {
  engine: ['msme/10/nested-leaf/1:engine-raw-cold', 'supply/10/nested-leaf/1:registered-cold'],
  llamaindex: ['msme/10/nested-leaf/1:llamaindex'],
  langchain: ['msme/10/nested-leaf/1:langchain']
};
const consolidatedCaps = { maxRequests: 13, maxLangchainTurns: 5 };
const sum = values => values.reduce((total, value) => total + value, 0);
const sumKnown = values => values.length && values.every(value => value != null) ? sum(values) : null;

function enginePlanningSettings(budget, profile, groups) {
  if (!['single-attempt', 'bounded-correction'].includes(profile)) throw new Error('Select a valid --planning-profile.');
  const maxCorrections = profile === 'bounded-correction' ? 1 : 0;
  if (maxCorrections && groups.some(group => group.cases.some(item => !item.arms?.every(arm => engineArms.includes(arm))))) {
    throw new Error('Bounded correction requires explicit engine-only targets.');
  }
  const maxAICalls = maxCorrections + 1;
  const { requestTimeoutMs, enginePlanningTimeoutMs, engineExecutionTimeoutMs, engineTotalTimeoutMs } = budget;
  if (enginePlanningTimeoutMs < requestTimeoutMs * maxAICalls) {
    throw new Error('The engine planning deadline must cover the allowed HTTP attempts.');
  }
  if (engineTotalTimeoutMs <= enginePlanningTimeoutMs + engineExecutionTimeoutMs) {
    throw new Error('The engine overall deadline must exceed planning plus execution.');
  }
  return { maxCorrections, maxRetries: 0, timeoutMs: requestTimeoutMs, maxTotalTimeMs: engineTotalTimeoutMs,
    maxExecutionTimeMs: engineExecutionTimeoutMs, aiBudget: { maxAICalls, maxPlanningTimeMs: enginePlanningTimeoutMs } };
}

export function freezePilot(baseline, workloads = ['nested-leaf']) {
  if (baseline.formatVersion !== 1 || baseline.mode !== 'offline-scripted-gemini' || baseline.liveRequests !== 0) {
    throw new Error('Use the verified Test 11B offline JSON report as the baseline.');
  }
  const groups = [];
  for (const size of [10, 100]) {
    for (const domain of ['msme', 'supply']) {
      const data = dataset(domain, size);
      const prior = baseline.datasets.find(item => item.domain === domain && item.size === size);
      if (prior?.snapshotHash !== data.snapshotHash) throw new Error(`Test 11B fixture hash mismatch for ${domain}/${size}.`);
      const cases = casesFor(domain).flatMap(workload => {
        const caseId = `${domain}/${size}/${workload.name}/1`;
        if ((workloads && !workloads.includes(workload.name)) || !baseline.commonCaseIds.includes(caseId)) return [];
        const records = baseline.results.filter(item => item.caseId === caseId && naturalLanguageArms.includes(item.arm));
        if (records.length !== naturalLanguageArms.length || !naturalLanguageArms.every(arm => records.some(item =>
          item.arm === arm && item.status === 'correct' && item.snapshotHash === data.snapshotHash))) {
          throw new Error(`Test 11B matched-case evidence is incomplete for ${caseId}.`);
        }
        return [{ caseId, workload, offlineRequests: sum(records.map(item => item.attempts.length)) }];
      });
      if (cases.length) groups.push({ data, cases });
    }
  }
  if (!groups.length || workloads?.some(name => !groups.some(group => group.cases.some(item => item.workload.name === name)))) {
    throw new Error('Select workloads in the Test 11B common 10- and 100-row matrix.');
  }
  return groups;
}

export function selectPilotTargets(groups, targets) {
  if (!targets?.length) return groups;
  const requested = new Set(targets);
  const selected = groups.flatMap(({ data, cases }) => {
    const filtered = cases.flatMap(item => {
      const arms = naturalLanguageArms.filter(arm => requested.delete(`${item.caseId}:${arm}`));
      return arms.length ? [{ ...item, arms }] : [];
    });
    return filtered.length ? [{ data, cases: filtered }] : [];
  });
  if (requested.size) throw new Error('Each --target must identify a frozen case and arm as CASE_ID:ARM.');
  return selected;
}

function frozenCases(groups) {
  return groups.flatMap(({ data, cases }) => cases.map(({ caseId, offlineRequests, arms }) =>
    ({ caseId, snapshotHash: data.snapshotHash, datasetBytes: data.datasetBytes, offlineRequests, ...(arms && { arms }) })));
}

function interpreter(engine) {
  return resolve('release', `.venv-test-11b-${engine}`, process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
}

function makeClients(data, options, enginePlanning) {
  const raw = createProviderAdapter(options);
  const engine = createJsonQueryClient({ ...options, ...enginePlanning });
  const registered = createJsonQueryClient({ ...options, ...enginePlanning });
  registered.registerDataset({ id: 'synthetic', data: data.rows, schema: data.schema, complete: true });
  return { raw, engine, registered };
}

async function queryReference({ raw, engine, registered }, record, data, workload) {
  try {
    const { parameters, question } = workload;
    let actual;
    if (record.arm === 'raw-answer-cold') {
      const metadata = JSON.stringify({ question, descriptions: data.descriptions, parameters });
      actual = decodeAnswer(await raw(`${rawInstructions}\n${metadata.slice(0, -1)},"dataset":${data.snapshot}}`));
    } else {
      const reply = record.arm === 'registered-cold' ? await registered.ask({ dataset: 'synthetic', question, parameters })
        : await engine.ask(data.rows, question, { parameters });
      actual = reply.value;
      record.planningMs = reply.metrics?.planningTimeMs ?? null;
      record.executionMs = reply.metrics?.executionTimeMs ?? null;
      record.plannerCalls = reply.metrics?.plannerCalls ?? null;
      record.engineHttpAttempts = reply.metrics?.httpAttempts ?? null;
      record.executionCompleted = true;
      record.cache.planHit = reply.cached;
      record.cache.planType = reply.metrics?.cacheType ?? null;
      if (reply.metrics?.schemaStatus) Object.assign(record.schema ??= {}, reply.metrics.schemaStatus);
    }
    return { status: 'answered', actual };
  } catch (error) {
    if (engineArms.includes(record.arm)) {
      record.plannerCalls = error.planning?.plannerCalls ?? null;
      record.engineHttpAttempts = error.planning?.httpAttempts ?? null;
    }
    return { status: outcome(error, []).replaceAll('-', '_'), errorType: error.code ?? 'REFERENCE_FAILURE',
      validationDiagnostics: validationDiagnostics(error) };
  }
}

function workerRequest(arm, workload) {
  const request = requestFor(arm, workload);
  const parameters = workload.parameters ? `\nSupplied parameters: ${JSON.stringify(workload.parameters)}.` : '';
  const finalFormat = arm === 'langchain'
    ? '\nAfter the Final Answer: label, return exactly one JSON object with an answer key.'
    : '';
  // LlamaIndex already has independent JSONPath and JSON synthesis instructions.
  return { ...request, prompt: workload.question + parameters + finalFormat };
}

function armSummary(records) {
  return Object.fromEntries(naturalLanguageArms.map(arm => {
    const rows = records.filter(item => item.arm === arm);
    const attempted = rows.filter(item => item.attempts.length);
    const dispatches = attempted.flatMap(item => item.attempts);
    const correct = attempted.filter(item => item.status === 'correct').length;
    const estimatedCostUSD = sumKnown(dispatches.map(item => item.estimatedCostUSD));
    return [arm, {
      scheduled: rows.length, attempted: attempted.length, correct, requests: dispatches.length,
      accuracy: attempted.length ? correct / attempted.length : null,
      reportedInputTokens: sumKnown(dispatches.map(item => item.input)),
      reportedOutputTokens: sumKnown(dispatches.map(item => item.output)),
      estimatedCostUSD, estimatedCostPerCorrectUSD: estimatedCostUSD === null || !correct ? null : estimatedCostUSD / correct,
      outcomes: Object.fromEntries([...Map.groupBy(rows, item => item.status)].map(([status, values]) => [status, values.length]))
    }];
  }));
}

export async function runPilot({ baseline, groups, model = pilotModel, budget = pilotBudget, planningProfile = 'single-attempt',
  executables = {}, apiKey, fetchImpl }) {
  if (!apiKey || typeof fetchImpl !== 'function') throw new Error('Pilot transport and credentials are required.');
  const maxPlanAttempts = planningProfile === 'bounded-correction' ? 2 : 1;
  const broker = createGeminiBroker({ model, budget, apiKey, fetchImpl, maxPlanAttempts });
  return runPhase({ baseline, groups, model, budget, planningProfile, executables, apiKey, broker });
}

async function runPhase({ baseline, groups, model, budget, planningProfile = 'single-attempt', executables, apiKey, broker }) {
  const enginePlanning = enginePlanningSettings(budget, planningProfile, groups);
  const report = { formatVersion: 2, mode: 'gemini-owner-pilot', startedAt: new Date().toISOString(),
    environment: environment(), settings: modelSettings(model), budget, planningProfile, enginePlanning,
    inputEstimateMethod, plannedCases: frozenCases(groups),
    packages: {}, datasets: [], results: [] };
  const selectedEngines = broker.stopReason() ? [] : engines.filter(arm => groups.some(group => group.cases.some(item =>
    (item.arms ?? naturalLanguageArms).includes(arm))));
  const workers = Object.fromEntries(selectedEngines.map(arm => [arm, launchWorker(executables[arm] ?? interpreter(arm), arm, 45_000, { model })]));
  let sequence = 0;
  try {
    for (const arm of selectedEngines) {
      const runtime = await workers[arm].ready;
      const pins = baseline.packages[arm]?.versions;
      const verified = runtime.status === 'ready' && pins && Object.keys(runtime.versions).length === Object.keys(pins).length &&
        Object.entries(pins).every(([name, version]) => runtime.versions[name] === version);
      report.packages[arm] = { ...runtime, status: verified ? 'ready' : runtime.status === 'ready' ? 'version_mismatch' : runtime.status };
    }
    for (const { data, cases } of groups) {
      const setup = {};
      if (!broker.stopReason()) {
        for (const arm of selectedEngines.filter(arm => report.packages[arm].status === 'ready' &&
          cases.some(item => (item.arms ?? naturalLanguageArms).includes(arm)))) {
          const { snapshot, snapshotHash, fields, descriptions, schema } = data;
          setup[arm] = await workers[arm].request({ command: 'initialize', profiles: ['native'], snapshot, snapshotHash,
            fields, descriptions, schema, limits: { ...limits, timeoutMs: budget.caseTimeoutMs } }, budget.caseTimeoutMs);
        }
      }
      report.datasets.push({ domain: data.domain, size: data.size, snapshotHash: data.snapshotHash, setup });
      let current;
      let diagnostics;
      const clients = makeClients(data, { ...benchmarkLimits(data.size), provider: 'gemini', model, apiKey: 'broker-placeholder',
        cache: false, maxRetries: 0, timeoutMs: budget.requestTimeoutMs, maxOutputTokens: budget.maxOutputPerRequest,
        fieldDescriptions: data.descriptions,
        [observePlanStage](stage) {
          const stages = current.engineStages;
          if (stages.at(-1) !== stage) stages.push(stage);
        },
        async fetchImpl(url, request) {
          const stage = current.arm === 'raw-answer-cold' ? 'raw-answer' : 'plan';
          if (stage === 'plan') {
            const prompt = JSON.parse(request.body).contents[0].parts[0].text;
            const { schemaStatus, schema, descriptions } = JSON.parse(prompt.split('\n', 2)[1]);
            current.schema = { ...schemaStatus, rootType: schema.type,
              rowFields: Object.keys(schema.items?.properties ?? {}).length,
              fixtureRowFields: Object.keys(data.schema.items.properties).length,
              descriptionCount: Object.keys(descriptions ?? {}).length };
          }
          const turn = current.attempts.length + 1;
          const reply = await broker.dispatch({ url, method: request.method, body: request.body, stage, turn },
            request.signal, current, diagnostics.candidate);
          if (reply.error) throw new Error(reply.error);
          return new Response(reply.body || null, { status: reply.httpStatus });
        } }, enginePlanning);
      for (const { caseId, workload, arms } of cases) {
        const expected = workload.oracle(data.rows, workload.parameters);
        diagnostics = createPilotDiagnostics(data, expected, apiKey);
        const scheduled = arms ?? naturalLanguageArms;
        const shift = sequence++ % scheduled.length;
        const rotation = scheduled.slice(shift).concat(scheduled.slice(0, shift));
        for (const arm of rotation) {
          const record = { caseId, arm, expected, question: workload.question, snapshotHash: data.snapshotHash,
            attempts: [], rejections: [], executionCompleted: false, actualType: 'unavailable',
            cache: { planEnabled: false, planHit: false, resultEnabled: false },
            ...(engines.includes(arm) && { profile: 'native' }) };
          report.results.push(record);
          const stopped = broker.stopReason();
          if (stopped || workers[arm] && setup[arm]?.status !== 'ready') {
            Object.assign(record, { status: stopped ? 'budget_or_provider_stop' : 'setup_unavailable',
              reason: stopped ?? 'The selected Python benchmark runtime must initialize.' });
            continue;
          }
          const started = performance.now();
          current = record;
          let response;
          if (workers[arm]) {
            response = await workers[arm].request(workerRequest(arm, workload), budget.caseTimeoutMs,
              (event, signal) => broker.dispatch(event, signal, record, diagnostics.candidate));
            record.workerMs = response.elapsedMs ?? null;
            record.logicalEvents = response.logicalCalls ?? [];
            record.localStages = (response.localStages ?? []).map(({ toolPath, ...event }) =>
              toolPath === undefined ? event : { ...event, reference: diagnostics.path(toolPath) });
            record.failurePhase = response.failurePhase ?? null;
            record.executionCompleted = arm === 'llamaindex'
              ? record.localStages.some(stage => stage.stage === 'jsonpath-find' && stage.completed)
              : response.status === 'answered';
          } else {
            record.engineStages = [];
            response = await queryReference(clients, record, data, workload);
            if (arm === 'raw-answer-cold') record.executionCompleted = response.status === 'answered';
          }
          record.elapsedMs = performance.now() - started;
          const checked = score(response, expected, workload);
          const rejection = record.rejections[0];
          record.status = rejection ?? (record.attempts.some(item => item.refused) && checked.status !== 'correct'
            ? 'refusal' : checked.status);
          if (checked.errorType) record.errorType = checked.errorType;
          record.validationDiagnostics = checked.validationDiagnostics ?? [];
          if (Object.hasOwn(checked, 'actual')) Object.assign(record, diagnostics.result(checked.actual));
        }
      }
    }
  } finally {
    for (const worker of Object.values(workers)) worker.close();
  }
  const matched = [...Map.groupBy(report.results, item => item.caseId).values()]
    .filter(rows => rows.every(item => item.attempts.length)).flat();
  report.matchedCaseIds = [...new Set(matched.map(item => item.caseId))];
  report.summary = armSummary(report.results);
  report.matched = armSummary(matched);
  report.series = Object.fromEntries([...Map.groupBy(report.results, item => `${item.caseId}/${item.arm}`)]
    .map(([key, rows]) => [key, statistics(rows.filter(item => item.attempts.length).map(item => item.elapsedMs))]));
  report.usage = { ...broker.usage, stopReason: broker.usage.stopReason ??
    report.results.find(item => item.status === 'budget_or_provider_stop')?.reason ?? null };
  report.budgetAccounting = { ...broker.accounting };
  report.reportedModelVersions = [...broker.modelVersions];
  return report;
}

function consolidatedPlan(baseline, budget) {
  if (budget.maxRequests > consolidatedCaps.maxRequests || budget.maxLangchainTurns > consolidatedCaps.maxLangchainTurns) {
    throw new Error('Consolidated verification allows at most 13 requests overall and five LangChain turns.');
  }
  const frozen = freezePilot(baseline);
  const groups = Object.fromEntries(Object.entries(consolidatedTargets).map(([phase, targets]) =>
    [phase, selectPilotTargets(frozen, targets)]));
  const single = enginePlanningSettings(budget, 'single-attempt', groups.engine);
  const correction = enginePlanningSettings(budget, 'bounded-correction', groups.engine);
  return { frozen, groups, single, correction };
}

export async function runConsolidatedPilot({ baseline, model = pilotModel, budget = { ...pilotBudget, ...consolidatedCaps },
  executables = {}, apiKey, fetchImpl }) {
  if (!apiKey || typeof fetchImpl !== 'function') throw new Error('Pilot transport and credentials are required.');
  const { frozen, groups } = consolidatedPlan(baseline, budget);
  const broker = createGeminiBroker({ model, budget, apiKey, fetchImpl, maxPlanAttempts: 2 });
  const options = { baseline, model, budget, executables, apiKey, broker };
  const startedAt = new Date().toISOString();
  const engine = await runPhase({ ...options, groups: groups.engine });
  const eligible = engine.results.filter(row => row.status === 'malformed' && row.errorType === 'INVALID_QUERY_PLAN' &&
    !row.executionCompleted && row.attempts.some(attempt => attempt.httpStatus === 200 && !attempt.refused))
    .map(row => `${row.caseId}:${row.arm}`);
  const correction = eligible.length && !broker.stopReason() ? await runPhase({ ...options,
    groups: selectPilotTargets(frozen, eligible), planningProfile: 'bounded-correction' }) : null;
  const llamaindex = await runPhase({ ...options, groups: groups.llamaindex });
  const langchain = await runPhase({ ...options, groups: groups.langchain });
  const recovered = new Map((correction?.results ?? []).map(row => [`${row.caseId}:${row.arm}`, row.status]));
  const outcomes = [...engine.results, ...llamaindex.results, ...langchain.results].map(row => ({
    caseId: row.caseId, arm: row.arm, initialStatus: row.status,
    status: recovered.get(`${row.caseId}:${row.arm}`) ?? row.status
  }));
  return { formatVersion: 1, mode: 'gemini-owner-consolidated', startedAt, settings: broker.settings,
    budget, inputEstimateMethod, phases: { engine, correction, llamaindex, langchain },
    correctionEligibility: eligible, outcomes, complete: outcomes.every(row => row.status === 'correct'),
    usage: broker.usage, budgetAccounting: broker.accounting, reportedModelVersions: [...broker.modelVersions] };
}

function markdown(report) {
  if (report.mode === 'gemini-owner-consolidated') return ['# Test 11 consolidated owner verification', '',
    `HTTP dispatches: ${report.usage.requests}. Provider or budget stop: ${report.usage.stopReason ?? 'none'}. Complete: ${report.complete}.`, '',
    '| Case | Arm | Initial outcome | Final outcome |', '| --- | --- | --- | --- |',
    ...report.outcomes.map(row => `| ${row.caseId} | ${row.arm} | ${row.initialStatus} | ${row.status} |`), '',
    'The JSON report retains each phase and its sanitized diagnostics.', ''].join('\n');
  const table = (name, summary) => [
    `## ${name}`, '',
    '| Arm | Attempted / scheduled | Correct | HTTP requests | Input tokens | Output tokens | Estimated USD per correct answer |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...Object.entries(summary).map(([arm, row]) => `| ${arm} | ${row.attempted} / ${row.scheduled} | ${row.correct} | ${row.requests} | ${row.reportedInputTokens ?? '—'} | ${row.reportedOutputTokens ?? '—'} | ${row.estimatedCostPerCorrectUSD?.toFixed(6) ?? '—'} |`),
    ''
  ];
  return ['# Test 11C owner-run Gemini pilot', '',
    `Model: ${report.settings.model}, Gemini Developer API ${report.settings.apiVersion}. HTTP dispatches: ${report.usage.requests}.`,
    `Engine planning profile: ${report.planningProfile}.`,
    `Scheduled cases: ${report.plannedCases.length}. Cases attempted by every scheduled arm: ${report.matchedCaseIds.length}.`,
    `Provider or budget stop: ${report.usage.stopReason ?? 'none'}.`, '',
    ...table('Matched attempted cases', report.matched), ...table('All scheduled cases', report.summary),
    'The JSON report includes workload IDs, fixture hashes, runtime versions, per-arm outcomes, per-dispatch usage, and timing. Each workload and arm has one repetition.',
    'Missing provider usage remains unknown. Cost estimates use the dated standard paid rate card when available.', ''].join('\n');
}

const budgetFlags = {
  'max-requests': ['maxRequests', 1, 500], 'max-input-tokens': ['maxEstimatedInputTokens', 1, 600_000],
  'max-output-tokens': ['maxOutputTokens', 1, 100_000], 'max-output-per-request': ['maxOutputPerRequest', 1, 2048],
  'max-langchain-turns': ['maxLangchainTurns', 1, 15], 'max-run-bytes': ['maxRunBytes', 1, 3 * 1024 * 1024],
  'request-timeout-ms': ['requestTimeoutMs', 1, 1_800_000],
  'engine-planning-timeout-ms': ['enginePlanningTimeoutMs', 1, 1_800_000],
  'engine-execution-timeout-ms': ['engineExecutionTimeoutMs', 1, 1_800_000],
  'engine-total-timeout-ms': ['engineTotalTimeoutMs', 1, 1_800_000],
  'run-timeout-ms': ['runTimeoutMs', 1, 1_800_000]
};

async function main() {
  const { values } = parseArgs({ options: { plan: { type: 'boolean' }, live: { type: 'boolean' }, output: { type: 'string' },
    consolidated: { type: 'boolean' },
    baseline: { type: 'string', default: 'release/test-11b-offline-final.json' }, model: { type: 'string' },
    workloads: { type: 'string', default: 'nested-leaf' }, target: { type: 'string', multiple: true },
    'planning-profile': { type: 'string', default: 'single-attempt' },
    'langchain-python': { type: 'string' }, 'llamaindex-python': { type: 'string' },
    ...Object.fromEntries(Object.keys(budgetFlags).map(flag => [flag, { type: 'string' }])) } });
  if (Boolean(values.plan) === Boolean(values.live)) throw new Error('Select --plan or --live.');
  const model = values.model ?? process.env.GEMINI_MODEL ?? pilotModel;
  const settings = modelSettings(model);
  const budget = { ...pilotBudget, ...(values.consolidated && consolidatedCaps) };
  for (const [flag, [key, minimum, maximum]] of Object.entries(budgetFlags)) {
    if (values[flag] === undefined) continue;
    const value = Number(values[flag]);
    if (!/^\d+$/.test(values[flag]) || !Number.isInteger(value) || value < minimum || value > maximum) {
      throw new Error(`--${flag} must be an integer from ${minimum} to ${maximum}.`);
    }
    budget[key] = value;
  }
  if (budget.maxOutputPerRequest > budget.maxOutputTokens) throw new Error('The per-request output cap must fit the run output budget.');
  if (values.live && (process.env.EJE_RUN_LIVE !== '1' || !values.output?.endsWith('.json') ||
      !process.env.GEMINI_API_KEY?.trim())) {
    throw new Error('Live mode requires EJE_RUN_LIVE=1, GEMINI_API_KEY, and --output=<new report>.json.');
  }
  const baseline = JSON.parse(await readFile(values.baseline, 'utf8'));
  const planningProfile = values['planning-profile'];
  let options;
  let preview;
  if (values.consolidated) {
    if (values.target || values.workloads !== 'nested-leaf' || planningProfile !== 'single-attempt') {
      throw new Error('Consolidated verification uses fixed targets and manages its own planning profiles.');
    }
    const planned = consolidatedPlan(baseline, budget);
    preview = { mode: 'gemini-owner-consolidated', singleAttempt: planned.single, boundedCorrection: planned.correction,
      phases: Object.fromEntries(Object.entries(planned.groups).map(([name, groups]) => [name, frozenCases(groups)])) };
  } else {
    const groups = selectPilotTargets(freezePilot(baseline, values.workloads === 'all' ? null : values.workloads.split(',')), values.target);
    options = { groups, planningProfile };
    preview = { planningProfile, enginePlanning: enginePlanningSettings(budget, planningProfile, groups), cases: frozenCases(groups) };
  }
  if (values.plan) {
    console.log(JSON.stringify({ settings, budget, ...preview, inputEstimateMethod, requestsSent: 0 }, null, 2));
    return;
  }
  const executables = Object.fromEntries(engines.map(arm => [arm, values[`${arm}-python`] ?? interpreter(arm)]));
  const textPath = values.output.replace(/\.json$/, '.md');
  const existing = await stat(textPath).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) throw new Error('Choose a new JSON and Markdown report path.');
  await mkdir(dirname(resolve(values.output)), { recursive: true });
  const json = await open(values.output, 'wx');
  try {
    const text = await open(textPath, 'wx');
    try {
      const runner = values.consolidated ? runConsolidatedPilot : runPilot;
      const report = await runner({ baseline, ...options, budget, model, executables,
        apiKey: process.env.GEMINI_API_KEY.trim(), fetchImpl: fetch });
      await json.writeFile(JSON.stringify(report, null, 2) + '\n');
      await text.writeFile(markdown(report));
      if (values.consolidated) {
        console.log(JSON.stringify({ output: values.output, dispatches: report.usage.requests,
          complete: report.complete, outcomes: report.outcomes }, null, 2));
        if (!report.complete) process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify({ output: values.output, dispatches: report.usage.requests,
        matchedCases: report.matchedCaseIds.length, outcomes: report.summary }, null, 2));
      if (report.matchedCaseIds.length !== report.plannedCases.length ||
          Object.values(report.summary).some(arm => arm.correct !== arm.scheduled)) process.exitCode = 1;
    } finally { await text.close(); }
  } finally { await json.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.code === 'EEXIST' ? 'Choose a new JSON and Markdown report path.' : error.message); process.exitCode = 1; });
}

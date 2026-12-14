import { strictEqual } from 'node:assert';
import { pathToFileURL } from 'node:url';
import { createJsonQueryClient } from 'enterprise-json-engine/server';
import { livePlanningLimits, startLiveDiagnostics } from './planning-diagnostics.js';

const timeZone = 'Asia/Kolkata';
const referenceDate = '2026-12-01T00:00:00+05:30';
const dataset = 'msme-applications';
const timezoneDataset = 'msme-midnight-probes';
const rows = [
  [1, '2026-11-15', 500000, 'Approved'],
  [2, '2026-10-10', 300000, 'Rejected'],
  [3, '2026-09-05', 800000, 'Approved'],
  [4, '2026-08-20', 400000, 'Pending'],
  [5, '2026-07-12', 250000, 'Approved'],
  [6, '2026-06-01', 600000, 'Approved'],
  [7, '2026-04-01', 700000, 'Approved'],
  [8, '2026-03-15', 200000, 'Approved'],
  [9, '2025-08-10', 900000, 'Approved'],
  [10, '2024-05-20', 1000000, 'Approved']
].map(([id, applicationDate, loanAmount, status]) => ({ id, applicationDate, loanAmount, status }));

const midnightRows = [
  '2026-11-14T18:29:59.999Z', // Immediately before November 15 in Kolkata.
  '2026-11-14T18:30:00.000Z', // Exactly at the inclusive start.
  '2026-11-15T18:29:59.999Z', // Immediately before the exclusive end.
  '2026-11-15T18:30:00.000Z'  // Exactly at the exclusive end.
].map((applicationDate, index) => ({ applicationDate, loanAmount: 10 ** index }));

const policy = { dateField: 'applicationDate', timeZone, fiscalYearStartMonth: 4,
  defaultWindowMonths: 6, maxWindowMonths: 24 };
const dayWindow = ['2026-11-15', '2026-11-16'];
const customWindow = ['2026-07-01', '2026-10-01'];
const defaultWindow = ['2026-06-01', '2026-12-01'];
const nativeDate = new Intl.DateTimeFormat('en', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const inRange = ([start, end], data = rows) => data.filter(({ applicationDate }) => {
  if (applicationDate.length === 10) return applicationDate >= start && applicationDate < end;
  const parts = Object.fromEntries(nativeDate.formatToParts(new Date(applicationDate))
    .map(({ type, value }) => [type, value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return date >= start && date < end;
});
const total = data => data.reduce((sum, row) => sum + row.loanAmount, 0);

const count = { op: 'count' };
const sum = { op: 'sum', field: 'loanAmount' };
const approved = { op: 'filter', field: 'status', operator: 'eq', value: 'Approved' };
const bindWindow = { op: 'filter', field: 'applicationDate', operator: 'dateRange', parameter: 'window' };
const cacheQuestion = 'How many applications have an application date within the supplied window? Use the window parameter.';
const scenarios = [
  { name: '1. Last three months', scope: 'dateRange', question: 'How many applications were received in the last three months?',
    expected: inRange(['2026-09-01', '2026-12-01']).length, stages: [count] },
  { name: '2. Last six months approved total', scope: 'dateRange', question: 'What is the total loan amount for approved applications in the last six months?',
    expected: total(inRange(defaultWindow).filter(row => row.status === 'Approved')), stages: [approved, sum] },
  { name: '3. Custom date range', scope: 'dateRange', parameters: { dateRange: customWindow },
    question: 'What is the total loan amount within the authorized custom date range?',
    expected: total(inRange(customWindow)), stages: [sum] },
  { name: '4. Indian financial year', scope: 'dateRange', question: 'How many applications were received this financial year?',
    expected: inRange(['2026-04-01', '2026-12-01']).length, stages: [count] },
  { name: '5. Default six-month restriction', question: 'How many applications are available?',
    expected: inRange(defaultWindow).length, stages: [count] },
  { name: '6. Reject 36 months', scope: 'dateRange', question: 'How many applications were received in the last 36 months?',
    rejection: 'DATE_RANGE_EXCEEDED' },
  { name: '7. Reject full history', scope: 'fullHistory',
    question: 'How many applications were received across the full history?', rejection: 'ACCESS_DENIED' },
  ...[['2026-09-01', '2026-12-01'], ['2026-06-01', '2026-08-01']].map((window, index) => ({
    name: `8. Parameterized cache (${index === 0 ? 'cold' : 'warm'})`, question: cacheQuestion,
    parameters: { window }, expected: inRange(window, inRange(defaultWindow)).length,
    stages: [bindWindow, count], cache: index === 0 ? null : 'parameterized'
  })),
  { name: '9. Inclusive start, exclusive end', scope: 'dateRange', parameters: { dateRange: ['2026-06-01', '2026-07-12'] },
    question: 'What is the total loan amount for applications in the authorized date range?',
    expected: total(inRange(['2026-06-01', '2026-07-12'])), stages: [sum] },
  { name: '10. Kolkata midnight', dataset: timezoneDataset, scope: 'dateRange', parameters: { dateRange: dayWindow },
    question: 'What is the total loan amount for applications on the selected business day?',
    expected: total(inRange(dayWindow, midnightRows)), stages: [{ ...bindWindow, parameter: 'dateRange' }, sum] }
];

async function run(client, mode, live = false) {
  const report = [];
  client.registerDataset({ id: dataset, data: rows, complete: true, policy });
  client.registerDataset({ id: timezoneDataset, data: midnightRows, complete: true, policy });
  for (const { name, expected, rejection, cache, stages, ...request } of scenarios) {
    const start = performance.now();
    const before = client.getTelemetry();
    const diagnostics = live && startLiveDiagnostics(client);
    let result;
    let error;
    try {
      result = await client.ask({ dataset, ...request });
    } catch (failure) {
      error = failure;
    }
    const after = client.getTelemetry();
    const metrics = result?.metrics ?? error?.planning;
    const plannerCalls = (after.plannerCalls ?? 0) - (before.plannerCalls ?? 0);
    const httpAttempts = (after.providerAttempts ?? 0) - (before.providerAttempts ?? 0);
    const checks = [];
    const check = (actual, wanted, label) => {
      if (actual !== wanted) checks.push(label);
    };
    if (rejection) {
      check(error?.code, rejection, 'policy error code');
      check(plannerCalls, 0, 'pre-planning rejection');
      check(httpAttempts, 0, 'pre-HTTP rejection');
    } else {
      check(error, undefined, 'query completion');
      check(result?.value, expected, 'result accuracy');
      if (cache !== undefined) {
        check(metrics?.cacheType, cache, 'cache type');
        check(result?.cached, cache !== null, 'cache hit');
        check(cache === null ? plannerCalls > 0 : plannerCalls === 0, true, 'cache planner calls');
        check(cache === null ? httpAttempts > 0 : httpAttempts === 0, true, 'cache HTTP attempts');
      }
    }
    if (checks.length && diagnostics) console.error(name, JSON.stringify(diagnostics(error)));
    report.push({ scenario: name, accuracy: checks.length ? 'FAIL' : 'PASS',
      expected: rejection ?? expected, actual: error?.code ?? (!checks.length ? result?.value : null),
      policyRejected: ['ACCESS_DENIED', 'DATE_RANGE_EXCEEDED'].includes(error?.code),
      cacheHit: result?.cached ?? false, cacheType: metrics?.cacheType ?? null, plannerCalls, httpAttempts,
      inputTokens: metrics?.inputTokens ?? null, outputTokens: metrics?.outputTokens ?? null,
      estimatedInputTokens: metrics?.estimatedInputTokens ?? null,
      latencyMs: Number((performance.now() - start).toFixed(2)),
      diagnostics: [...checks, ...(error?.planning?.validationDiagnostics ?? []).map(item => JSON.stringify(item)),
        ...(error?.planning?.providerStatuses ?? []).filter(Number.isInteger).map(status => `HTTP ${status}`),
        ...(error?.planning?.providerFailureCodes ?? []).filter(Boolean)].join(', ') });
  }
  console.log(`${mode} historical verification (${referenceDate}, ${timeZone})`);
  console.table(report);
  strictEqual(report.filter(row => row.accuracy === 'PASS').length, report.length, 'Historical checks passed');
  return report;
}

const settings = { referenceClock: () => Date.parse(referenceDate), ...livePlanningLimits, maxRetries: 0, telemetry: true };

export async function runDeterministic() {
  return run(createJsonQueryClient({ ...settings, provider: 'gemini', model: 'synthetic', apiKey: 'synthetic',
    fetchImpl: async (_url, { body }) => {
      const prompt = JSON.parse(body).contents[0].parts[0].text;
      const scenario = scenarios.find(item => prompt.includes(item.question));
      const plan = { version: 2, pipeline: scenario?.stages ?? [count] };
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 } });
    }
  }), 'Deterministic (mock Gemini transport and token counts)');
}

// Explicit opt-in by the caller. Running this file directly always uses the mock transport.
export async function runLiveGemini({ model, apiKey }) {
  if (!model || !apiKey) throw new Error('Live Gemini requires an explicit model and API key');
  return run(createJsonQueryClient({ ...settings, provider: 'gemini', model, apiKey }), 'Live Gemini', true);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runDeterministic();
}

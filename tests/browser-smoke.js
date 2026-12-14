import { executePlan } from 'enterprise-json-engine';
import { createBrowserQueryClient, executeInWorker } from 'enterprise-json-engine/browser';

const plan = { version: 2, pipeline: [{ op: 'sum', field: 'amount' }] };
try {
  const rows = [{ amount: '0.10' }, { amount: '0.20' }];
  const client = createBrowserQueryClient({ decimalScale: 2, llm: async () => JSON.stringify(plan) });
  if ((await client.ask(rows, 'total')).value !== '0.30') throw new Error('Browser planning failed');
  if (executePlan(rows, plan, { decimalScale: 2 }) !== '0.30') throw new Error('Local execution failed');
  if (await executeInWorker(rows, plan, { decimalScale: 2 }) !== '0.30') throw new Error('Worker execution failed');
  const historicalPlan = { version: 2, pipeline: [
    { op: 'filter', operator: 'dateRange', field: 'date', parameter: 'day' },
    { op: 'sum', field: 'amount' }
  ] };
  const historicalRows = [
    { date: '2026-11-15T00:00:00+05:30', amount: 10 },
    { date: '2026-11-15T18:29:59.999Z', amount: 100 },
    { date: '2026-11-15T18:30:00Z', amount: 1000 }
  ];
  const day = ['2026-11-15', '2026-11-16'];
  const historical = createBrowserQueryClient({
    referenceClock: () => Date.parse('2026-12-01T00:00:00+05:30'),
    llm: async (_prompt, _report, context) => {
      if (context.historicalScope?.timeZone !== 'Asia/Kolkata') throw new Error('Missing planner history');
      return JSON.stringify(historicalPlan);
    }
  });
  historical.registerDataset({ id: 'events', data: historicalRows, complete: true, policy: { dateField: 'date' } });
  const result = await historical.ask({ dataset: 'events', question: 'Total on selected business day',
    scope: 'dateRange', parameters: { day, dateRange: day } });
  if (result.value !== 110) throw new Error('Browser historical scope failed');
  const worker = await executeInWorker(historicalRows, historicalPlan, { timeZone: 'Asia/Kolkata', parameters: { day } });
  if (worker !== 110) throw new Error('Worker timezone failed');
  const proxy = createBrowserQueryClient({ plannerEndpoint: '/planner', plannerDatasetId: 'smoke' });
  if ((await proxy.ask([1, 2], 'count')).value !== 2) throw new Error('Authenticated planner failed');
  const clarification = await proxy.ask([1, 2], 'Choose a metric').then(() => null, error => error.code);
  if (clarification !== 'QUERY_CLARIFICATION_REQUIRED' || proxy.cacheSize !== 0) throw new Error('Planner clarification failed');
  const mismatch = await client.ask(rows, 'Select privateTag').then(() => null, error => error.code);
  if (mismatch !== 'QUERY_INTENT_MISMATCH') throw new Error('Browser accepted an unrelated plan');
  const indexedRows = [{ details: { labels: ['first', 'other'] } }, { details: { labels: ['second'] } }];
  const indexedQuestion = 'In the first row in input order, what is the first label in details.labels?';
  const indexedPlan = { op: 'get', path: 'data[0].details.labels[0]' };
  let indexedReply = { ...indexedPlan, path: 'data[1].details.labels[0]' };
  const lookup = createBrowserQueryClient({ llm: async () => JSON.stringify(indexedReply) });
  const rowMismatch = await lookup.ask(indexedRows, indexedQuestion).then(() => null, error => error.code);
  if (rowMismatch !== 'QUERY_INTENT_MISMATCH' || lookup.cacheSize !== 0) throw new Error('Browser accepted the wrong row');
  indexedReply = indexedPlan;
  if ((await lookup.ask(indexedRows, indexedQuestion)).value !== 'first' ||
      await executeInWorker(indexedRows, indexedPlan) !== 'first') throw new Error('Browser or worker lookup failed');
  const workerCode = await executeInWorker(rows, { outcome: 'cannot_answer' }).then(() => null, error => error.code);
  if (workerCode !== 'INVALID_QUERY_PLAN') throw new Error('Worker accepted a refusal');
  const count = { op: 'count', path: 'data' };
  const codes = await Promise.all([
    Promise.resolve().then(() => executePlan(['éxy'], count, { maxDatasetBytes: 7 })),
    executeInWorker(['éxy'], count, { maxDatasetBytes: 7 }),
    executeInWorker([1, 2, 3], count, { maxBrowserRows: 2, maxDatasetRows: 3 })
  ].map(result => result.then(() => null, error => error.code)));
  if (codes.some(code => code !== 'DATASET_LIMIT_EXCEEDED')) throw new Error('Bundled resource limit failed');
  const directWorker = new Worker('/worker.js', { type: 'module' });
  try {
    const reply = new Promise((resolve, reject) => {
      directWorker.onmessage = ({ data }) => resolve(data);
      directWorker.onerror = reject;
    });
    directWorker.postMessage({ data: Array(10_001).fill(1), plan: count });
    if ((await reply).code !== 'DATASET_LIMIT_EXCEEDED') throw new Error('Worker entry did not enforce the default row cap');
  } finally { directWorker.terminate(); }
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let lease = new AbortController();
  let revision = 1;
  let calls = 0;
  const managed = createBrowserQueryClient({ llm: async () => {
    if (++calls === 1) {
      started.resolve();
      await release.promise;
    }
    return JSON.stringify({ op: 'count', path: 'data' });
  } });
  managed.registerDataset({ id: 'revocable', data: [1, 2], authorizationState: () => ({ revision, signal: lease.signal }) });
  const ask = () => managed.ask({ dataset: 'revocable', question: 'count' });
  const pending = ask().then(() => null, error => error.code);
  await started.promise;
  lease.abort();
  if (await pending !== 'ACCESS_DENIED' || managed.cacheSize !== 0) throw new Error('Browser revocation failed');
  release.resolve();
  lease = new AbortController();
  revision++;
  if ((await ask()).value !== 2 || calls !== 2) throw new Error('Browser replanning failed');
  document.body.textContent = 'BROWSER_SMOKE_PASSED';
} catch (error) {
  document.body.textContent = 'BROWSER_SMOKE_FAILED ' + error.message;
}

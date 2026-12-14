import assert from 'node:assert/strict';
import { createJsonQueryClient } from '../../src/server/index.js';
import { applicants, cases } from './advanced-cases.js';
import { livePlanningLimits, startLiveDiagnostics } from './planning-diagnostics.js';

if (process.env.EJE_RUN_LIVE !== '1' || !process.env.GEMINI_MODEL || !process.env.GEMINI_API_KEY) {
  console.log('Skipped advanced live Gemini queries. Set EJE_RUN_LIVE=1, GEMINI_MODEL and GEMINI_API_KEY to opt in.');
  process.exit(0);
}

const client = createJsonQueryClient({
  provider: 'gemini',
  model: process.env.GEMINI_MODEL,
  apiKey: process.env.GEMINI_API_KEY,
  maxRetries: 0,
  telemetry: true,
  ...livePlanningLimits
});
client.registerDataset({ id: 'msme-applicants', data: applicants, complete: true });

const report = [];
async function run(test, phase) {
  let result;
  let planning;
  const row = { operation: test.name, run: phase };
  const diagnostics = startLiveDiagnostics(client);
  try {
    result = await client.ask({ dataset: 'msme-applicants', question: test.question });
    assert.deepEqual(test.normalize(result.value), test.expected);
    if (phase === 'Repeated') {
      assert.equal(result.cached, true);
      assert.equal(result.metrics.cacheType, 'exact');
      assert.equal(result.metrics.plannerCalls, 0);
      assert.equal(result.metrics.httpAttempts, 0);
      assert.equal(result.metrics.deduplicated, false);
    } else {
      assert.equal(result.cached, false);
      assert.equal(result.metrics.deduplicated, false);
      assert.ok(result.metrics.httpAttempts > 0);
    }
    row.outcome = 'PASS';
    return true;
  } catch (error) {
    planning = error.planning;
    row.outcome = 'FAIL';
    const failure = diagnostics(error);
    row.error = failure.errorCode;
    console.error(test.name, phase, JSON.stringify(failure));
    Object.assign(row, { plannerCalls: failure.plannerCalls, httpAttempts: failure.httpAttempts, latencyMs: failure.elapsedMs });
    return false;
  } finally {
    const metrics = result?.metrics ?? planning;
    Object.assign(row, {
      cached: result?.cached,
      cacheType: metrics?.cacheType,
      deduplicated: metrics?.deduplicated,
      plannerCalls: row.plannerCalls ?? metrics?.plannerCalls,
      httpAttempts: row.httpAttempts ?? metrics?.httpAttempts,
      inputTokens: metrics?.inputTokens,
      outputTokens: metrics?.outputTokens,
      latencyMs: row.latencyMs ?? (result && Number(result.metrics.elapsedMs.toFixed(2)))
    });
    report.push(row);
  }
}

for (const test of cases) {
  if (await run(test, 'Cold')) await run(test, 'Repeated');
  else report.push({ operation: test.name, run: 'Repeated', outcome: 'SKIP', error: 'Cold run failed' });
}

console.table(report);
const passed = report.filter(row => row.outcome === 'PASS').length;
const failed = report.filter(row => row.outcome === 'FAIL').length;
const skipped = report.length - passed - failed;
const cacheHits = report.filter(row => row.outcome === 'PASS' && row.cached === true).length;
const total = key => report.reduce((sum, row) => sum + (row[key] ?? 0), 0);
console.log(`Passed ${passed}, failed ${failed}, skipped ${skipped}, verified cache hits ${cacheHits}`);
console.log(`Recorded planner calls ${total('plannerCalls')}, started HTTP attempts ${total('httpAttempts')}`);
if (failed) process.exitCode = 1;

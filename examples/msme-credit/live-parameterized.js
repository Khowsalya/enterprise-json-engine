
import { createJsonQueryClient } from '../../src/server/index.js';
import assert from 'node:assert/strict';
import { livePlanningLimits, startLiveDiagnostics } from './planning-diagnostics.js';

const applicants = [
  { id: 1, cibilScore: 750 },
  { id: 2, cibilScore: 620 },
  { id: 3, cibilScore: 780 },
  { id: 4, cibilScore: 690 },
  { id: 5, cibilScore: 710 }
];

const client = createJsonQueryClient({
  provider: 'gemini',
  model: process.env.GEMINI_MODEL,
  apiKey: process.env.GEMINI_API_KEY,
  maxRetries: 0,
  telemetry: true,
  ...livePlanningLimits
});


const question = 'How many applicants have a cibilScore below the threshold provided?';

const tests = [
  { threshold: 650, expected: 1 },
  { threshold: 700, expected: 2 },
  { threshold: 750, expected: 3 },
  { threshold: 800, expected: 5 }
];

const report = [];

for (const test of tests) {
  const diagnostics = startLiveDiagnostics(client);
  try {
    const result = await client.ask(
      applicants,
      question,
      {
        parameters: {
          threshold: test.threshold
        }
      }
    );

    assert.equal(result.value, test.expected);

    report.push({
      threshold: test.threshold,
      expected: test.expected,
      actual: result.value,
      accuracy: 'PASS',
      cached: result.cached,
      cacheType: result.metrics.cacheType,
      aiCalls: result.metrics.plannerCalls,
      inputTokens: result.metrics.inputTokens,
      outputTokens: result.metrics.outputTokens,
      latencyMs: Number(
        result.metrics.elapsedMs.toFixed(2)
      )
    });

    if (test.threshold === 650) {
      console.log('Generated plan:');
      console.log(
        JSON.stringify(result.plan, null, 2)
      );
    }

  } catch (error) {
    const failure = diagnostics(error);
    report.push({
      threshold: test.threshold,
      accuracy: 'FAIL',
      ...failure,
      inputTokens: error.planning?.inputTokens,
      outputTokens: error.planning?.outputTokens,
      rejectionStages: error.planning?.rejections.join(', ')
    });
  }
}

console.table(report);

const passed = report.filter(
  row => row.accuracy === 'PASS'
).length;

const aiCalls = report.reduce(
  (total, row) => total + (row.aiCalls ?? row.plannerCalls ?? 0),
  0
);

console.log(`Accuracy: ${passed}/${tests.length}`);
console.log(`Recorded AI planning calls: ${aiCalls}`);

if (passed !== tests.length) {
  process.exitCode = 1;
}


import { createJsonQueryClient } from '../../src/server/index.js';
import assert from 'node:assert/strict';
import { livePlanningLimits, startLiveDiagnostics } from './planning-diagnostics.js';

const applicants = [
  { id: 1, loanAmount: 500000 },
  { id: 2, loanAmount: 300000 },
  { id: 3, loanAmount: 800000 },
  { id: 4, loanAmount: 400000 },
  { id: 5, loanAmount: 250000 }
];

const client = createJsonQueryClient({
  provider: 'gemini',
  model: process.env.GEMINI_MODEL,
  apiKey: process.env.GEMINI_API_KEY,
  maxRetries: 0,
  telemetry: true,
  ...livePlanningLimits
});

client.registerDataset({
  id: 'msme-applicants',
  data: applicants,
  complete: true
});

const question = 'What is the total loan amount?';

const report = [];

async function runTest(stage, expected) {
  const diagnostics = startLiveDiagnostics(client);
  try {
    const result = await client.ask({
      dataset: 'msme-applicants',
      question
    });

    assert.equal(result.value, expected);

    report.push({
      stage,
      expected,
      actual: result.value,
      accuracy: 'PASS',
      cached: result.cached,
      cacheType: result.metrics.cacheType,
      aiCalls: result.metrics.plannerCalls,
      latencyMs: Number(
        result.metrics.elapsedMs.toFixed(2)
      )
    });

  } catch (error) {
    report.push({
      stage,
      expected,
      accuracy: 'FAIL',
      ...diagnostics(error)
    });
  }
}

// Test 1: Initial query
await runTest('Initial query', 2250000);

// Test 2: Repeat the same query
await runTest('Repeated query', 2250000);

// Test 3: Add a new applicant
applicants.push({
  id: 6,
  loanAmount: 500000
});

client.updateDataset(
  'msme-applicants',
  applicants
);

await runTest('After insertion', 2750000);

// Test 4: Update an existing loan amount
applicants[0].loanAmount = 600000;

client.updateDataset(
  'msme-applicants',
  applicants
);

await runTest('After update', 2850000);

// Test 5: Delete an applicant
const remaining = applicants.filter(
  applicant => applicant.id !== 2
);

client.updateDataset(
  'msme-applicants',
  remaining
);

await runTest('After deletion', 2550000);

// Test 6: Explicitly clear the cache
client.clearCache();

await runTest('After cache clear', 2550000);

// Display results
console.table(report);

const passed = report.filter(
  row => row.accuracy === 'PASS'
).length;

console.log(`Accuracy: ${passed}/${report.length}`);

if (passed !== report.length) {
  process.exitCode = 1;
}

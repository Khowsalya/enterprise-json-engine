
import { createJsonQueryClient } from '../../src/server/index.js';
import assert from 'node:assert/strict';
import { livePlanningLimits, startLiveDiagnostics } from './planning-diagnostics.js';

// 1. Synthetic MSME dataset
const applicants = [
  {
    id: 1,
    businessType: 'Manufacturing',
    turnover: 2500000,
    loanAmount: 500000,
    cibilScore: 750,
    status: 'Approved'
  },
  {
    id: 2,
    businessType: 'Retail',
    turnover: 1200000,
    loanAmount: 300000,
    cibilScore: 620,
    status: 'Rejected'
  },
  {
    id: 3,
    businessType: 'Manufacturing',
    turnover: 4000000,
    loanAmount: 800000,
    cibilScore: 780,
    status: 'Approved'
  },
  {
    id: 4,
    businessType: 'Services',
    turnover: 1800000,
    loanAmount: 400000,
    cibilScore: 690,
    status: 'Pending'
  },
  {
    id: 5,
    businessType: 'Retail',
    turnover: 1500000,
    loanAmount: 250000,
    cibilScore: 710,
    status: 'Approved'
  }
];

// 2. Configure the query engine
const client = createJsonQueryClient({
  provider: 'gemini',
  model: process.env.GEMINI_MODEL,
  apiKey: process.env.GEMINI_API_KEY,
  maxRetries: 0,
  telemetry: true,
  ...livePlanningLimits
});

// 3. Register the dataset
client.registerDataset({
  id: 'msme-applicants',
  data: applicants,
  complete: true
});

// 4. Questions with known correct answers
const tests = [
  {
    question: 'Count all loan applicants.',
    expected: 5
  },
  {
    question: 'What is the total loan amount?',
    expected: 2250000
  },
  {
    question: 'What is the average cibilScore?',
    expected: 710
  },
  {
    question: 'Count applicants with cibilScore below 650.',
    expected: 1
  },
  {
    question: 'What is the sum of loanAmount where status is Approved?',
    expected: 1550000
  }
];

const report = [];

// 5. Test cold and cached queries
for (const test of tests) {
  for (const run of ['Cold', 'Repeated']) {
    const diagnostics = startLiveDiagnostics(client);
    try {
      const result = await client.ask({
        dataset: 'msme-applicants',
        question: test.question
      });

      assert.equal(result.value, test.expected);

      report.push({
        question: test.question,
        run,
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

    } catch (error) {
      report.push({
        question: test.question,
        run,
        accuracy: 'FAIL',
        ...diagnostics(error)
      });
    }
  }
}

// 6. Display the benchmark results
console.table(report);

const passed = report.filter(
  row => row.accuracy === 'PASS'
).length;

console.log(`Accuracy: ${passed}/${report.length}`);
console.log(
  `Accuracy percentage: ${(passed / report.length * 100).toFixed(2)}%`
);

if (passed !== report.length) {
  process.exitCode = 1;
}

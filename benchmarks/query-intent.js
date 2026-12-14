import { performance } from 'node:perf_hooks';
import { recognizeIntent, validateIntent, queryRequirements } from '../src/core/query-intent.js';

// Isolate the added local work from hashing, planning transport and row execution.
// Two validations model a cold candidate and its caller's execution check.
const parameters = { floor: 18 };
const requirements = { operation: 'sum', fields: ['amount'], bindings: [
  { field: 'amount', operator: 'gt', parameter: 'floor' }
] };
const plan = { version: 2, pipeline: [{ op: 'filter', ...requirements.bindings[0] }, { op: 'sum', field: 'amount' }] };
for (const width of [8, 64, 256]) {
  const properties = Object.fromEntries(Array.from({ length: width }, (_, index) =>
    [index === 0 ? 'amount' : 'field' + index, { type: 'number' }]));
  const schema = { type: 'array', items: { type: 'object', properties } };
  for (const checks of [1, 2]) {
    const run = () => {
      const intent = recognizeIntent('Sum amount', schema, {}, queryRequirements(requirements), parameters);
      for (let i = 0; i < checks; i++) validateIntent(plan, intent);
    };
    for (let i = 0; i < 2000; i++) run();
    const samples = [];
    for (let i = 0; i < 101; i++) {
      const start = performance.now();
      for (let j = 0; j < 100; j++) run();
      samples.push((performance.now() - start) * 10); // microseconds per operation within a batch
    }
    samples.sort((a, b) => a - b);
    console.log(JSON.stringify({ width, checks, batchSize: 100, batches: samples.length,
      p50Microseconds: +samples[50].toFixed(2), p95Microseconds: +samples[95].toFixed(2) }));
  }
}

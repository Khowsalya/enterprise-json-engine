import { recognizeIntent, validateIntent } from '../src/core/query-intent.js';

const scalar = { type: 'string' };
const nested = { type: 'object', properties: { labels: { type: 'array', items: scalar } } };
const schema = { type: 'array', items: { type: 'object', properties: { key: scalar, details: nested } } };
const get = { op: 'get', path: 'data[0].details.labels[0]' };
const parameters = { key: 'example' };
const cases = [
  ['first-element', 'In the first record in input order, what is the first label in details.labels?', get],
  ['bound-first-element', 'In the first record in input order where key equals the supplied key, what is the first label in details.labels?',
    { version: 2, pipeline: [{ op: 'filter', field: 'key', operator: 'eq', parameter: 'key' }, get] }],
  ['all-rows-control', 'Return the key of every row', { version: 2, pipeline: [{ op: 'select', fields: ['key'] }] }]
];
const batchSize = 500;
const batches = 101;
const warmup = 5000;

for (const [workload, question, plan] of cases) {
  for (const checks of [1, 2]) {
    const run = () => {
      const intent = recognizeIntent(question, schema, {}, undefined, parameters);
      for (let n = 0; n < checks; n++) validateIntent(plan, intent);
    };
    for (let n = 0; n < warmup; n++) run();
    const samples = [];
    for (let batch = 0; batch < batches; batch++) {
      const start = performance.now();
      for (let n = 0; n < batchSize; n++) run();
      samples.push((performance.now() - start) * 1000 / batchSize);
    }
    samples.sort((a, b) => a - b);
    console.log(JSON.stringify({ node: process.version, workload, checks, warmup, batchSize, batches,
      p50Microseconds: +samples[50].toFixed(3), p95Microseconds: +samples[95].toFixed(3) }));
  }
}

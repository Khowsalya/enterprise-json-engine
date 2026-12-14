import { PerformanceObserver } from 'node:perf_hooks';
import { project } from '../src/core/path.js';
import { schemaOf } from '../src/core/schema.js';
import { run } from '../src/core/plan.js';
import { createJsonQueryClient } from '../src/index.js';

const size = Number(process.env.EJE_PROFILE_ROWS ?? 1000000);
if (!Number.isSafeInteger(size) || size < 1) throw Error('Invalid record count');
const data = Array.from({ length: size }, (_, index) => ({ amount: index % 100, tenant: index % 2 }));
const limits = { maxDataNodes: size * 4 + 1, maxIntermediateRows: size,
  maxDatasetBytes: size * 50, maxDatasetRows: size };
const plan = { op: 'sum', field: 'amount', path: 'data' };
const client = createJsonQueryClient({ ...limits, llm: () => JSON.stringify(plan) });
const gc = [];
const observer = new PerformanceObserver(list => gc.push(...list.getEntries().map(item => item.duration)));
observer.observe({ entryTypes: ['gc'] });
const stats = values => {
  const sorted = values.toSorted((a,b) => a-b);
  return { p50: +sorted[Math.ceil(sorted.length * .5)-1].toFixed(3),
    p95: +sorted[Math.ceil(sorted.length * .95)-1].toFixed(3) };
};
const projected = project(data, limits);
client.registerDataset({ id: 'records', data });
await client.ask({ dataset: 'records', question: 'total' });
await client.ask(data, 'warm');
const tasks = [
  ['projection', () => project(data, limits)],
  ['authorizationProjection', () => project(data, { ...limits, deniedPaths: ['data[*].tenant'] })],
  ['rowFilteringAndClone', () => projected.filter(row => structuredClone(row).tenant === 1)],
  ['schemaOnly', () => schemaOf(projected, limits)],
  ['dataClone', () => structuredClone(projected)],
  ['planClone', () => structuredClone(plan)],
  ['executionOnly', () => run(projected, plan, limits)],
  ['rawCold', i => client.ask(data, 'cold ' + i)],
  ['rawExact', () => client.ask(data, 'warm')],
  ['registeredExact', () => client.ask({ dataset: 'records', question: 'total' })]
];
const results = new Map(tasks.map(([name]) => [name, []]));
for (let i = 0; i < 5; i++) {
  for (const [name, fn] of i % 2 ? tasks : tasks.toReversed()) {
    const start = performance.now();
    await fn(i);
    results.get(name).push(performance.now() - start);
    await new Promise(resolve => setImmediate(resolve));
  }
}
observer.disconnect();
console.log(JSON.stringify({ node: process.version, size, samples: 5, ms: Object.fromEntries(
  [...results].map(([name, values]) => [name, stats(values)])),
  gcEvents: gc.length, gcTotalMs: Math.round(gc.reduce((sum, duration) => sum + duration, 0)),
  memory: process.memoryUsage() }));
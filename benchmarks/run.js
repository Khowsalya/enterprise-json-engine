import { createJsonQueryClient, executePlan, getSchema } from '../src/index.js';

const plan = {
  version: 2,
  pipeline: [
    { op: 'filter', field: 'amount', operator: 'gte', parameter: 'floor' },
    { op: 'sum', field: 'amount' }
  ]
};
const statistics = samples => {
  const sorted = samples.toSorted((a, b) => a - b);
  const percentile = p => +sorted[Math.ceil(p * sorted.length) - 1].toFixed(3);
  return { p50: percentile(0.5), p95: percentile(0.95) };
};
async function measure(samples, callback) {
  const times = [];
  for (let index = 0; index < samples; index++) {
    const start = performance.now();
    await callback(index);
    times.push(performance.now() - start);
  }
  return statistics(times);
}

console.log(JSON.stringify({ node: process.version, platform: process.platform, kind: 'local and mocked' }));
for (const size of [100, 1000, 10000, 100000, 1000000]) {
  const data = Array.from({ length: size }, (_, index) => ({ amount: index % 100 }));
  const limits = { maxDataNodes: size * 3 + 1, maxIntermediateRows: size, maxDatasetBytes: size * 32 };
  const samples = size === 1000000 ? 3 : 7;
  let plannerCalls = 0;
  const llm = async () => { plannerCalls++; return JSON.stringify(plan); };
  const client = createJsonQueryClient({ ...limits, llm });
  const managed = createJsonQueryClient({ ...limits, llm, maxDatasetRows: size });
  const template = createJsonQueryClient({ ...limits, templates: new Map([['total', plan]]) });
  const query = floor => ({ parameters: { floor } });
  const expected = data.reduce((sum, row) => sum + row.amount, 0);
  const directMs = await measure(samples, () => data.reduce((sum, row) => sum + row.amount, 0));
  const schemaMs = await measure(samples, () => getSchema(data, limits));
  const executionMs = await measure(samples, () => executePlan(data, plan, { ...limits, ...query(0) }));
  const coldMs = await measure(samples, async index => {
    const result = await client.ask(data, 'cold ' + index, query(0));
    if (result.value !== expected) throw Error('Incorrect benchmark result');
  });
  managed.registerDataset({ id: 'rows', data });
  await managed.ask({ dataset: 'rows', question: 'total', ...query(0) });
  const exactMs = await measure(samples, () => client.ask(data, 'cold 0', query(0)));
  const registeredExactMs = await measure(samples, async () => {
    const result = await managed.ask({ dataset: 'rows', question: 'total', ...query(0) });
    if (result.value !== expected || result.metrics.cacheType !== 'exact') throw Error('Managed benchmark result mismatch');
  });
  const parameterMs = await measure(samples, async index => {
    const result = await client.ask(data, 'cold 0', query(index + 1));
    if (result.metrics.cacheType !== 'parameterized') throw Error('Expected parameterized cache hit');
  });
  const templateMs = await measure(samples, () => template.ask(data, 'total', query(0)));
  const before = plannerCalls;
  await Promise.all(Array.from({ length: size === 1000000 ? 2 : 4 }, () => client.ask(data, 'concurrent', query(0))));
  console.log(JSON.stringify({
    rows: size, samples, rawBytes: Buffer.byteLength(JSON.stringify(data)),
    schemaBytes: Buffer.byteLength(JSON.stringify(getSchema(data, limits))), directMs, schemaMs,
    executionMs, coldMs, exactMs, registeredExactMs, parameterMs, templateMs, deduplicatedPlannerCalls: plannerCalls - before,
    processRssBytes: process.memoryUsage.rss(), value: expected
  }));
}

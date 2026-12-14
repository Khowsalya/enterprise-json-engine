import { createProviderAdapter } from '../../src/adapter.js';
import { createCoreClient } from '../../src/core/client.js';
import { attachDatasets } from '../../src/core/dataset.js';
import { inheritedDeadline, queryDeadline } from '../../src/core/deadline.js';

export const levels = [2, 5, 10, 50, 100, 500, 1000];
export const liveLevels = levels.slice(0, 3);
export const totalQuestion = 'What is the sum of loanAmount across the visible applications?';
export const countQuestion = 'How many visible applications are there?';
export const floorQuestion = 'Sum loanAmount for visible applications where loanAmount is at least the named input floor.';
export const totalPlan = { version: 2, pipeline: [{ op: 'sum', field: 'loanAmount' }] };
export const countPlan = { version: 2, pipeline: [{ op: 'count' }] };
export const floorPlan = { version: 2, pipeline: [
  { op: 'filter', field: 'loanAmount', operator: 'gte', parameter: 'floor' }, ...totalPlan.pipeline
] };

export function msmeRows(offset = 0, size = 12) {
  return Array.from({ length: size }, (_, index) => ({
    loanAmount: offset + 5000 * (index + 1),
    sector: ['Retail', 'Manufacturing', 'Services'][index % 3]
  }));
}

export function expectedTotal(rows, floor = 0) {
  return rows.reduce((sum, { loanAmount }) => sum + (loanAmount >= floor ? loanAmount : 0), 0);
}

export function barrier(target) {
  const reached = Promise.withResolvers();
  let count = 0;
  return { arrive() { if (++count === target) reached.resolve(); }, reached: reached.promise,
    get count() { return count; }, get done() { return count >= target; } };
}

// Observe the first wait of each caller using the existing deadline injection seam.
// The same core, dataset facade, query deadlines and Gemini adapter still do the work.
export function observedClient(options, onWait, onResult) {
  const core = createCoreClient(options, createProviderAdapter);
  return attachDatasets({ ...core, get cacheSize() { return core.cacheSize; }, ask(data, question, overrides) {
    const limit = overrides[inheritedDeadline] ?? queryDeadline({ ...options, ...overrides });
    let waiting = false;
    const result = core.ask(data, question, { ...overrides, [inheritedDeadline]: {
      ...limit,
      wait(promise) {
        if (!waiting) {
          waiting = true;
          onWait(limit.signal);
        }
        return limit.wait(promise);
      }
    } });
    return onResult ? result.then(value => { onResult(); return value; }) : result;
  } }, options);
}

export function mockGeminiResponse(plan, usage = { promptTokenCount: 128, candidatesTokenCount: 24 }) {
  return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(plan) }] } }], usageMetadata: usage });
}

export function promptContext(body) {
  return JSON.parse(JSON.parse(body).contents[0].parts[0].text.split('\n')[1]);
}

export function mockGeminiOptions(fetchImpl, overrides = {}) {
  return { provider: 'gemini', model: 'synthetic-msme', apiKey: 'synthetic-msme-key', fetchImpl,
    maxCorrections: 0, maxRetries: 0, schemaInference: 'exhaustive', requireCompleteSchema: true,
    pruneSchema: false, telemetry: true, ...overrides };
}

export async function waitForBatch(waiting, outcomes) {
  await Promise.race([waiting.reached, outcomes]);
  if (!waiting.done) {
    throw new Error('Query batch settled before all expected planning waits');
  }
}

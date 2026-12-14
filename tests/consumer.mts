import { createJsonQueryClient, createPlannerHandler, createProviderAdapter, type Plan, type HistoricalScope, type PlanningMetadata,
  type AuthorizationState, type QueryRequirements, type PlannerOutcome } from 'enterprise-json-engine/server';
import { createBrowserQueryClient, executeInWorker, executePlan as executeInBrowser, type BrowserExecutionOptions } from 'enterprise-json-engine/browser';
import { executePlan, parseCsv, inspectSchema, QueryError } from 'enterprise-json-engine/core';
import { createPostgresAdapter } from 'enterprise-json-engine/postgresql';
import { askJson } from 'enterprise-json-engine';

const plan: Plan = { version: 2, pipeline: [{ op: 'sum', field: 'amount' }] };
const client = createJsonQueryClient({ schemaInference: 'exhaustive', requireCompleteSchema: true });
if (!inspectSchema([{ amount: 3 }], { schemaInference: 'exhaustive' }).complete) throw new Error('Schema verification failed');
client.registerDataset({ id: 'orders', data: [{ amount: 3 }] });
if (client.execute({ dataset: 'orders', plan }) !== 3) throw new Error('Dataset execution failed');
if (executePlan(parseCsv('amount\n3'), plan, { decimalScale: 2 }) !== '3.00') throw new Error('CSV execution failed');
const browserLimits: BrowserExecutionOptions = { maxBrowserRows: 2, maxDatasetRows: 3, maxDatasetBytes: 32, maxKeysPerObject: 1 };
const browserLimitsClient = createBrowserQueryClient({ ...browserLimits, llm: async () => JSON.stringify(plan) });
if (executeInBrowser([{ amount: 3 }], plan, browserLimits) !== 3 ||
    (await browserLimitsClient.ask([{ amount: 3 }], 'Total amount', { maxBrowserRows: 1 })).value !== 3) {
  throw new Error('Browser resource option contract failed');
}
const workerLimitsConsumer = () => executeInWorker([{ amount: 3 }], plan, browserLimits);
if (typeof workerLimitsConsumer !== 'function') throw new Error('Worker resource option contract failed');
if (![createBrowserQueryClient, executeInWorker, createPlannerHandler, createPostgresAdapter,
  askJson, QueryError].every(item => typeof item === 'function')) throw new Error('Package export missing');
function failureCodes(error: QueryError): (string | null)[] {
  return error.planning?.providerFailureCodes ?? [];
}
if (failureCodes(new QueryError('PROVIDER_UNAVAILABLE')).length) throw new Error('Unexpected diagnostics');
const provider = createProviderAdapter({
  provider: 'openai-compatible', model: 'synthetic', baseURL: 'https://example.test/v1',
  outputTokenParameter: 'max_completion_tokens', jsonMode: false, maxOutputTokens: 32,
  fallbacks: [{ provider: 'deepseek', model: 'synthetic', apiKey: 'synthetic', outputTokenParameter: 'max_tokens' }],
  fetchImpl: async (_url, init) => {
    const request = JSON.parse(String(init?.body));
    if (request.max_completion_tokens !== 32 || request.response_format !== undefined) {
      throw new Error('Incorrect provider request');
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(plan) } }] });
  }
});
if (await provider('Return a JSON plan') !== JSON.stringify(plan)) throw new Error('Provider result mismatch');
console.log('Installed consumer imports and execution passed');

const history = createJsonQueryClient({
  referenceClock: () => Date.parse('2026-12-01T00:00:00Z'),
  llm: async (_prompt, _report, context) => {
    const scope: HistoricalScope | undefined = context.historicalScope;
    if (scope?.mode !== 'rolling') throw new Error('Historical scope missing');
    return JSON.stringify(plan);
  }
});
history.registerDataset({ id: 'dated', policy: { dateField: 'date', timeZone: 'UTC', allowFullHistory: false },
  data: [{ date: '2026-11-30', amount: 3 }] });
if ((await history.ask({ dataset: 'dated', question: 'Total amount' })).value !== 3) throw new Error('Historical execution failed');

const protectedClient = createJsonQueryClient({ llm: async () => JSON.stringify(plan) });
const grant = new AbortController();
protectedClient.registerDataset({ id: 'restricted', tenantId: 'synthetic', data: [{ amount: 3 }],
  schema: { type: 'array', items: { type: 'object', properties: { amount: { type: 'number' } } } },
  authorizationState(): AuthorizationState { return { revision: 'synthetic-1', signal: grant.signal }; },
  metadataPolicy(context): PlanningMetadata | undefined {
    if (context?.tenantId === 'synthetic') return { allowedPaths: ['data[*].amount'] };
  }
});
const result = await protectedClient.ask({ dataset: 'restricted', question: 'Total amount', context: { tenantId: 'synthetic' } });
if ('redacted' in result.plan || result.value !== 3) throw new Error('Expected a grounded plan and matching total');
const reusable: Plan = result.plan;
const requirements: QueryRequirements = { operation: 'sum', fields: ['amount'] };
if ((await protectedClient.ask({ dataset: 'restricted', context: { tenantId: 'synthetic' },
  question: 'Prepare a summary', requirements })).value !== 3) throw new Error('Structured requirement failed');
const refusal: PlannerOutcome = { outcome: 'cannot_answer' };
const declining = createJsonQueryClient({ llm: () => JSON.stringify(refusal), planDatabaseQuery: () => refusal });
const refusalCode = await declining.ask([1], 'Prepare a summary').then(() => null, error => error.code);
if (refusalCode !== 'QUERY_UNSUPPORTED' || declining.cacheSize !== 0) throw new Error('Refusal contract failed');
if (protectedClient.execute({ dataset: 'restricted', context: { tenantId: 'synthetic' }, plan: reusable }) !== 3) {
  throw new Error('Plan replay failed');
}

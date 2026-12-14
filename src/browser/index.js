import { isResourceLimitCode, publicCall } from '../core/query-error.js';
import { attachDatasets } from '../core/dataset.js';
import { createCoreClient, trustedPlannerTransport } from '../core/client.js';
import { QueryError } from '../core/query-error.js';
import { executePlan as coreExecutePlan } from '../core/index.js';
import { withBrowserRowLimit } from './limits.js';
import { readResponseText } from '../platform/web.js';
export * from '../core/index.js';

const forbidden = ['apiKey', 'provider', 'baseURL', 'fallbacks', 'fallbackModel', 'model', 'fetchImpl'];
function check(options) {
  if (forbidden.some(key => Object.hasOwn(options, key))) throw new QueryError('INVALID_OPTION', 'Provider configuration belongs on the server');
}

function createBrowserQueryClientInternal(options = {}) {
  check(options);
  let llm = options.llm;
  const proxy = !llm && options.plannerEndpoint;
  if (proxy) {
    const endpoint = new URL(options.plannerEndpoint, globalThis.location?.href);
    if (endpoint.username || endpoint.password || endpoint.hash ||
        !['https:', 'http:'].includes(endpoint.protocol) ||
        endpoint.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
      throw new QueryError('INVALID_OPTION', 'Use HTTPS or loopback HTTP for the planner endpoint');
    }
    llm = async (_prompt, _report, { question, datasetId, signal, requirements, maxProviderResponseBytes }) => {
      const id = datasetId ?? options.plannerDatasetId;
      if (!id) throw new QueryError('ACCESS_DENIED');
      const timeout = AbortSignal.timeout(options.timeoutMs ?? 3000);
      const response = await fetch(endpoint, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin', redirect: 'error',
        body: JSON.stringify({ datasetId: id, question, requirements }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      });
      const readBody = () => readResponseText(response, Math.min(maxProviderResponseBytes, 65536));
      if (response.status === 422 || response.status === 502) {
        const code = response.status === 422 ? 'QUERY_INTENT_MISMATCH' : 'INVALID_QUERY_PLAN';
        const reported = JSON.parse(await readBody()).code;
        if (reported === code || response.status === 422 && isResourceLimitCode(reported)) throw new QueryError(reported);
      }
      if (!response.ok) throw new QueryError([401, 403, 404].includes(response.status) ? 'ACCESS_DENIED' : 'PROVIDER_UNAVAILABLE');
      return readBody();
    };
  }
  if (typeof llm !== 'function') throw new QueryError('INVALID_OPTION', 'Supply a planner endpoint or a trusted planner callback');
  const config = withBrowserRowLimit({ ...options, cache: proxy ? false : options.cache });
  const client = createCoreClient({ ...config, llm, [trustedPlannerTransport]: Boolean(proxy), executionLocation: 'browser' }, () => { throw new QueryError('ADAPTER_NOT_AVAILABLE', 'No browser provider adapter'); });
  return attachDatasets({
    ask(data, question, overrides = {}) {
      check(overrides);
      return client.ask(data, question, proxy ? { ...overrides, cache: false } : overrides);
    },
    clearCache: client.clearCache,
    get cacheSize() { return client.cacheSize; }
  }, config);
}
import { executeInWorker as workerExecute } from './worker-client.js';
export const executeInWorker = publicCall(workerExecute, 'ADAPTER_NOT_AVAILABLE');
export const executePlan = publicCall((data, plan, options = {}) => coreExecutePlan(data, plan, withBrowserRowLimit(options)), 'INVALID_QUERY_PLAN');

export const createBrowserQueryClient = publicCall(createBrowserQueryClientInternal, 'INVALID_OPTION');
export const createJsonQueryClient = createBrowserQueryClient;

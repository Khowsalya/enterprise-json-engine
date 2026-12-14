import { executePlan } from '../core/plan.js';
import { withBrowserRowLimit } from './limits.js';

globalThis.addEventListener('message', ({ data: { data, plan, options } }) => {
  try {
    globalThis.postMessage({ value: executePlan(data, plan, withBrowserRowLimit(options ?? {})) });
  } catch (error) {
    globalThis.postMessage({ code: error.code ?? 'INVALID_QUERY_PLAN' });
  }
});

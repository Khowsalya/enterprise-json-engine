import { QueryError } from '../core/query-error.js';
import { admitDataset, defaultDatasetBytes } from '../core/path.js';
import { validateAuthorizedPlan } from '../core/plan.js';
import { queryDeadline } from '../core/deadline.js';
import { withBrowserRowLimit } from './limits.js';

export async function executeInWorker(data, plan, options = {}) {
  const { signal, workerFactory, ...settings } = options;
  if (signal?.aborted) throw new QueryError('QUERY_CANCELLED');
  const execution = withBrowserRowLimit(settings);
  const deadline = queryDeadline({ maxTotalTimeMs: execution.maxExecutionTimeMs ?? 5000 }, signal, 'EXECUTION_TIMEOUT');
  validateAuthorizedPlan(plan, execution);
  const prepared = admitDataset(data, { ...execution, check: deadline.check });
  // The submitted dataset already met the input cap. Account for added nulls
  // at denied array slots when the worker checks the projected copy.
  if (prepared.nullPaddingBytes) execution.maxDatasetBytes = Math.max(execution.maxDatasetBytes ?? defaultDatasetBytes,
    prepared.bytes + prepared.nullPaddingBytes);
  deadline.check();
  const worker = workerFactory ? workerFactory() : new Worker(new URL('./worker.js', import.meta.url), {
    type: 'module'
  });
  try {
    return await new Promise((resolve, reject) => {
      const cancel = () => complete(reject, new QueryError('QUERY_CANCELLED'));
      const timer = setTimeout(() => complete(reject, new QueryError('EXECUTION_TIMEOUT')),
        Math.max(0, Math.ceil(deadline.ends - performance.now())));
      function complete(callback, value) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        callback(value);
      }
      worker.onmessage = ({ data: reply }) => {
        if (reply.code) complete(reject, new QueryError(reply.code));
        else complete(resolve, reply.value);
      };
      worker.onerror = () => complete(reject, new QueryError('ADAPTER_NOT_AVAILABLE'));
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) { cancel(); return; }
      try { worker.postMessage({ data: prepared.data, plan, options: execution }); }
      catch { complete(reject, new QueryError('INVALID_QUERY_PLAN')); }
    });
  } finally {
    worker.terminate();
  }
}

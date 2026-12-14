import { QueryError } from './query-error.js';
export const inheritedDeadline = Symbol('inheritedDeadline');

export function queryDeadline(options, parent = options.signal, timeoutCode = 'QUERY_TIMEOUT') {
  const duration = options.maxTotalTimeMs ?? 8000;
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > 2147483647) throw new QueryError('INVALID_BUDGET');
  const ends = performance.now() + duration;
  const timeout = AbortSignal.timeout(duration);
  function withAuthorization(authorization) {
    const signals = [parent, timeout, authorization].filter(Boolean);
    const signal = signals.length === 1 ? timeout : AbortSignal.any(signals);
    function check() {
      if (authorization?.aborted) throw new QueryError('ACCESS_DENIED');
      if (parent?.aborted) throw new QueryError(parent.reason instanceof QueryError ? parent.reason.code : 'QUERY_CANCELLED');
      if (timeout.aborted || performance.now() >= ends) throw new QueryError(timeoutCode);
    }
    function wait(promise) {
      return new Promise((resolve, reject) => {
        const abort = () => { try { check(); } catch (error) { reject(error); } };
        const settle = (callback, value) => {
          signal.removeEventListener('abort', abort);
          try { check(); callback(value); } catch (error) { reject(error); }
        };
        signal.addEventListener('abort', abort, { once: true });
        Promise.resolve(promise).then(value => settle(resolve, value), error => settle(reject, error));
        if (signal.aborted) {
          signal.removeEventListener('abort', abort);
          abort();
        }
      });
    }
    return { signal, check, ends, wait, withAuthorization };
  }
  return withAuthorization();
}

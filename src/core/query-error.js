export class QueryError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'QueryError';
    this.code = code;
  }
}
export const isAccessError = error => ['ACCESS_DENIED', 'DATASET_NOT_FOUND'].includes(error?.code);

const resourceLimitCodes = new Set(['DATASET_LIMIT_EXCEEDED', 'SCHEMA_LIMIT_EXCEEDED', 'SCHEMA_INCOMPLETE',
  'RESULT_LIMIT_EXCEEDED', 'QUERY_TOO_COMPLEX', 'TOKEN_BUDGET_EXCEEDED', 'AI_CALL_BUDGET_EXCEEDED',
  'COST_BUDGET_EXCEEDED', 'PROMPT_BYTE_BUDGET_EXCEEDED', 'PROVIDER_RESPONSE_LIMIT_EXCEEDED']);

export const isResourceLimitCode = code => resourceLimitCodes.has(code);
export const isResourceLimitError = error => error instanceof QueryError && isResourceLimitCode(error.code);
export function queryError(error, code = 'INVALID_REQUEST', message = code) {
  if (error instanceof QueryError) return error;
  if (error?.name === 'AbortError') return new QueryError('QUERY_CANCELLED');
  if (error?.name === 'TimeoutError') return new QueryError('QUERY_TIMEOUT');
  return new QueryError(code, message);
}

export function publicCall(fn, code, message) {
  return function (...args) {
    try {
      const result = fn.apply(this, args);
      return result instanceof Promise ? result.catch(error => { throw queryError(error, code, message); }) : result;
    } catch (error) { throw queryError(error, code, message); }
  };
}

export function publicMethods(api, codes = {}) {
  for (const [key, code] of Object.entries(codes)) api[key] = publicCall(api[key], code);
  return api;
}

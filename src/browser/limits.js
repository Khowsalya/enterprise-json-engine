import { defaultDatasetRows } from '../core/path.js';
import { QueryError } from '../core/query-error.js';

export function withBrowserRowLimit(options) {
  const { maxBrowserRows, maxDatasetRows } = options;
  for (const limit of [maxBrowserRows, maxDatasetRows]) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) throw new QueryError('INVALID_OPTION', 'Invalid browser row limit');
  }
  return { ...options, maxBrowserRows: Math.min(maxBrowserRows ?? maxDatasetRows ?? defaultDatasetRows,
    maxDatasetRows ?? Infinity) };
}

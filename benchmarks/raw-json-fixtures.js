import { domains, makeRows, pipeline, workloads } from './large-dataset-fixtures.js';

export const comparisonSizes = [10, 100, 1000, 10_000, 100_000];
export const canaries = {
  value: 'visible-synthetic-audit-tag', field: 'synthetic-private-marker',
  row: 'excluded-synthetic-tenant', metadata: 'synthetic-business-metadata',
  question: 'synthetic report'
};

export function comparisonData(domain, size) {
  const source = makeRows(domain, size);
  source[0].detail.auditTag = canaries.value;
  return [...source, { ...source[0], tenantId: canaries.row, internalMarker: canaries.field }];
}

export const authorizeRow = row => row.tenantId !== canaries.row;

export function authorizedRows(rows) {
  return rows.filter(authorizeRow).map(({ internalMarker, ...row }) => row);
}

export function fieldDescriptions(domain) {
  return { [`data[*].${domains[domain].amount}`]: `Major currency units (${canaries.metadata}).` };
}

export function comparisonWorkloads(domain) {
  const { id, amount, date, group } = domains[domain];
  const byName = Object.fromEntries(workloads(domain).map(item => [item.name, item]));
  const subject = domain === 'msme' ? 'MSME lending' : 'supply chain';
  const ask = (name, question, overrides) => ({
    ...byName[name], name, question: `${question} Use the ${subject} ${canaries.question}.`, ...overrides
  });
  const sum = byName.sum.plan.pipeline[0];
  const count = byName.count.plan.pipeline[0];
  const fields = { op: 'select', fields: [id, amount] };
  return [
    ask('count', 'Count all records.'),
    ask('sum', `What is the total ${amount}?`),
    ask('average', `What is the average ${amount}?`),
    ask('min', `What is the minimum ${amount}?`),
    ask('max', `What is the maximum ${amount}?`),
    ask('filter-high-match', `How many records have ${amount} at most 9,900?`),
    ask('filtered-sum', `What is the total ${amount} for records where ${amount} is at least 5,000?`, {
      plan: pipeline({ op: 'filter', field: amount, operator: 'gte', value: 5000 }, sum), parameters: undefined
    }),
    ask('group-low-cardinality', `For each ${group}, compute the sum of ${amount} as total. Include ${group} and total in each object.`,
      { unordered: true }),
    ask('topK', `Which five records rank highest by ${amount}? Order them by descending ${amount} and break ties by input order. Include only ${id} and ${amount}.`, {
      plan: pipeline({ op: 'topK', field: amount, value: 5 }, fields),
      oracle: rows => rows.toSorted((a, b) => b[amount] - a[amount]).slice(0, 5).map(row => ({ [id]: row[id], [amount]: row[amount] }))
    }),
    ask('distinct', `Return distinct ${group} values as objects with the field ${group}.`, { unordered: true }),
    ask('date-range', `Sum ${amount} for records whose ${date} is within the supplied window, inclusive start and exclusive end.`, {
      plan: pipeline(byName['date-range'].plan.pipeline[0], sum),
      oracle: (rows, { window: [from, to] }) => rows.reduce((total, row) => total + (row[date] >= from && row[date] < to ? row[amount] : 0), 0)
    }),
    ask('filter-group-sort-limit', `After keeping records with ${amount} at least 5,000, compute the sum of ${amount} as total for each ${group}. Rank the three groups with the highest total in descending order. Break ties by first occurrence. Include ${group} and total in each object.`),
    ask('threshold', `What is the total @${amount} at or above the supplied floor?`, {
      plan: byName['filtered-sum'].plan, oracle: byName['filtered-sum'].oracle,
      parameters: { floor: 5107 }, warmParameters: { floor: 7513 }
    }),
    ask('nested-sparse-nullable', 'Count records with priority in detail.tags and an explicitly null detail.score.', {
      plan: pipeline(byName['nested-sparse-nullable'].plan.pipeline[0], count)
    })
  ];
}

export function updatedRows(domain, rows) {
  const { id, amount } = domains[domain];
  // Delete the first identity, update a retained identity, and insert two different identities.
  const updated = rows.slice(1);
  updated[0] = { ...updated[0], [amount]: updated[0][amount] + 5000 };
  const newId = rows.at(-1)[id] + 1;
  updated.push({ ...rows[0], [id]: newId }, { ...rows[0], [id]: newId + 1 });
  return updated;
}

export function answersMatch(actual, expected, { unordered = false } = {}) {
  function same(left, right) {
    if (right === null || typeof right !== 'object') {
      if (typeof right !== 'number') return left === right;
      return typeof left === 'number' && Number.isFinite(left) && (Number.isInteger(right)
        ? left === right : Math.abs(left - right) <= 1e-8 + 1e-10 * Math.abs(right));
    }
    if (!left || typeof left !== 'object' || Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(right);
    return keys.length === Object.keys(left).length && keys.every(key => Object.hasOwn(left, key) && same(left[key], right[key]));
  }
  if (!unordered || !Array.isArray(actual)) return same(actual, expected);
  const order = row => JSON.stringify(Object.entries(row ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  return same(actual.toSorted((a, b) => order(a).localeCompare(order(b))), expected.toSorted((a, b) => order(a).localeCompare(order(b))));
}

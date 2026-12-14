export const seed = 0x4f39ab12;
export const sizes = [100, 1_000, 10_000, 100_000, 1_000_000, 10_000_000];
export const domains = {
  msme: { id: 'applicantId', amount: 'loanAmount', date: 'applicationDate', group: 'businessType', high: 'applicantId' },
  supply: { id: 'shipmentId', amount: 'procurementCost', date: 'orderDate', group: 'productCategory', high: 'supplierId' }
};
export const fieldPolicy = { deniedPaths: ['data[*].internalMarker'] };
export const pipeline = (...stages) => ({ version: 2, pipeline: stages });

export function statistics(samples) {
  if (!samples.length) return null;
  const sorted = samples.toSorted((a, b) => a - b);
  const rank = fraction => sorted[Math.ceil(sorted.length * fraction) - 1];
  const sum = sorted.reduce((total, value) => total + value, 0);
  return { samples: sorted.length, minMs: sorted[0], p50Ms: rank(0.5), p95Ms: sorted.length >= 100 ? rank(0.95) : null,
    p99Ms: sorted.length >= 500 ? rank(0.99) : null, maxMs: sorted.at(-1), meanMs: sum / sorted.length,
    sequentialQueriesPerSecond: sum ? sorted.length * 1000 / sum : null };
}

const day = 86_400_000;
const dates = Array.from({ length: 366 }, (_, i) => new Date(Date.UTC(2025, 0, 1) + i * day).toISOString().slice(0, 10));
const businesses = ['retail', 'manufacturing', 'services', 'agriculture'];
const products = ['tools', 'components', 'packaging', 'electronics'];
const branches = ['north', 'south', 'east', 'west'];

export function makeRows(domain, size, initialSeed = seed) {
  let state = initialSeed >>> 0;
  function next() {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state >>> 8;
  }
  return Array.from({ length: size }, (_, index) => {
    const price = 1 + next() % 10_000;
    const date = next() % 340;
    const band = next() % 4;
    const duration = 1 + next() % 25;
    const tenantId = index % 3 === 0 ? 'tenant-b' : 'tenant-a';
    const branch = branches[index % 4];
    const extras = {
      internalMarker: 'synthetic-private-marker',
      ...(index % 8 === 0 && { detail: { tags: [index % 16 === 0 ? 'priority' : 'standard'], score: index % 16 === 0 ? null : 7 } })
    };
    if (domain === 'msme') return {
      applicantId: index + 1, businessType: businesses[band], loanAmount: price, annualTurnover: price * 11,
      cibilScore: 300 + next() % 601, applicationDate: dates[date], loanStatus: index % 5 ? 'approved' : 'pending',
      tenantId, branch, repaymentStatus: index % 11 ? 'current' : null, ...extras
    };
    if (domain !== 'supply') throw new Error(`Unknown fixture domain ${domain}`);
    return {
      shipmentId: index + 1, supplierId: Math.floor(index / 3) + 1, productCategory: products[band],
      orderQuantity: next() % 200, procurementCost: price, orderDate: dates[date], deliveryDate: dates[date + duration],
      deliveryDuration: duration, shipmentStatus: index % 5 ? 'delivered' : 'delayed', warehouse: `warehouse-${index % 12}`,
      region: branch, ...extras
    };
  });
}

export function declaredSchema(domain) {
  const strings = domain === 'msme'
    ? ['businessType', 'applicationDate', 'loanStatus', 'tenantId', 'branch']
    : ['productCategory', 'orderDate', 'deliveryDate', 'shipmentStatus', 'warehouse', 'region'];
  const numbers = domain === 'msme'
    ? ['applicantId', 'loanAmount', 'annualTurnover', 'cibilScore']
    : ['shipmentId', 'supplierId', 'orderQuantity', 'procurementCost', 'deliveryDuration'];
  return { type: 'array', items: { type: 'object', properties: Object.fromEntries([
    ...[...strings, 'internalMarker'].map(key => [key, { type: 'string' }]),
    ...numbers.map(key => [key, { type: 'number' }]),
    ['detail', { type: 'object', properties: {
      tags: { type: 'array', items: { type: 'string' } }, score: { anyOf: [{ type: 'null' }, { type: 'number' }] }
    } }],
    ...(domain === 'msme' ? [['repaymentStatus', { anyOf: [{ type: 'string' }, { type: 'null' }] }]] : [])
  ]) } };
}

export function benchmarkLimits(size) {
  return {
    ...fieldPolicy, maxDatasetRows: size, maxDatasetBytes: Math.max(size * 600, 10_485_760),
    maxRegistryBytes: Math.max(size * 1200, 10_485_760), maxDataNodes: size * 24 + 1,
    maxIntermediateRows: size, maxResults: Math.min(Math.max(size, 1000), 10_000),
    maxTotalTimeMs: 20_000, maxExecutionTimeMs: 12_000, timeZone: 'UTC'
  };
}

function grouped(rows, key, amount) {
  const totals = new Map();
  for (const row of rows) totals.set(row[key], (totals.get(row[key]) ?? 0) + row[amount]);
  return Array.from(totals, ([value, total]) => ({ [key]: value, total }));
}

export function workloads(domain) {
  const { id, amount, date, group, high } = domains[domain];
  const count = { op: 'count' };
  const sum = { op: 'sum', field: amount };
  const filter = (operator, value) => ({ op: 'filter', field: amount, operator, value });
  const groupSum = field => ({ op: 'groupBy', field, aggregations: [{ ...sum, as: 'total' }] });
  const limit = value => ({ op: 'limit', value });
  const total = rows => rows.reduce((value, row) => value + row[amount], 0);
  const compare = (left, right) => left[amount] - right[amount];
  const selected = rows => rows.map(row => ({ [id]: row[id], [amount]: row[amount] }));
  const project = rows => rows.map(({ internalMarker, ...row }) => row);
  const window = ['2025-04-01', '2025-07-01'];
  const filtered = (rows, floor) => rows.filter(row => row[amount] >= floor);
  return [
    { name: 'count', plan: pipeline(count), oracle: rows => rows.length, question: 'Count the rows in the dataset.' },
    { name: 'sum', plan: pipeline(sum), oracle: total },
    { name: 'average', plan: pipeline({ ...sum, op: 'avg' }), oracle: rows => rows.length ? total(rows) / rows.length : null },
    { name: 'min', plan: pipeline({ ...sum, op: 'min' }), oracle: rows => rows.length ? rows.reduce((min, row) => Math.min(min, row[amount]), Infinity) : null },
    { name: 'max', plan: pipeline({ ...sum, op: 'max' }), oracle: rows => rows.length ? rows.reduce((max, row) => Math.max(max, row[amount]), -Infinity) : null },
    { name: 'filter-low-match', plan: pipeline(filter('lte', 100), limit(25)),
      oracle: rows => project(rows.filter(row => row[amount] <= 100).slice(0, 25)) },
    { name: 'filter-high-match', plan: pipeline(filter('lte', 9900), count), oracle: rows => rows.filter(row => row[amount] <= 9900).length },
    { name: 'select', plan: pipeline(limit(25), { op: 'select', fields: [id, amount] }), oracle: rows => selected(rows.slice(0, 25)) },
    { name: 'distinct', plan: pipeline({ op: 'distinct', field: group }, { op: 'select', fields: [group] }),
      oracle: rows => Array.from(new Set(rows.map(row => row[group])), value => ({ [group]: value })) },
    { name: 'group-low-cardinality', plan: pipeline(groupSum(group)), oracle: rows => grouped(rows, group, amount) },
    { name: 'group-high-cardinality', plan: pipeline(groupSum(high), limit(25)), oracle: rows => grouped(rows, high, amount).slice(0, 25) },
    { name: 'sort', plan: pipeline({ op: 'sort', field: amount, direction: 'asc' }, limit(25)), oracle: rows => project(rows.toSorted(compare).slice(0, 25)) },
    { name: 'topK', plan: pipeline({ op: 'topK', field: amount, value: 25 }), oracle: rows => project(rows.toSorted((a, b) => compare(b, a)).slice(0, 25)) },
    { name: 'bottomK', plan: pipeline({ op: 'bottomK', field: amount, value: 25 }), oracle: rows => project(rows.toSorted(compare).slice(0, 25)) },
    { name: 'date-range', plan: pipeline({ op: 'filter', field: date, operator: 'dateRange', parameter: 'window' }, count),
      parameters: { window }, oracle: rows => rows.filter(row => row[date] >= window[0] && row[date] < window[1]).length },
    { name: 'filtered-sum', plan: pipeline({ op: 'filter', field: amount, operator: 'gte', parameter: 'floor' }, sum),
      question: `What is the total @${amount} where @${amount} is at least the supplied floor?`,
      parameters: { floor: 5000 }, oracle: (rows, { floor } = { floor: 5000 }) => total(filtered(rows, floor)) },
    { name: 'nested-sparse-nullable', plan: pipeline({ op: 'filter', operator: 'AND', conditions: [
      { field: 'detail.tags', operator: 'includes', value: 'priority' }, { field: 'detail.score', operator: 'isNull' }
    ] }, count), oracle: rows => rows.filter(row => row.detail?.tags.includes('priority') && row.detail.score === null).length },
    { name: 'filter-group-sort-limit', plan: pipeline(filter('gte', 5000), groupSum(group), { op: 'sort', field: 'total', direction: 'desc' }, limit(3)),
      oracle: rows => grouped(filtered(rows, 5000), group, amount).toSorted((a, b) => b.total - a.total).slice(0, 3) }
  ];
}

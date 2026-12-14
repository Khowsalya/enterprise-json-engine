import { createJsonQueryClient } from '../../src/server/index.js';
const rows = [
  { supplier: 'North', month: '2026-11', amount: 320, delayed: false, days: 3, stock: 12 },
  { supplier: 'West', month: '2026-10', amount: 220, delayed: true, days: 8, stock: 21 },
  { supplier: 'West', month: '2026-11', amount: 180, delayed: false, days: 4, stock: 6 }
];
const pipeline = (...stages) => ({ version: 2, pipeline: stages });
const templates = new Map([
  ['Top suppliers by purchase value', pipeline({ op: 'groupBy', field: 'supplier',
    aggregations: [{ op: 'sum', field: 'amount', as: 'total' }] }, { op: 'topK', field: 'total', value: 5 })],
  ['Delayed shipment count', pipeline({ op: 'filter', field: 'delayed', operator: 'eq', value: true }, { op: 'count' })],
  ['Average delivery duration', pipeline({ op: 'avg', field: 'days' })],
  ['Monthly procurement summary', pipeline({ op: 'groupBy', field: 'month',
    aggregations: [{ op: 'sum', field: 'amount', as: 'total' }] }, { op: 'sort', field: 'month', direction: 'asc' })],
  ['Supplier performance grouping', pipeline({ op: 'groupBy', field: 'supplier',
    aggregations: [{ op: 'avg', field: 'days', as: 'meanDays' }, { op: 'count', as: 'orders' }] })],
  ['Inventory totals', pipeline({ op: 'sum', field: 'stock' })]
]);
const client = createJsonQueryClient({ templates });
for (const question of templates.keys()) console.log(question, (await client.ask(rows, question)).value);
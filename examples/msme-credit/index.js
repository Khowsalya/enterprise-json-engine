import { createJsonQueryClient } from '../../src/server/index.js';
const rows = [
  { month: '2026-10', category: 'sales', credit: '120.15', debit: '0.00' },
  { month: '2026-10', category: 'rent', credit: '0.00', debit: '22.30' },
  { month: '2026-11', category: 'sales', credit: '96.35', debit: '0.00' }
];
const pipeline = (...stages) => ({ version: 2, pipeline: stages });
const templates = new Map([
  ['Total monthly credits', pipeline({ op: 'groupBy', field: 'month',
    aggregations: [{ op: 'sum', field: 'credit', as: 'total' }] }, { op: 'sort', field: 'month', direction: 'asc' })],
  ['Average monthly turnover', pipeline({ op: 'groupBy', field: 'month',
    aggregations: [{ op: 'sum', field: 'credit', as: 'monthlyTurnover' }] },
    { op: 'avg', field: 'monthlyTurnover' })],
  ['Monthly cash-flow trends', pipeline({ op: 'groupBy', field: 'month',
    aggregations: [{ op: 'sum', field: 'credit', as: 'inflow' }, { op: 'sum', field: 'debit', as: 'outflow' }] },
    { op: 'sort', field: 'month', direction: 'asc' })],
  ['Six-month financial summary', pipeline({ op: 'groupBy', field: 'month',
    aggregations: [{ op: 'sum', field: 'credit', as: 'inflow' }, { op: 'sum', field: 'debit', as: 'outflow' }] },
    { op: 'topK', field: 'month', value: 6 })],
  ['Largest debit transactions', pipeline({ op: 'topK', field: 'debit', value: 2 })],
  ['Transaction categories', pipeline({ op: 'distinct', field: 'category' }, { op: 'select', fields: ['category'] })]
]);
const client = createJsonQueryClient({ templates, decimalScale: 2 });
client.registerDataset({ id: 'transactions', data: rows, complete: true });
for (const question of templates.keys()) {
  const result = await client.ask({ dataset: 'transactions', question });
  console.log(question, result.value);
}
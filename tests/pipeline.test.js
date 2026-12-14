import test from 'node:test';
import assert from 'node:assert/strict';
import { executePlan, validatePlan } from '../src/core/index.js';

const pipeline = (...stages) => ({ version: 2, pipeline: stages });
const rows = [
  { supplier: 'A', amount: '0.10', date: '2026-01-01' },
  { supplier: 'B', amount: '0.20', date: '2026-01-02' },
  { supplier: 'B', amount: '0.30', date: '2026-01-03' }
];

test('binds date parameters and orders exact grouped totals', () => {
  const plan = pipeline(
    { op: 'filter', field: 'date', operator: 'dateRange', parameter: 'window' },
    { op: 'groupBy', field: 'supplier', aggregations: [{ op: 'sum', field: 'amount', as: 'total' }] },
    { op: 'topK', field: 'total', value: 1 }
  );
  assert.deepEqual(executePlan(rows, plan, {
    decimalScale: 2, parameters: { window: ['2026-01-01', '2026-02-01'] }
  }), [{ supplier: 'B', total: '0.50' }]);
  assert.throws(() => executePlan(rows, plan), { code: 'INVALID_QUERY_PLAN' });
});

test('stable topK ordering matches a full sort', () => {
  const data = Array.from({ length: 300 }, (_, id) => ({ id, score: (id * 17) % 13 }));
  const compare = (a, b) => b.score - a.score;
  const actual = executePlan(data, pipeline(
    { op: 'topK', field: 'score', value: 25 }, { op: 'select', fields: ['id'] }
  ));
  assert.deepEqual(actual, data.toSorted(compare).slice(0, 25).map(({ id }) => ({ id })));
});

test('rejects invalid stages without evaluating getters', () => {
  const stage = { get op() { assert.fail('getter executed'); } };
  assert.throws(() => validatePlan(pipeline(stage)), { code: 'INVALID_QUERY_PLAN' });
  assert.throws(() => validatePlan(pipeline({ op: 'limit', value: 1, extra: true })));
  assert.throws(() => validatePlan(pipeline({ op: 'select', fields: ['constructor'] })));
});

test('checks cancellation and enforces result limits', () => {
  const plan = pipeline({ op: 'limit', value: 3 });
  assert.throws(() => executePlan(rows, plan, { signal: AbortSignal.abort() }), { code: 'QUERY_CANCELLED' });
  assert.throws(() => executePlan(rows, plan, { maxResults: 2 }), { code: 'RESULT_LIMIT_EXCEEDED' });
});
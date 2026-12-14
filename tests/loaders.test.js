import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsv, parseJson, loadExcel } from '../src/core/loaders.js';

test('loads RFC-style quoted fields and enforces limits', () => {
  assert.deepEqual(parseCsv('name,notes\r\nAlpha,"one, ""two""\nthree"\r\n'), [
    { name: 'Alpha', notes: 'one, "two"\nthree' }
  ]);
  assert.throws(() => parseCsv('constructor\n1'));
  assert.throws(() => parseCsv('name\n"missing'));
  assert.throws(() => parseCsv('name\nAlpha', { maxRows: 0 }), { code: 'DATASET_LIMIT_EXCEEDED' });
});

test('loads JSON and delegates Excel parsing to an injected adapter', async () => {
  assert.deepEqual(parseJson('[1,2]'), [1, 2]);
  assert.deepEqual(await loadExcel('mock', { readRows: async () => [[1], [2]] }), [[1], [2]]);
  await assert.rejects(loadExcel('mock'), { code: 'ADAPTER_NOT_AVAILABLE' });
});
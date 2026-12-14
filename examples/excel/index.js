import { readFile } from 'node:fs/promises';
import { executePlan, loadExcel } from '../../src/core/index.js';

// Workbook parsing is injected. The default fixture keeps this example runnable offline.
const workbookPath = process.argv[2];
async function readRows(buffer) {
  if (!workbookPath) return [{ amount: '120.15' }, { amount: '96.35' }];
  const xlsx = await import('xlsx');
  const workbook = xlsx.read(buffer, { type: 'buffer', cellFormula: false, sheetRows: 10001 });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  return xlsx.utils.sheet_to_json(sheet, { raw: false, defval: null });
}
const input = workbookPath ? await readFile(workbookPath) : undefined;
if (input && input.byteLength > 10485760) throw new Error('Workbook exceeds 10 MiB');
const rows = await loadExcel(input, { readRows, maxRows: 10000 });
console.log(executePlan(rows, { op: 'sum', path: 'data', field: 'amount' }, { decimalScale: 2 }));
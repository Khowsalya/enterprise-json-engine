import { byteLength } from '../platform/web.js';
import { admitDataset, defaultDatasetBytes, project } from './path.js';
import { QueryError } from './query-error.js';

export function parseJson(text, { maxBytes = defaultDatasetBytes } = {}) {
  if (typeof text !== 'string' || byteLength(text) > maxBytes) throw new QueryError('DATASET_LIMIT_EXCEEDED');
  return project(JSON.parse(text));
}

export function parseCsv(text, { maxBytes = defaultDatasetBytes, maxRows = 10000, maxColumns = 100 } = {}) {
  if (typeof text !== 'string' || byteLength(text) > maxBytes) throw new QueryError('DATASET_LIMIT_EXCEEDED');
  const rows = [];
  let headers;
  let cells = [];
  let field = '';
  let quoted = false;
  let closed = false;
  const invalid = () => { throw new QueryError('INVALID_SCHEMA', 'Malformed CSV'); };

  function finishField() {
    if (cells.length >= maxColumns) throw new QueryError('DATASET_LIMIT_EXCEEDED');
    cells.push(field);
    field = '';
    closed = false;
  }

  function finishRow() {
    finishField();
    if (!headers) {
      headers = cells.map(cell => cell.trim());
      if (new Set(headers).size !== headers.length || headers.some(key =>
        !/^[A-Za-z_$][\w$]*$/.test(key) || ['constructor', 'prototype', '__proto__'].includes(key))) invalid();
    } else {
      if (cells.length !== headers.length) invalid();
      if (rows.length >= maxRows) throw new QueryError('DATASET_LIMIT_EXCEEDED');
      rows.push(Object.fromEntries(headers.map((header, index) => [header, cells[index]])));
    }
    cells = [];
  }

  for (let index = text.charCodeAt(0) === 0xfeff ? 1 : 0; index < text.length; index++) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index++; }
      else if (char === '"') { quoted = false; closed = true; }
      else field += char;
    } else if (char === ',') finishField();
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[index + 1] === '\n') index++;
      finishRow();
    } else if (char === '"' && !field && !closed) quoted = true;
    else if (char === '"' || closed) invalid();
    else field += char;
  }
  if (quoted) invalid();
  if (field || closed || cells.length) finishRow();
  return rows;
}

export async function loadExcel(input, { readRows, maxRows = 10000, maxDataNodes, maxDatasetBytes, maxKeysPerObject } = {}) {
  if (typeof readRows !== 'function') throw new QueryError('ADAPTER_NOT_AVAILABLE');
  const rows = await readRows(input);
  if (!Array.isArray(rows)) throw new QueryError('INVALID_SCHEMA');
  return admitDataset(rows, { maxDataNodes, maxDatasetRows: maxRows, maxDatasetBytes, maxKeysPerObject }).data;
}

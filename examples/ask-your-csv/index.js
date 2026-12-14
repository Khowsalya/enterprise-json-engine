import { createBrowserQueryClient, parseCsv } from '../../src/browser/index.js';

const byId = id => document.getElementById(id);
const client = createBrowserQueryClient({
  llm: async (_prompt, _report, { question }) => {
    switch (question.trim().toLowerCase().replace(/[?.]$/, '')) {
      case 'how many rows': return '{"op":"count","path":"data"}';
      case 'show the rows': return '{"version":2,"pipeline":[{"op":"limit","value":100}]}';
      default: throw Error('Try a supported question');
    }
  }
});
const pageSize = 25;
let rows = [];
let pageIndex = 0;
const page = () => rows.slice(pageIndex * pageSize, (pageIndex + 1) * pageSize);
function render() {
  byId('preview').textContent = JSON.stringify(page(), null, 2);
  byId('previous').disabled = pageIndex === 0;
  byId('next').disabled = (pageIndex + 1) * pageSize >= rows.length;
}
byId('file').addEventListener('change', async () => {
  const file = byId('file').files[0];
  if (!file) return;
  try {
    if (file.size > 10485760) throw Error('CSV exceeds 10 MiB');
    rows = parseCsv(await file.text());
    pageIndex = 0;
    render();
  } catch (error) { byId('result').textContent = error.message; }
});
byId('previous').onclick = () => { pageIndex--; render(); };
byId('next').onclick = () => { pageIndex++; render(); };
byId('query').addEventListener('submit', async event => {
  event.preventDefault();
  const scope = byId('scope').value;
  const snapshot = scope === 'currentPage' ? page() : rows;
  client.registerDataset({ id: 'csv', data: snapshot, scope, complete: scope === 'loadedData' });
  try {
    const result = await client.ask({ dataset: 'csv', question: byId('question').value });
    byId('result').textContent = JSON.stringify(result, null, 2);
  } catch (error) { byId('result').textContent = error.message; }
});
render();
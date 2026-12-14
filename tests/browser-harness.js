import { createServer } from 'node:http';
import { mkdtemp, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { createPlannerHandler } from '../src/server/index.js';

const [directory, browser] = process.argv.slice(2);
const profile = await mkdtemp(resolve(directory, 'edge-'));
const planner = createPlannerHandler({
  requireHttps: false,
  authenticate: request => request.headers.get('cookie') === 'smoke=verified' ? 'smoke' : null,
  authorize: (identity, dataset) => identity === 'smoke' && dataset === 'smoke'
    ? { schema: { type: 'array', items: { type: 'number' } } } : false,
  plan: ({ question }) => question === 'Choose a metric' ? { outcome: 'clarification_required' } : { op: 'count', path: 'data' }
});
let report;
const browserResult = new Promise(resolve => { report = resolve; });
const requested = new Set();
const server = createServer(async (request, response) => {
  if (['/', '/app.js', '/worker.js', '/planner', '/result'].includes(request.url)) requested.add(request.url);
  if (request.url === '/') {
    response.setHeader('set-cookie', 'smoke=verified; HttpOnly; SameSite=Strict');
    response.setHeader('content-type', 'text/html');
    response.end(`<!doctype html><body>WAITING<script>
      new MutationObserver((_, observer) => {
        const result = document.body.textContent;
        if (!result.startsWith('BROWSER_SMOKE_')) return;
        observer.disconnect();
        fetch('/result', { method: 'POST', body: result.slice(0, 500) });
      }).observe(document.body, { childList: true });
      </script><script type="module" src="/app.js"></script>`);
    return;
  }
  if (request.url === '/result' && request.method === 'POST') {
    request.setEncoding('utf8');
    const body = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 500) { response.writeHead(413).end(); return; }
      body.push(chunk);
    }
    response.writeHead(204).end();
    report(body.join(''));
    return;
  }
  if (request.url === '/planner') {
    const body = [];
    for await (const chunk of request) body.push(chunk);
    const result = await planner(new Request('http://localhost/planner', {
      method: request.method, headers: request.headers, body: Buffer.concat(body)
    }));
    response.writeHead(result.status, Object.fromEntries(result.headers));
    response.end(await result.text());
    return;
  }
  const file = { '/app.js': 'app.js', '/worker.js': 'worker.js' }[request.url];
  if (!file) { response.writeHead(404).end(); return; }
  response.setHeader('content-type', 'text/javascript');
  response.end(await readFile(directory + '/' + file));
});

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const child = spawn(browser, ['--headless', '--disable-gpu', '--disable-background-networking',
  '--no-first-run', '--disable-sync', '--user-data-dir=' + profile, 'http://127.0.0.1:' + server.address().port], {
  windowsHide: true, stdio: ['ignore', 'ignore', 'pipe']
});
let errors = '';
child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-1500); });
const exited = new Promise((resolve, reject) => {
  child.once('error', reject);
  child.once('close', code => resolve('Edge exited with code ' + code));
});
let watchdog;
try {
  const timeout = new Promise(resolve => {
    watchdog = setTimeout(() => resolve('Browser smoke timed out. Routes reached: ' + [...requested].join(', ')), 25000);
  });
  const result = await Promise.race([browserResult, exited, timeout]);
  if (result !== 'BROWSER_SMOKE_PASSED') throw new Error(result + '\n' + errors);
  console.log('Edge browser bundle, Web Crypto, historical date filtering, module worker and authenticated planner passed');
} finally {
  clearTimeout(watchdog);
  child.kill();
  server.closeAllConnections();
  server.close();
}

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./competitors.py', import.meta.url));
const allowedEnvironment = new Set(['SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'COMSPEC', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']);

function workerEnvironment() {
  return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => allowedEnvironment.has(key.toUpperCase()))),
    EJE_RUN_COMPETITORS_OFFLINE: '1', GOOGLE_GENAI_USE_VERTEXAI: 'false', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1',
    LANGSMITH_TRACING: 'false', LANGCHAIN_TRACING_V2: 'false', OPENBLAS_NUM_THREADS: '1' };
}

export function launchWorker(executable, engine, startupTimeoutMs = 45_000, { model } = {}) {
  const started = performance.now();
  const args = ['-B', script, '--engine', engine];
  if (model) args.push('--broker-model', model);
  const child = spawn(executable, args, {
    env: workerEnvironment(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true
  });
  const lines = createInterface({ input: child.stdout });
  let pending;
  let closed = false;
  // Provider/framework diagnostics can contain generated prompt text. Drain them without retaining it.
  child.stderr.resume();
  function finish(result) {
    if (!pending) return;
    const { resolve, timer, controller } = pending;
    pending = undefined;
    clearTimeout(timer);
    controller.abort();
    resolve(result);
  }
  function close() {
    if (closed) return;
    closed = true;
    child.stdin.end();
    child.kill();
    lines.close();
    finish({ status: 'worker_unavailable' });
  }
  lines.on('line', async line => {
    try {
      const parsed = JSON.parse(line);
      if (parsed.telemetry === 'dispatch') pending?.attempts.push(parsed.event);
      else if (parsed.telemetry === 'logical') pending?.logicalCalls.push(parsed.event);
      else if (parsed.telemetry === 'broker') {
        const current = pending;
        let response = { error: 'unexpected_transport' };
        if (current?.broker) {
          try { response = await current.broker(parsed.event, current.controller.signal); }
          catch { response = { error: 'provider_failure' }; }
        }
        if (current && pending === current) child.stdin.write(JSON.stringify(response) + '\n');
      }
      else finish(parsed);
    }
    catch { finish({ status: 'harness_failure', reason: 'invalid worker protocol' }); close(); }
  });
  const unavailable = status => {
    closed = true;
    finish({ status });
  };
  child.on('error', error => unavailable(error.code === 'ENOENT' ? 'dependency_unavailable' : 'worker_unavailable'));
  child.on('close', () => unavailable('worker_unavailable'));
  child.stdin.on('error', () => unavailable('worker_unavailable'));
  function receive(timeoutMs, message, broker) {
    if (closed) return Promise.resolve({ status: 'worker_unavailable' });
    if (pending) throw new Error('Worker already has a pending request.');
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        const { attempts, logicalCalls } = pending;
        finish({ status: 'timeout', reason: 'worker watchdog expired', attempts, logicalCalls });
        close();
      }, timeoutMs);
      pending = { resolve, timer, broker, controller: new AbortController(), attempts: [], logicalCalls: [] };
      if (message) child.stdin.write(JSON.stringify(message) + '\n');
    });
  }
  return { ready: receive(startupTimeoutMs).then(result => ({ ...result, startupMs: performance.now() - started })),
    request: (message, timeoutMs = startupTimeoutMs, broker) => receive(timeoutMs, message, broker), close };
}

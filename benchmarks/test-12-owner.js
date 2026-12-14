import { pathToFileURL } from 'node:url';
import { createJsonQueryClient, QueryError } from '../src/server/index.js';
import { createPostgresAdapter } from '../src/server/postgresql.js';

const targets = ['gemini', 'openai', 'deepseek', 'groq', 'ollama', 'postgresql'];
const fixtures = [
  { question: 'Count all rows', expected: 2 },
  { question: 'Sum amount', expected: '216.50' }
];
const rows = [{ amount: '100.25' }, { amount: '116.25' }];
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export function ownerOptions(args) {
  const options = { live: false, targets, maxPerProvider: 2, maxRequests: 10,
    maxInput: 96_000, maxOutput: 2560, maxOutputPerRequest: 256 };
  const allowed = { 'max-per-provider': 'maxPerProvider', 'max-requests': 'maxRequests',
    'max-input': 'maxInput', 'max-output': 'maxOutput', 'max-output-per-request': 'maxOutputPerRequest' };
  for (const arg of args) {
    if (arg === '--live') { options.live = true; continue; }
    const [key, value] = arg.split('=');
    if (key === '--targets') {
      const selected = value?.split(',') ?? [];
      if (!selected.length || selected.some(target => !targets.includes(target)) ||
          new Set(selected).size !== selected.length) throw new QueryError('INVALID_OPTION');
      options.targets = selected;
      continue;
    }
    const option = allowed[key.slice(2)];
    const parsed = Number(value);
    if (!key.startsWith('--') || !Object.hasOwn(allowed, key.slice(2)) ||
        !/^\d+$/.test(value ?? '') || !Number.isSafeInteger(parsed) || parsed < 1 ||
        parsed > options[option]) throw new QueryError('INVALID_OPTION');
    options[option] = parsed;
  }
  return options;
}

function providerOptions(target, env) {
  const prefix = target.toUpperCase();
  const model = env[`${prefix}_MODEL`]?.trim();
  const apiKey = target === 'ollama' ? undefined : env[`${prefix}_API_KEY`]?.trim();
  if (!model) return { skip: `Set ${prefix}_MODEL` };
  if (target !== 'ollama' && !apiKey) return { skip: `Set ${prefix}_API_KEY` };
  const baseURL = target === 'ollama' ? env.OLLAMA_BASE_URL?.trim() : undefined;
  if (baseURL) {
    let url;
    try { url = new URL(baseURL); } catch { return { skip: 'Invalid OLLAMA_BASE_URL' }; }
    if (!loopback.has(url.hostname)) return { skip: 'OLLAMA_BASE_URL must use loopback' };
  }
  const outputTokenParameter = ['openai', 'deepseek', 'groq'].includes(target)
    ? env[`${prefix}_OUTPUT_TOKEN_PARAMETER`]?.trim() || undefined : undefined;
  return { provider: target, model, apiKey, baseURL, outputTokenParameter };
}

function localDatabaseURL(env) {
  const value = env.TEST12_DATABASE_URL || env.DATABASE_URL;
  if (!value) return { skip: 'Set TEST12_DATABASE_URL for the local synthetic fixture' };
  let url;
  try { url = new URL(value); } catch { return { skip: 'Invalid PostgreSQL fixture URL' }; }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !loopback.has(url.hostname) ||
      url.pathname !== '/eje_test12' || url.search || url.hash) {
    return { skip: 'Use a loopback eje_test12 database URL without query or fragment' };
  }
  return { connectionString: value };
}

async function verifyDatabase(config, loadPg) {
  let Pool;
  try { ({ Pool } = await loadPg()); }
  catch { return { status: 'skipped', reason: 'Optional pg driver unavailable' }; }
  const pool = new Pool({ ...config, connectionTimeoutMillis: 3000, max: 1 });
  try {
    const adapter = createPostgresAdapter({ pool, statementTimeoutMs: 3000, tables: {
      synthetic: { table: 'eje_test_rows', columns: ['amount'], tenantColumn: 'tenant_id',
        authorize: context => context.tenantId === 'synthetic' }
    } });
    const value = await adapter.execute({
      dataset: 'synthetic', context: { tenantId: 'synthetic' }, plan: { op: 'sum', path: 'data', field: 'amount' }
    });
    return { status: String(value) === '216.50' ? 'passed' : 'incorrect' };
  } catch (error) {
    return { status: 'failed', code: error instanceof QueryError ? error.code : 'ADAPTER_NOT_AVAILABLE' };
  } finally {
    await pool.end();
  }
}

export async function runOwnerVerification(options, { env = process.env, transport = fetch,
  loadPg = () => import('pg') } = {}) {
  const totals = { requests: 0, reservedInput: 0, reservedOutput: 0 };
  const results = [];
  for (const target of options.targets) {
    const settings = target === 'postgresql' ? localDatabaseURL(env) : providerOptions(target, env);
    if (settings.skip || !options.live) {
      results.push({ target, status: 'skipped', reason: settings.skip ?? 'Enable dispatch with --live' });
      continue;
    }
    if (target === 'postgresql') {
      results.push({ target, ...await verifyDatabase(settings, loadPg) });
      continue;
    }
    const cases = [];
    let requests = 0;
    let reservedInput = 0;
    let dispatched = false;
    const client = createJsonQueryClient({
      ...settings, cache: false, maxRetries: 0, maxCorrections: 0, timeoutMs: 15_000,
      maxTotalTimeMs: 22_000, maxProviderResponseBytes: 65_536, maxOutputTokens: options.maxOutputPerRequest,
      aiBudget: { maxAICalls: 1, maxPlanningTimeMs: 18_000, maxInputTokensPerCall: 12_000,
        maxTotalInputTokens: 12_000, maxOutputTokensPerCall: options.maxOutputPerRequest,
        maxTotalOutputTokens: options.maxOutputPerRequest },
      fetchImpl(url, init) {
        reservedInput = Buffer.byteLength(init.body, 'utf8') + 128;
        if (requests >= options.maxPerProvider || totals.requests >= options.maxRequests) {
          throw new QueryError('AI_CALL_BUDGET_EXCEEDED');
        }
        if (totals.reservedInput + reservedInput > options.maxInput ||
            totals.reservedOutput + options.maxOutputPerRequest > options.maxOutput) {
          throw new QueryError('TOKEN_BUDGET_EXCEEDED');
        }
        requests++;
        totals.requests++;
        totals.reservedInput += reservedInput;
        totals.reservedOutput += options.maxOutputPerRequest;
        dispatched = true;
        return transport(url, init);
      }
    });
    for (const fixture of fixtures.slice(0, options.maxPerProvider)) {
      dispatched = false;
      let usage;
      let stop = false;
      try {
        const result = await client.ask(rows, fixture.question, { decimalScale: 2 });
        usage = result.metrics;
        cases.push({ status: result.value === fixture.expected ? 'passed' : 'incorrect' });
      } catch (error) {
        usage = error instanceof QueryError ? error.planning : undefined;
        const code = error instanceof QueryError ? error.code : 'PROVIDER_UNAVAILABLE';
        cases.push({ status: dispatched ? 'failed' : 'skipped', code,
          ...(usage && { httpStatuses: usage.providerStatuses }) });
        stop = true;
      }
      if (dispatched) {
        const { inputTokens, outputTokens } = usage ?? {};
        cases.at(-1).inputTokens = inputTokens ?? null;
        cases.at(-1).outputTokens = outputTokens ?? null;
        totals.reservedInput += Math.max((inputTokens ?? 0) - reservedInput, 0);
        totals.reservedOutput += Math.max((outputTokens ?? 0) - options.maxOutputPerRequest, 0);
      }
      if (stop) break;
    }
    const status = cases.find(entry => entry.status !== 'passed')?.status ?? 'passed';
    results.push({ target, status, requests, cases });
  }
  return { limits: { perProvider: options.maxPerProvider, requests: options.maxRequests,
    reservedInput: options.maxInput, reservedOutput: options.maxOutput, outputPerRequest: options.maxOutputPerRequest },
  totals, results };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await runOwnerVerification(ownerOptions(process.argv.slice(2)));
    console.log(JSON.stringify(report, null, 2));
    if (report.results.some(({ status }) => status === 'failed' || status === 'incorrect')) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof QueryError ? error.code : 'TEST12_VERIFICATION_FAILED');
    process.exitCode = 1;
  }
}

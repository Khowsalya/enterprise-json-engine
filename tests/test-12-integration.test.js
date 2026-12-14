import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient, createProviderAdapter } from 'enterprise-json-engine/server';
import { createPostgresAdapter } from 'enterprise-json-engine/postgresql';

const countPlan = { op: 'count', path: 'data' };
const planText = JSON.stringify(countPlan);
const model = 'synthetic-model';
const apiKey = 'synthetic-test-key';
const pricing = { inputPerMillion: 1, outputPerMillion: 2 };
// These amounts also occur in the PostgreSQL verification fixture.
const rows = [{ label: 'synthetic-private-row-a', amount: '100.25' },
  { label: 'synthetic-private-row-b', amount: '116.25' }];
const question = 'Count all rows';
const sumQuestion = 'Sum amount';
const sumText = JSON.stringify({ version: 2, pipeline: [{ op: 'sum', field: 'amount' }] });
const chatResponse = {
  choices: [{ message: { content: planText } }],
  usage: { prompt_tokens: 17, completion_tokens: 7 }
};

const providers = [
  {
    provider: 'gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta/models/synthetic-model:generateContent',
    response: {
      candidates: [{ content: { parts: [{ thought: true, text: 'synthetic thought' }, { text: planText }] } }],
      usageMetadata: { promptTokenCount: 17, candidatesTokenCount: 5, thoughtsTokenCount: 2 }
    }
  },
  { provider: 'openai', url: 'https://api.openai.com/v1/chat/completions', response: chatResponse },
  { provider: 'groq', url: 'https://api.groq.com/openai/v1/chat/completions', response: chatResponse },
  { provider: 'deepseek', url: 'https://api.deepseek.com/v1/chat/completions', response: chatResponse },
  {
    provider: 'openai-compatible',
    baseURL: 'https://planner.example.test/v1',
    url: 'https://planner.example.test/v1/chat/completions',
    response: chatResponse
  },
  {
    provider: 'ollama',
    url: 'http://localhost:11434/api/chat',
    response: { message: { content: planText }, prompt_eval_count: 17, eval_count: 7 }
  }
];

for (const { provider, baseURL, url, response } of providers) {
  test(`Test 12: ${provider} plans through the server client with mocked HTTP`, async () => {
    const requests = [];
    const client = createJsonQueryClient({
      provider, model, baseURL, apiKey: provider === 'ollama' ? undefined : apiKey,
      pricing, maxRetries: 0, maxCorrections: 0, maxOutputTokens: 64,
      fetchImpl(address, request) {
        requests.push({ address, request });
        if (!request.body.includes(sumQuestion)) return Response.json(response);
        const reply = structuredClone(response);
        if (provider === 'gemini') reply.candidates[0].content.parts[1].text = sumText;
        else if (provider === 'ollama') reply.message.content = sumText;
        else reply.choices[0].message.content = sumText;
        return Response.json(reply);
      }
    });
    const result = await client.ask(rows, question);
    assert.equal(result.value, rows.length);
    assert.equal(result.metrics.httpAttempts, 1);
    assert.equal(result.metrics.plannerCalls, 1);
    assert.equal(result.metrics.tokenMeasurementType, 'provider-reported');
    assert.equal(result.metrics.inputTokens, 17);
    assert.equal(result.metrics.outputTokens, 7);
    assert.equal(result.metrics.estimatedCostUSD, 31 / 1e6);
    assert.equal(result.metrics.providerAttempts.length, 1);
    assert.equal(result.metrics.providerAttempts[0].provider, provider);
    assert.equal(result.metrics.providerAttempts[0].model, model);
    assert.equal(result.metrics.providerAttempts[0].status, 200);

    assert.equal(requests.length, 1);
    const { address, request } = requests[0];
    assert.equal(address, url);
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.ok(request.signal instanceof AbortSignal);
    assert.ok(request.body.includes(question));
    assert.ok(request.body.includes('label'));
    assert.ok(rows.every(row => !request.body.includes(row.label)));
    assert.ok(!request.body.includes(apiKey));
    const body = JSON.parse(request.body);
    const headers = new Headers(request.headers);
    if (provider === 'gemini') {
      assert.equal(headers.get('x-goog-api-key'), apiKey);
      assert.equal(headers.get('authorization'), null);
      assert.equal(body.generationConfig.responseMimeType, 'application/json');
      assert.equal(body.generationConfig.maxOutputTokens, 64);
    } else if (provider === 'ollama') {
      assert.equal(headers.get('authorization'), null);
      assert.equal(body.model, model);
      assert.equal(body.stream, false);
      assert.equal(body.format, 'json');
      assert.equal(body.options.num_predict, 64);
    } else {
      assert.equal(headers.get('authorization'), `Bearer ${apiKey}`);
      assert.equal(body.model, model);
      assert.deepEqual(body.response_format, { type: 'json_object' });
      const tokenParameter = provider === 'openai' || provider === 'groq' ? 'max_completion_tokens' : 'max_tokens';
      assert.equal(body[tokenParameter], 64);
    }

    const repeated = await client.ask(rows, question);
    assert.equal(repeated.value, rows.length);
    assert.equal(repeated.metrics.cacheType, 'exact');
    assert.equal(repeated.metrics.httpAttempts, 0);
    assert.equal(requests.length, 1);
    const sum = await client.ask(rows, sumQuestion, { decimalScale: 2 });
    assert.equal(sum.value, '216.50');
    assert.equal(sum.metrics.httpAttempts, 1);
  });
}

test('Test 12: a custom planner feeds the same deterministic execution path', async () => {
  let calls = 0;
  const client = createJsonQueryClient({
    llm(prompt) {
      calls++;
      assert.ok(rows.every(row => !prompt.includes(row.label)));
      return prompt.includes(sumQuestion) ? sumText : planText;
    }
  });
  const result = await client.ask(rows, question);
  assert.equal(result.value, rows.length);
  assert.equal(calls, 1);
  assert.equal(result.metrics.plannerCalls, 1);
  assert.equal(result.metrics.httpAttempts, null);
  assert.equal((await client.ask(rows, sumQuestion, { decimalScale: 2 })).value, '216.50');
});

test('Test 12: token fields and JSON mode follow each fallback target', async () => {
  const events = [];
  const requests = [];
  const adapter = createProviderAdapter({
    provider: 'openai', model: 'explicit-primary', apiKey, maxRetries: 0, maxOutputTokens: 64,
    fallbacks: [
      { provider: 'deepseek', model: 'explicit-fallback', apiKey },
      { provider: 'openai-compatible', model: 'generic-model', baseURL: 'https://planner.example.test/v1',
        outputTokenParameter: 'max_completion_tokens', jsonMode: false }
    ],
    fetchImpl(url, { body, headers }) {
      requests.push({ url, body: JSON.parse(body), headers: new Headers(headers) });
      return requests.length < 3 ? Response.json({}, { status: 503 }) : Response.json(chatResponse);
    }
  });
  assert.equal(await adapter('Return a JSON plan', event => events.push(event)), planText);
  assert.deepEqual(requests.map(({ body }) => body.model), ['explicit-primary', 'explicit-fallback', 'generic-model']);
  assert.equal(requests[0].body.max_completion_tokens, 64);
  assert.equal(requests[1].body.max_tokens, 64);
  assert.equal(requests[2].body.max_completion_tokens, 64);
  assert.equal(requests[2].body.response_format, undefined);
  assert.equal(requests[2].headers.get('authorization'), null);
  assert.deepEqual(events.map(event => event.status), [503, 503, 200]);
});

test('Test 12: switching provider, model, or protocol settings isolates exact plan caches', async () => {
  const visited = [];
  const client = createJsonQueryClient({
    provider: 'openai', model: 'primary-model', apiKey, maxCorrections: 0,
    fetchImpl(url, { body }) {
      visited.push([new URL(url).host, JSON.parse(body).model]);
      return Response.json(chatResponse);
    }
  });
  const other = { provider: 'groq', model: 'other-model' };
  const settings = [undefined, other, { ...other, model: 'second-model' }, { ...other, jsonMode: false }, other, undefined];
  const attempts = [];
  for (const override of settings) attempts.push((await client.ask(rows, question, override)).metrics.httpAttempts);
  assert.deepEqual(attempts, [1, 1, 1, 1, 1, 0]);
  assert.deepEqual(visited, [['api.openai.com', 'primary-model'], ['api.groq.com', 'other-model'],
    ['api.groq.com', 'second-model'], ['api.groq.com', 'other-model'], ['api.groq.com', 'other-model']]);
});

test('Test 12: native and structured refusals cannot publish plans or trigger correction', async () => {
  const fixtures = [
    ['openai', { choices: [{ message: { content: planText, refusal: 'synthetic refusal' } }], usage: chatResponse.usage },
      'PROVIDER_UNAVAILABLE'],
    ['gemini', { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata: { promptTokenCount: 17 } }, 'PROVIDER_UNAVAILABLE'],
    ['ollama', { message: { content: '{"outcome":"cannot_answer"}' } }, 'QUERY_UNSUPPORTED']
  ];
  for (const [provider, response, code] of fixtures) {
    let attempts = 0;
    const client = createJsonQueryClient({
      provider, model, apiKey, maxCorrections: 1,
      fetchImpl: () => { attempts++; return Response.json(response); }
    });
    await assert.rejects(client.ask(rows, question), { code });
    assert.equal(attempts, 1);
    assert.equal(client.cacheSize, 0);
  }
});

test('Test 12: invalid HTTP envelope and invalid plan text fail independently', async () => {
  const fixtures = [
    [() => new Response('invalid envelope'), 'PROVIDER_UNAVAILABLE'],
    [() => Response.json({ choices: [{ message: { content: 'invalid plan' } }] }), 'INVALID_QUERY_PLAN']
  ];
  for (const [fetchImpl, code] of fixtures) {
    const client = createJsonQueryClient({ provider: 'openai', model, apiKey,
      maxRetries: 0, maxCorrections: 0, fetchImpl });
    await assert.rejects(client.ask(rows, question), { code });
    assert.equal(client.cacheSize, 0);
  }
});

test('Test 12: authentication failures stop the chain and redact the provider body', async () => {
  for (const status of [401, 403]) {
    let calls = 0;
    const adapter = createProviderAdapter({
      provider: 'openai', model, apiKey, maxRetries: 2,
      fallbacks: [{ provider: 'ollama', model }],
      fetchImpl: () => { calls++; return Response.json({ message: 'synthetic-private-provider-body' }, { status }); }
    });
    const attempts = [];
    await assert.rejects(adapter(question, event => attempts.push(event)), { code: 'PROVIDER_UNAVAILABLE' });
    assert.equal(calls, 1);
    assert.equal(attempts[0].status, status);
    assert.ok(!JSON.stringify(attempts).includes('synthetic-private-provider-body'));
  }
});

test('Test 12: timeout aborts the first transport and caller cancellation stops failover', async () => {
  const events = [];
  const controller = new AbortController();
  let calls = 0;
  const waitForAbort = signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const adapter = createProviderAdapter({
      provider: 'openai', model, apiKey, timeoutMs: 20, maxRetries: 0,
      fallbacks: [{ provider: 'ollama', model }],
      fetchImpl: (_, { signal }) => ++calls === 1 ? waitForAbort(signal)
        : Response.json({ message: { content: planText } })
    });
    assert.equal(await adapter(question, event => events.push(event)), planText);
    assert.deepEqual(events.map(event => event.failureCode), ['PROVIDER_TIMEOUT', undefined]);
    let cancelledCalls = 0;
    const cancelled = createProviderAdapter({
      provider: 'ollama', model, signal: controller.signal, maxRetries: 2,
      fallbacks: [{ provider: 'openai', model, apiKey }],
      fetchImpl: (_, { signal }) => {
        cancelledCalls++;
        const pending = waitForAbort(signal);
        queueMicrotask(() => controller.abort());
        return pending;
      }
    });
    await assert.rejects(cancelled(question), { code: 'QUERY_CANCELLED' });
    assert.equal(cancelledCalls, 1);
  } finally {
    clearTimeout(keepAlive);
  }
});

test('Test 12: retries and fallback share call, estimated input, and reserved output ceilings', async () => {
  const cases = [
    [{ maxAICalls: 2 }, 'AI_CALL_BUDGET_EXCEEDED'],
    [{ maxTotalInputTokens: 2 }, 'TOKEN_BUDGET_EXCEEDED'],
    [{ maxTotalOutputTokens: 16 }, 'TOKEN_BUDGET_EXCEEDED']
  ];
  for (const [limits, code] of cases) {
    const destinations = [];
    const adapter = createProviderAdapter({
      provider: 'openai', model, apiKey, maxRetries: 0, maxOutputTokens: 8,
      fallbacks: [{ provider: 'groq', model, apiKey }, { provider: 'ollama', model }],
      countTokens: () => 1, aiBudget: { maxAICalls: 3, ...limits },
      fetchImpl: url => { destinations.push(new URL(url).host); return Response.json({}, { status: 503 }); }
    });
    await assert.rejects(adapter(question), { code });
    assert.deepEqual(destinations, ['api.openai.com', 'api.groq.com']);
  }
  let attempts = 0;
  const adapter = createProviderAdapter({
    provider: 'openai', model, apiKey, maxRetries: 1, retryDelayMs: 0,
    aiBudget: { maxAICalls: 2 }, fallbacks: [{ provider: 'ollama', model }],
    fetchImpl: () => { attempts++; return Response.json({}, { status: 503 }); }
  });
  await assert.rejects(adapter(question), { code: 'AI_CALL_BUDGET_EXCEEDED' });
  assert.equal(attempts, 2);
});

test('Test 12: reported input above an estimate prevents a subsequent fallback over the global budget', async () => {
  const events = [];
  const adapter = createProviderAdapter({
    provider: 'openai', model, apiKey, maxRetries: 0, maxOutputTokens: 8,
    fallbacks: [{ provider: 'ollama', model }], countTokens: () => 4,
    aiBudget: { maxTotalInputTokens: 10 },
    fetchImpl: () => Response.json({ usage: { prompt_tokens: 7, completion_tokens: 0 } })
  });
  await assert.rejects(adapter(question, event => events.push(event)), { code: 'TOKEN_BUDGET_EXCEEDED' });
  assert.deepEqual(events.map(event => [event.provider, event.inputTokens]), [['openai', 7]]);
});

test('Test 12: reported input above the estimate is charged at the active provider rate', async () => {
  const adapter = createProviderAdapter({
    provider: 'openai', model, apiKey, pricing, maxRetries: 0, maxOutputTokens: 8, countTokens: () => 4,
    aiBudget: { maxCostUSD: 22 / 1e6 },
    fetchImpl: () => Response.json(chatResponse)
  });
  const attempts = [];
  await assert.rejects(adapter(question, event => attempts.push(event)), { code: 'COST_BUDGET_EXCEEDED' });
  assert.equal(attempts[0].estimatedCostUSD, 31 / 1e6);
  assert.equal(attempts[0].failureCode, 'COST_BUDGET_EXCEEDED');
});

test('Test 12: a registered PostgreSQL aggregate reaches the pool with mandatory restrictions', async () => {
  const commands = [];
  const released = [];
  const planning = [];
  const tenantId = 'tenant-alpha';
  const department = 'synthetic finance';
  const dateRange = ['2026-10-01', '2026-11-01'];
  const adapter = createPostgresAdapter({
    referenceClock: () => Date.parse('2026-12-01T00:00:00Z'),
    statementTimeoutMs: 400,
    pool: {
      async connect() {
        return {
          async query(command) {
            commands.push(command);
            return { rows: [{ value: '216.50' }] };
          },
          release(discard) { released.push(discard); }
        };
      }
    },
    tables: {
      purchases: {
        schema: 'reporting',
        table: 'purchases',
        columns: ['amount', 'department', 'ordered_at'],
        tenantColumn: 'tenant_id',
        dateColumn: 'ordered_at',
        dateColumnType: 'date',
        historicalPolicy: { timeZone: 'UTC', defaultWindowMonths: 6, maxWindowMonths: 6 },
        rowColumns: ['department'],
        rowConstraints: () => [{ column: 'department', value: department }],
        authorize: context => context.tenantId === tenantId
      }
    }
  });
  const client = createJsonQueryClient({
    planDatabaseQuery(context) {
      planning.push(context);
      return { version: 2, dataset: 'purchases', pipeline: [{ op: 'sum', field: 'amount' }] };
    }
  });
  client.registerDataset({ id: 'purchases', adapter, source: 'postgresql', complete: true });
  const request = { dataset: 'purchases', question: 'Calculate the procurement report',
    scope: 'dateRange', parameters: { dateRange } };

  await assert.rejects(client.ask({ ...request, context: { tenantId: 'tenant-beta' } }),
    { code: 'ACCESS_DENIED' });
  assert.equal(planning.length, 0);
  assert.equal(commands.length, 0);

  const result = await client.ask({ ...request, context: { tenantId } });
  assert.equal(result.value, '216.50');
  assert.equal(result.metrics.executionLocation, 'postgresql');
  assert.equal(result.scope, 'dateRange');
  assert.equal(result.completeness, 'complete');
  assert.equal(planning.length, 1);
  assert.equal(planning[0].dataset, 'purchases');
  assert.equal(planning[0].historicalScope.timeZone, 'UTC');

  assert.equal(commands.length, 4);
  assert.equal(commands[0], 'BEGIN READ ONLY');
  assert.equal(commands[1].text, "SELECT set_config('statement_timeout', $1, true)");
  const timeout = Number(commands[1].values[0]);
  assert.ok(timeout > 0 && timeout <= 400);
  const aggregate = commands[2];
  assert.match(aggregate.text, /SUM\("amount"\)/);
  assert.ok(aggregate.text.includes('FROM "reporting"."purchases"'));
  assert.ok(aggregate.text.includes('"tenant_id" = $1'));
  assert.ok(aggregate.text.includes('"department" IS NOT DISTINCT FROM $2'));
  assert.ok(aggregate.text.includes('"ordered_at" >= $3::date AND "ordered_at" < $4::date'));
  assert.ok(!aggregate.text.includes(tenantId) && !aggregate.text.includes(department));
  assert.deepEqual(aggregate.values, [tenantId, department, ...dateRange, 1001]);
  assert.equal(commands[3], 'COMMIT');
  assert.deepEqual(released, [false]);
});

test('Test 12: PostgreSQL never dispatches a non-DSL planner reply and sanitizes driver failures', async () => {
  let connections = 0;
  const stages = [];
  const adapter = createPostgresAdapter({
    pool: { async connect() {
      connections++;
      return {
        async query(query) {
          if (typeof query === 'string') { stages.push(query); return { rows: [] }; }
          throw Error('synthetic credential string from driver internals');
        },
        release(discard) { stages.push(discard); }
      };
    } },
    tables: { report: { table: 'report', columns: ['amount'], tenantColumn: 'tenant_id', authorize: () => true } }
  });
  let reply = 'invalid non-DSL output';
  const client = createJsonQueryClient({ planDatabaseQuery: () => reply });
  client.registerDataset({ id: 'report', source: 'postgresql', adapter });
  const request = { dataset: 'report', scope: 'entireTable', context: { tenantId: 'synthetic' },
    question: 'Prepare the procurement report' };
  await assert.rejects(client.ask(request), { code: 'INVALID_QUERY_PLAN' });
  assert.equal(connections, 0);
  reply = countPlan;
  await assert.rejects(client.ask(request), error => error.code === 'ADAPTER_NOT_AVAILABLE' &&
    error.message === 'ADAPTER_NOT_AVAILABLE' && !JSON.stringify(error).includes('synthetic credential'));
  assert.deepEqual(stages, ['BEGIN READ ONLY', 'ROLLBACK', false]);
});

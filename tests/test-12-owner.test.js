import assert from 'node:assert/strict';
import test from 'node:test';
import { ownerOptions, runOwnerVerification } from '../benchmarks/test-12-owner.js';

const cloudEnv = { OPENAI_MODEL: 'synthetic-openai', OPENAI_API_KEY: 'synthetic-credential-one',
  GROQ_MODEL: 'synthetic-groq', GROQ_API_KEY: 'synthetic-credential-two' };
const denyTransport = () => assert.fail('Unexpected network dispatch');

test('Test 12 owner preflight explicitly skips unconfigured and disabled integrations', async () => {
  const report = await runOwnerVerification(ownerOptions([]), { env: cloudEnv, transport: denyTransport,
    loadPg: denyTransport });
  assert.equal(report.results.length, 6);
  assert.equal(report.totals.requests, 0);
  assert.deepEqual(report.results.map(result => result.status), Array(6).fill('skipped'));
  assert.equal(report.results.find(result => result.target === 'openai').reason, 'Enable dispatch with --live');
  assert.equal(report.results.find(result => result.target === 'deepseek').reason, 'Set DEEPSEEK_MODEL');
});

test('Test 12 owner runner stops a provider on quota and enforces the shared dispatch ceiling', async () => {
  const visits = [];
  const env = { ...cloudEnv, DEEPSEEK_MODEL: 'synthetic-deepseek', DEEPSEEK_API_KEY: 'synthetic-credential-three' };
  const report = await runOwnerVerification(ownerOptions(['--live', '--targets=openai,groq,deepseek', '--max-requests=3']), {
    env,
    transport(url, request) {
      visits.push(new URL(url).host);
      if (url.includes('openai.com')) return Response.json({ detail: 'synthetic quota body' }, { status: 429 });
      const content = request.body.includes('Sum amount')
        ? '{"version":2,"pipeline":[{"op":"sum","field":"amount"}]}' : '{"op":"count","path":"data"}';
      return Response.json({
        choices: [{ message: { content } }], usage: { prompt_tokens: 40, completion_tokens: 15 }
      });
    }
  });
  assert.deepEqual(visits, ['api.openai.com', 'api.groq.com', 'api.groq.com']);
  assert.equal(report.totals.requests, 3);
  assert.equal(report.results[0].cases[0].code, 'PROVIDER_RATE_LIMITED');
  assert.deepEqual(report.results[0].cases[0].httpStatuses, [429]);
  assert.deepEqual(report.results[1].cases.map(entry => [entry.inputTokens, entry.outputTokens]), [[40, 15], [40, 15]]);
  assert.equal(report.results[2].cases[0].code, 'AI_CALL_BUDGET_EXCEEDED');
  assert.ok(!JSON.stringify(report).includes('synthetic-credential'));
  assert.ok(!JSON.stringify(report).includes('synthetic quota body'));
});

test('Test 12 owner runner applies token limits before I/O and skips remote databases', async () => {
  for (const maximum of ['--max-input=1', '--max-output=1']) {
    const report = await runOwnerVerification(ownerOptions(['--live', '--targets=openai,postgresql', maximum]), {
      env: { ...cloudEnv, TEST12_DATABASE_URL: 'postgresql://test:synthetic-secret@outside.example/eje_test12' },
      transport: denyTransport, loadPg: denyTransport
    });
    assert.equal(report.totals.requests, 0);
    assert.equal(report.results[0].cases[0].code, 'TOKEN_BUDGET_EXCEEDED');
    assert.equal(report.results[1].status, 'skipped');
    assert.ok(!JSON.stringify(report).includes('synthetic-secret'));
  }
  assert.throws(() => ownerOptions(['--max-per-provider=3']), { code: 'INVALID_OPTION' });
  assert.throws(() => ownerOptions(['--targets=gemini,gemini']), { code: 'INVALID_OPTION' });
});

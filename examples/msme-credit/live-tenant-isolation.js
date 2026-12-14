// Offline: node examples/msme-credit/live-tenant-isolation.js
// Opt-in:  node examples/msme-credit/live-tenant-isolation.js --live
import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { createJsonQueryClient } from 'enterprise-json-engine/server';
import { livePlanningLimits, startLiveDiagnostics } from './planning-diagnostics.js';

export const dataset = 'msme-applicants';
export const bankA = 'synthetic-bank-a';
export const bankB = 'synthetic-bank-b';
export const question = 'What is the sum of loanAmount over all visible applicants?';
export const pipeline = (...stages) => ({ version: 2, pipeline: stages });
export const sum = pipeline({ op: 'sum', field: 'loanAmount' });
export const allRows = { op: 'get', path: 'data' };

function applicant(tenantId, branch, assignedTo, label, loanAmount, sector, extra) {
  return Object.freeze({ tenantId, branch, assignedTo, applicantId: `SYNTHETIC_${label}_APPLICANT`,
    loanAmount, sector, ...extra });
}

export const applicants = Object.freeze([
  applicant(bankA, 'North', 'a-reviewer', 'A_NORTH_1', 12_000, 'Retail'),
  applicant(bankA, 'North', 'a-other-reviewer', 'A_NORTH_2', 28_000, 'Services'),
  applicant(bankA, 'South', 'a-south', 'A_SOUTH_1', 500, 'A-south-only',
    { aSouthRiskNote: 'SYNTHETIC_A_SOUTH_RISK_VALUE' }),
  applicant(bankA, 'South', 'a-south', 'A_SOUTH_2', 90_000, 'Services'),
  applicant(bankB, 'North', 'b-reviewer', 'B_NORTH_1', 30_000, 'Retail'),
  applicant(bankB, 'North', 'b-other-reviewer', 'B_NORTH_2', 60_000, 'Services'),
  applicant(bankB, 'East', 'b-east', 'B_EAST_1', 410_000, 'B-east-only',
    { bEastRiskNote: 'SYNTHETIC_B_EAST_RISK_VALUE' })
]);

export const fieldDescriptions = Object.freeze({
  loanAmount: 'Requested loan principal in INR',
  aSouthRiskNote: 'SYNTHETIC_A_SOUTH_RISK_DESCRIPTION',
  bEastRiskNote: 'SYNTHETIC_B_EAST_RISK_DESCRIPTION'
});

export function createTenantHost() {
  // These session IDs stand in for sessions already authenticated by the host.
  // The host looks up the context. Body and query parameters never create a grant.
  const sessions = new Map([
    ['a-underwriter', { tenantId: bankA, branch: 'North', userId: 'a-underwriter',
      role: 'underwriter', authorizationScope: 'north-underwriter-v1' }],
    ['a-reviewer', { tenantId: bankA, branch: 'North', userId: 'a-reviewer',
      role: 'reviewer', authorizationScope: 'north-a-reviewer-v1' }],
    ['b-underwriter', { tenantId: bankB, branch: 'North', userId: 'b-underwriter',
      role: 'underwriter', authorizationScope: 'north-underwriter-v1' }],
    ['a-admin', { tenantId: bankA, userId: 'a-admin', role: 'admin', authorizationScope: 'a-admin-v1' }],
    ['b-admin', { tenantId: bankB, userId: 'b-admin', role: 'admin', authorizationScope: 'b-admin-v1' }]
  ].map(([session, grant]) => [session, Object.freeze(grant)]));

  const authorize = context => Boolean(context && sessions.get(context.userId) === context);
  function rowFilter(row, context) {
    return authorize(context) && row.tenantId === context.tenantId &&
      (context.role === 'admin' || row.branch === context.branch &&
        (context.role === 'underwriter' || row.assignedTo === context.userId));
  }

  return {
    authorize,
    contextFor: session => sessions.get(session),
    revoke: session => sessions.delete(session),
    register(client, { id = dataset, data = applicants, tenantId, schema,
      metadataPolicy = () => ({ fieldDescriptions: { loanAmount: fieldDescriptions.loanAmount } }) } = {}) {
      client.registerDataset({ id, data, tenantId, schema, version: '7', complete: true,
        authorize, rowFilter, metadataPolicy, policy: { deniedPaths: ['data[*].tenantId', 'data[*].assignedTo'] } });
    }
  };
}

export function providerClient(options) {
  return createJsonQueryClient({ provider: 'gemini', model: 'synthetic-model', apiKey: 'synthetic-key',
    maxRetries: 0, maxCorrections: 0, schemaInference: 'exhaustive', requireCompleteSchema: true,
    pruneSchema: false, telemetry: true, fieldDescriptions, ...options });
}

export function markersForRows(rows) {
  return rows.flatMap(({ applicantId, sector, aSouthRiskNote, bEastRiskNote }) => [
    applicantId, aSouthRiskNote, bEastRiskNote, sector.endsWith('-only') ? sector : undefined
  ].filter(Boolean));
}

export function assertAbsent(value, markers, surface) {
  const rendered = typeof value === 'string' ? value : inspect(value, {
    depth: null, showHidden: true, maxArrayLength: null, maxStringLength: null, customInspect: false
  });
  for (const [index, marker] of markers.entries()) {
    assert.equal(rendered.includes(marker), false, `${surface} exposed synthetic marker ${index + 1}`);
  }
}

export function parseProviderBody(body) {
  const envelope = JSON.parse(body);
  const [{ parts: [{ text: prompt }] }] = envelope.contents;
  const [instructions, contextLine, ...suffix] = prompt.split('\n');
  delete envelope.contents[0].parts[0].text;
  return { context: JSON.parse(contextLine), instructions, suffix, envelope };
}

export function assertNorthPrompt(body, expectedQuestion, parameterTypes) {
  const { context: { question: sentQuestion, ...context }, ...rest } = parseProviderBody(body);
  assert.equal(sentQuestion, expectedQuestion);
  // Raw row values should stay local even when they belong to the caller.
  assertAbsent({ context, ...rest }, [bankA, bankB, ...markersForRows(applicants),
    'aSouthRiskNote', 'bEastRiskNote', fieldDescriptions.aSouthRiskNote, fieldDescriptions.bEastRiskNote],
  'Provider body outside caller question');
  assert.deepEqual(context.schema, { type: 'array', items: { type: 'object', properties: {
    applicantId: { type: 'string' }, branch: { type: 'string' }, loanAmount: { type: 'number' },
    sector: { type: 'string' }
  } } });
  assert.deepEqual(context.descriptions, { loanAmount: fieldDescriptions.loanAmount });
  assert.deepEqual(context.schemaStatus, { complete: true, reasons: [], mode: 'exhaustive' });
  assert.deepEqual(context.parameterTypes, parameterTypes);
  const expectedKeys = ['descriptions', 'schema', 'schemaStatus'];
  if (parameterTypes) expectedKeys.push('parameterTypes');
  assert.deepEqual(Object.keys(context).sort(), expectedKeys.sort());
}

function runExample(live) {
  const expected = [['a-underwriter', 40_000], ['b-underwriter', 90_000], ['a-reviewer', 12_000]];
  test('Offline MSME tenant and role smoke', async () => {
    const host = createTenantHost();
    const client = providerClient({ fetchImpl: async (_url, { body }) => {
      assertNorthPrompt(body, question);
      return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(sum) }] } }] });
    } });
    host.register(client);
    for (const [session, total] of expected) {
      const request = { dataset, question, context: host.contextFor(session) };
      const first = await client.ask(request);
      assert.equal(first.value, total);
      assert.equal(first.cached, false);
      assert.deepEqual(first.plan, sum);
      assert.equal((await client.ask(request)).metrics.cacheType, 'exact');
    }
    await assert.rejects(client.ask({ dataset, question }), { code: 'ACCESS_DENIED' });
  });

  test('Live Gemini tenant and role smoke', { skip: !live && 'Enable with --live' }, async t => {
    const { GEMINI_API_KEY: apiKey, GEMINI_MODEL: model } = process.env;
    assert.ok(apiKey && model, 'Set GEMINI_API_KEY and GEMINI_MODEL in the environment');
    const bodies = [];
    const host = createTenantHost();
    const client = providerClient({ apiKey, model, ...livePlanningLimits,
      async fetchImpl(url, init) {
        bodies.push(init.body);
        // Check the outgoing body before it can reach the live endpoint.
        assertNorthPrompt(init.body, question);
        return fetch(url, init);
      }
    });
    host.register(client);
    const forbidden = [bankA, bankB, ...markersForRows(applicants), 'aSouthRiskNote', 'bEastRiskNote'];
    for (const [session, total] of expected) {
      await t.test(session, async () => {
        const start = bodies.length;
        const request = { dataset, question, context: host.contextFor(session) };
        let diagnostics = startLiveDiagnostics(client);
        const outcome = await client.ask(request).then(result => ({ result }), error => ({ error }));
        try {
          assert.equal(bodies.length, start + 1);
          // Adapter normalization can hide an assertion in the fetch callback.
          assertNorthPrompt(bodies[start], question);
          assertAbsent(outcome, forbidden, 'Live result or error');
          assert.ok(!outcome.error, 'Gemini planning failed');
          assert.ok(outcome.result.value === total, 'Incorrect cold total');
          assert.equal(outcome.result.cached, false);
          diagnostics = startLiveDiagnostics(client);
          const warm = await client.ask(request);
          assert.equal(warm.metrics.cacheType, 'exact');
          assert.ok(warm.value === total, 'Incorrect cached total');
          assertAbsent(warm, forbidden, 'Live cached result');
          assert.equal(bodies.length, start + 1);
        } catch (error) {
          t.diagnostic(JSON.stringify(diagnostics(outcome.error ?? error)));
          throw error;
        }
      });
    }
    await assert.rejects(client.ask({ dataset, question }), { code: 'ACCESS_DENIED' });
    assert.equal(bodies.length, expected.length);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runExample(process.argv.includes('--live'));
}

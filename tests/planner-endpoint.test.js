import test from 'node:test';
import assert from 'node:assert/strict';
import { createPlannerHandler } from '../src/server/planner.js';

test('planner endpoint authenticates and accepts only dataset identity and question', async () => {
  let calls = 0;
  const handler = createPlannerHandler({
    authenticate: request => request.headers.get('X-Test-Identity'),
    authorize: (identity, id) => identity === 'reader' && id === 'table' && { tenantId: 'synthetic' },
    plan: ({ context }) => {
      assert.equal(context.tenantId, 'synthetic');
      calls++;
      return { op: 'count', path: 'data' };
    }
  });
  const request = (body, identity) => new Request('https://example.test/planner', {
    method: 'POST', body: JSON.stringify(body),
    headers: identity ? { 'X-Test-Identity': identity } : {}
  });
  const input = { datasetId: 'table', question: 'count rows' };
  assert.equal((await handler(request(input))).status, 401);
  assert.equal((await handler(request(input, 'other'))).status, 403);
  assert.equal((await handler(request({ ...input, schema: {} }, 'reader'))).status, 400);
  assert.deepEqual(await (await handler(request(input, 'reader'))).json(), { op: 'count', path: 'data' });
  assert.equal(calls, 1);
});

test('planner endpoint applies trusted field policy before returning a plan', async () => {
  const handler = createPlannerHandler({
    authenticate: () => 'user',
    authorize: () => ({ deniedPaths: ['data[*].restricted'] }),
    plan: () => ({ version: 2, pipeline: [
      { op: 'filter', field: 'restricted', operator: 'eq', value: 'SYNTHETIC_LITERAL' }, { op: 'count' }
    ] })
  });
  const response = await handler(new Request('https://example.test/planner', {
    method: 'POST', body: JSON.stringify({ datasetId: 'table', question: 'Count matches' })
  }));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { code: 'ACCESS_DENIED' });
});
test('planner endpoint derives historical metadata from host policy and denies unapproved full history', async () => {
  let calls = 0;
  const handler = createPlannerHandler({
    authenticate: () => 'user',
    authorize: () => ({}),
    referenceClock: () => Date.parse('2026-12-01T00:00:00Z'),
    historicalPolicy: () => ({ timeZone: 'UTC', maxWindowMonths: 6 }),
    plan({ historicalScope }) {
      calls++;
      assert.equal(historicalScope.timeZone, 'UTC');
      assert.equal(historicalScope.mode, 'rolling');
      return { op: 'count', path: 'data' };
    }
  });
  const ask = question => handler(new Request('https://example.test/planner', {
    method: 'POST', body: JSON.stringify({ datasetId: 'orders', question })
  }));
  assert.equal((await ask('Count full history')).status, 403);
  assert.equal((await ask('Count the last 7 months')).status, 400);
  assert.equal((await ask('Count the last 3 months')).status, 200);
  assert.equal(calls, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createJsonQueryClient } from '../src/server/index.js';
import { createPostgresAdapter } from '../src/server/postgresql.js';
import { livePlanningLimits, startLiveDiagnostics } from '../examples/msme-credit/planning-diagnostics.js';

const enabled = process.env.EJE_RUN_LIVE === '1';
for (const provider of ['gemini', 'openai', 'ollama']) {
  const prefix = provider.toUpperCase();
  const model = enabled ? process.env[prefix + '_MODEL'] : undefined;
  const apiKey = enabled && provider !== 'ollama' ? process.env[prefix + '_API_KEY'] : undefined;
  const available = enabled && model && (provider === 'ollama' || apiKey);
  test('live ' + provider, { skip: available ? false : 'Opt-in provider configuration unavailable' }, async t => {
    const client = createJsonQueryClient({ provider, model, apiKey,
      ...livePlanningLimits, maxRetries: 0, telemetry: true });
    const diagnostics = startLiveDiagnostics(client);
    try {
      const result = await client.ask([1, 2, 3], 'Count the rows in the dataset.');
      assert.ok(result.value === 3, 'Incorrect row count');
    } catch (error) {
      t.diagnostic(JSON.stringify(diagnostics(error)));
      throw error;
    }
  });
}

test('live PostgreSQL', {
  skip: enabled && process.env.DATABASE_URL ? false : 'Opt-in PostgreSQL infrastructure unavailable'
}, async () => {
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const adapter = createPostgresAdapter({ pool, tables: {
      synthetic: { table: 'eje_test_rows', columns: ['amount'], tenantColumn: 'tenant_id',
        authorize: context => context.tenantId === 'synthetic' }
    } });
    const result = await adapter.execute({
      dataset: 'synthetic', context: { tenantId: 'synthetic' },
      plan: { op: 'sum', path: 'data', field: 'amount' }
    });
    assert.equal(String(result), '3');
  } finally {
    await pool.end();
  }
});

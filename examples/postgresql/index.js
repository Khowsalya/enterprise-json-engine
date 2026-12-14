import { createPostgresAdapter } from '../../src/server/postgresql.js';

export async function supplierTotal(pool, identity, window) {
  const adapter = createPostgresAdapter({
    pool,
    tables: {
      purchases: {
        table: 'purchases', columns: ['supplier', 'amount'], tenantColumn: 'tenant_id',
        dateColumn: 'ordered_at', dateColumnType: 'timestamptz',
        historicalPolicy: { timeZone: 'Asia/Kolkata', defaultWindowMonths: 6, maxWindowMonths: 6 },
        authorize: context => context.canReadPurchases === true
      }
    }
  });
  return adapter.execute({
    dataset: 'purchases', context: identity, dateRange: window,
    plan: { op: 'sum', path: 'data', field: 'amount' }
  });
}
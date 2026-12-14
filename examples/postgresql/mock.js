import assert from 'node:assert/strict';
import { supplierTotal } from './index.js';

const requests = [];
const pool = {
  async connect() {
    return {
      async query(request) {
        requests.push(request);
        return { rows: [{ value: '216.50' }] };
      },
      release() {}
    };
  }
};
const amount = await supplierTotal(pool, { tenantId: 'synthetic', canReadPurchases: true });
assert.equal(amount, '216.50');
assert.equal(requests[0], 'BEGIN READ ONLY');
assert.match(requests[2].text, /SUM\("amount"\)/);
assert.equal(requests[2].values[0], 'synthetic');
console.log('Mock PostgreSQL aggregate:', amount);
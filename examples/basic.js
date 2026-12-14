import { createJsonQueryClient } from '../src/index.js';
import { livePlanningLimits, startLiveDiagnostics } from './msme-credit/planning-diagnostics.js';

const client = createJsonQueryClient({ model: process.env.GEMINI_MODEL, ...livePlanningLimits,
  deniedPaths: ['data.loans[*].pan'], fieldDescriptions: { 'data.loans[*].amount': 'Loan amount in INR' },
  decimalScale: 2, telemetry: true });
const loans = [{ amount: '100.25', status: 'approved', pan: 'synthetic' }, { amount: '200.50', status: 'approved' }];
const diagnostics = startLiveDiagnostics(client);
try {
  console.log(await client.ask({ loans }, 'Total approved loan amount'));
} catch (error) {
  console.error(JSON.stringify(diagnostics(error)));
  process.exitCode = 1;
}

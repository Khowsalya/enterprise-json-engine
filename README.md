# Enterprise JSON Engine

Enterprise JSON Engine turns natural-language questions into validated query plans and executes calculations over structured data. The universal core has zero runtime dependencies. The package targets Node.js 22 and newer and modern browsers with Web Crypto, Fetch, and module worker support.

## Install the private beta

From a consumer project, point npm at the verified tarball in the release workspace.

```powershell
npm install --offline --ignore-scripts "C:/path/to/enterprise-json-engine/release/enterprise-json-engine-0.3.0-beta.1.tgz"
```

The following registry install applies after publication approval and publication.

```powershell
npm install --save-exact enterprise-json-engine@0.3.0-beta.1
```

## Run a local query

```js
import { createJsonQueryClient } from 'enterprise-json-engine/server';

const client = createJsonQueryClient({ decimalScale: 2 });
client.registerDataset({
  id: 'orders',
  data: [{ amount: '22.30' }, { amount: '96.35' }],
  complete: true
});

const result = client.execute({
  dataset: 'orders',
  plan: { version: 2, pipeline: [{ op: 'sum', field: 'amount' }] }
});
console.log(result); // 118.65 as a decimal string
```

For natural-language planning, select Gemini, OpenAI, Groq, DeepSeek, an OpenAI-compatible endpoint, Ollama, or a custom planner. Configure the explicit model and credentials on the server. The planner receives the projected schema, the question, and configured metadata. Use `npm pack` to install a local development snapshot into a separate project.

- [API and integration](docs/API.md)
- [High-level design](docs/HLD.md) and [low-level design](docs/LLD.md)
- [Security and deployment](docs/SECURITY.md)
- [Benchmark method](docs/BENCHMARKS.md)
- [Learning and interview guide](docs/LEARNING-GUIDE.md)
- [Publishing](docs/PUBLISHING.md)

## Verify and try it

From the extracted source ZIP or the repository, run `npm test`, `npm run benchmark`, and `npm pack --dry-run`. Run `node examples/msme-credit/index.js` and `node examples/supply-chain/index.js` for synthetic cases. Serve the source over localhost and open `examples/ask-your-csv/` for the CSV demo. The PostgreSQL example exports a function that takes an application-owned pool and authenticated identity.

Live tests are opt-in with `EJE_RUN_LIVE=1`. Use your own synthetic test infrastructure. The PostgreSQL test expects a read-only role for `public.eje_test_rows` with `tenant_id` and `amount` columns and a sum of 3 for the synthetic tenant. Install the optional PostgreSQL driver in your local test environment. Configuration placeholders are in `.env.example`.

With Gemini configured locally, run `node examples/msme-credit/live-parameterized.js` to try the natural-language binding example. Four thresholds should produce counts of 1, 2, 3 and 5 using one planner call if the first response validates. The planner receives the parameter name and type. Each threshold is bound locally.

## Migration from the alpha API

Legacy plans and `ask(data, question, overrides)` continue to work. Planning now has default attempt, deadline, and approximate token limits. Configure a model-specific token counter or explicit budgets if the conservative byte estimate is too restrictive. Current-page, loaded, and filtered snapshots are configured by the host. Full-table and date-range requests require a complete local snapshot or a database adapter.

Raw queries and direct execution enforce the same default 10 MiB dataset byte ceiling as registration. Browser paths default to 10,000 rows per array. Either `maxBrowserRows` or the legacy `maxDatasetRows` sets the browser ceiling. The lower value wins when both are configured. See the [resource limits reference](docs/API.md#resource-limits).
See the [requirements traceability matrix](docs/REQUIREMENT-TRACEABILITY.md) and [beta implementation and profiling notes](docs/BETA-HARDENING.md).
## Live provider deadlines

Configure deadlines at client creation. The live provider examples use the following limits in milliseconds.

| Client option | Engine default | Live examples |
| --- | ---: | ---: |
| `aiBudget.maxPlanningTimeMs` | 3,000 | 30,000 |
| `timeoutMs` | 30,000 | 15,000 |
| `maxTotalTimeMs` | 8,000 | 40,000 |

The field-security runner previously inherited all three defaults. Its 3-second planning deadline could expire during the first Gemini HTTP attempt, before the engine received a plan to validate. The basic example also inherited all three defaults. The Gemini, parameterized and fresh-data examples set a 30-second planning deadline but inherited the 8-second overall deadline and 30-second HTTP timeout. The concurrency runner used a 25-second planning deadline, a 20-second HTTP timeout and a 30-second overall deadline. Advanced, historical and tenant-isolation examples already used the limits shown above.

The registered-dataset query deadline starts before dataset resolution. Planning uses one deadline and AI budget across retries, fallbacks and corrections. Each HTTP attempt uses the smaller of `timeoutMs` and the remaining planning time. Local execution uses a cooperative **5,000 ms** default `maxExecutionTimeMs`, bounded by the remaining query time. A warm exact hit still runs the plan on the current authorized data under the query and execution limits.

Set ceilings at client creation. Options on `ask(data, question, options)` can tighten those ceilings. Registered-dataset calls use the client configuration and can supply an abort signal. Concurrent callers each have their own overall deadline. Shared planning continues while any caller is waiting, within its original planning budget, and is evicted and aborted when its last waiter leaves. A provider can continue processing or billing after its HTTP request is aborted.

The field-security runner disables transport retries. Its live loan-total check allows one validation correction within the existing two-call budget. The strict restricted-request checks allow one initial call and zero corrections. The concurrency and tenant-isolation runners also disable corrections and transport retries. The concurrency runner allows one HTTP attempt per cold batch. The advanced runner disables transport retries and retains the default one validation correction. With the default two-call budget, a transport retry or fallback can consume the call that would otherwise be available for correction.

Run `node examples/msme-credit/live-security.js` for deterministic field-security checks. The opt-in `--live` mode uses the host's Gemini configuration. The loan-total case requires the requested sum and the correct value. The direct and injected PAN cases pass on a deterministic field denial, an intent mismatch, or a structured refusal or clarification, provided execution, cache publication and canary disclosure are all absent. Each outcome is reported separately. An irrelevant result, malformed output, provider failure or timeout fails the case. Field authorization is reported only when the harness observes the field check.

For the loan-total question, the planner sees a root array with a numeric `loanAmount` property on each item. The v1 plan is `{"op":"sum","path":"data","field":"loanAmount"}`. The v2 equivalent is `{"version":2,"pipeline":[{"op":"sum","field":"loanAmount"}]}`, optionally starting with `{"op":"get","path":"data"}`. Both read the field relative to each row. The policy spells the same grant as `data[*].loanAmount`. A field-denial diagnostic omits the candidate and field name, so it cannot identify which reference a historical provider response used.

Applications can specify the required operation, fields and parameter bindings on `ask` for reports with a known shape. The engine checks recognized requests before execution and on cache hits. A planner can also decline or request clarification. See [query requirements and planner outcomes](docs/API.md#query-requirements-and-planner-outcomes).

### Advanced live Gemini queries

Run the deterministic cases and mocked planning regressions with `node --test tests/advanced-planning.test.js`. For live planning, set `EJE_RUN_LIVE=1`, `GEMINI_MODEL` and `GEMINI_API_KEY` locally and run `node examples/msme-credit/live-advanced.js`. The runner records every failure and checks for an exact cache hit only after a correct cold result. See the [API guide](docs/API.md) for provider failure codes and usage semantics.

## Historical reporting

Register the dataset's date field and business timezone in trusted policy. The engine applies the authorized history window before planning and uses that timezone for date-only pipeline filters. Pass an optional `referenceClock` to reproduce reporting windows. Try the historical regression example with `node examples/msme-credit/live-historical.js`. This entry point uses a mock provider transport. See the [historical API reference](docs/API.md#historical-queries).

## Known limitations

- PostgreSQL supports a read-only single-table subset. `distinct` and `offset` are available for local JSON and unsupported in PostgreSQL. [PostgreSQL operations](docs/TEST-12-FINAL.md#postgresql-operation-matrix)
- Both owner-run Gemini cases passed. The other built-in providers passed deterministic offline verification and lack owner live verification. The owner skipped PostgreSQL, and an earlier disposable PostgreSQL 16.13 run verified the database adapter. Competitor live acceptance remains incomplete. [Test 12 results](docs/TEST-12-FINAL.md#final-owner-results) · [Test 11 results](docs/TEST-11-FINAL.md#final-owner-live-results)
- Natural-language planning can return incorrect interpretations even when a plan validates. Use explicit requirements or host-authored plans when a report needs a fixed query contract.
- Production capacity depends on deployment infrastructure, workload, data shape, database indexes and configuration. Host applications remain responsible for authentication and authorization configuration. [Benchmark method](docs/BENCHMARKS.md) · [Security boundaries](docs/SECURITY.md)

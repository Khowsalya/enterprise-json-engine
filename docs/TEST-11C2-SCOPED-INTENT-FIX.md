# Test 11C.2 scoped intent validation

The [Test 11C.1 investigation](TEST-11C1-FAILURE-INVESTIGATION.md) reproduced an authorized, schema-valid plan that selected the wrong row for an explicit first-record question. The engine now validates the recognized row position, nested field and scalar result before execution and cache publication.

## Supported intent

For root-array datasets, the recognized form explicitly asks for the first element of a named array field in the first record or row in input order. A recognized optional `where <field> equals the supplied <parameter>` clause selects the first row matching that exact equality filter. The comparison checks the schema-backed field identifiers, the equality operator and the binding name, including nested row-relative identifiers. Bound values use the existing parameter pipeline. Multiple matches retain input order and the first matching row determines the answer.

A direct V1 `get`, a direct V2 `get` and a V2 series of equivalent `get` steps can satisfy the unfiltered lookup. A filtered lookup requires V2. Extra predicates, ordering or row transformations, different indices, different fields and array-shaped projections fail the recognized intent check. Schema and authorization checks retain their existing order. Access, cancellation and resource checks still run at their existing boundaries.

The shared validator handles raw and registered datasets, exact and parameterized cache hits, correction candidates and concurrent waiters. Existing parameter validation checks that each value is supplied and has a supported type. The authenticated browser planner validates the predicate and parameter name without receiving parameter values, and the browser independently revalidates and binds its local plan. The intent cache version increments so earlier cache identities cannot carry across the changed contract. An intent mismatch uses the existing terminal error path and requires no new provider call. Structured clarification and ordinary multi-row questions retain their existing handling.

The recognizer covers the explicit first-in-input-order phrasing above. It does not infer arbitrary ordinals, sorting, named entity resolution, inequalities or compound predicates from free-form text. A missing row or array element keeps the existing execution behavior. Standalone deterministic plan execution and the module worker operate on plans without a natural-language question. The historical provider outputs remain unavailable.

## Changed files

- [src/core/query-intent.js](../src/core/query-intent.js) recognizes and validates the scoped lookup.
- [src/core/static-schema.js](../src/core/static-schema.js) exposes the existing schema traversal to the internal intent module.
- [src/server/planner.js](../src/server/planner.js) allows the exact recognized binding to be validated at the transport boundary without values.
- [tests/test-11c1.test.js](../tests/test-11c1.test.js) converts the failing regression into a passing check across all four pilot snapshots and updates the mock pilot to expect the earlier error.
- [tests/row-selection-intent.test.js](../tests/row-selection-intent.test.js) covers invalid and valid selection, bindings, cache revalidation, corrections, concurrency, field denial, clarification and browser planner transport.
- [tests/browser-smoke.js](../tests/browser-smoke.js) exercises the fix in the bundled browser and checks valid execution in a real module worker.
- [benchmarks/row-selection-intent.js](../benchmarks/row-selection-intent.js) measures recognition and validation before and after the change.

## Verification

| Run | Passed | Failed | Skipped | TODO |
| --- | ---: | ---: | ---: | ---: |
| Node 24.14.1 pre-change baseline | 536 | 0 | 12 | 1 |
| Node 24.14.1 focused | 66 | 0 | 0 | 0 |
| Node 22.23.5 full | 555 | 0 | 5 | 0 |
| Node 24.14.1 full | 555 | 0 | 5 | 0 |

Both full suites used the installed competitor SDKs with mocked HTTP. They skipped the opt-in Gemini smoke checks and live Gemini, OpenAI, Ollama and PostgreSQL integrations. Strict TypeScript 7.0.2 checks passed for the in-tree consumer and the isolated tarball installation. The headless Edge smoke passed with the esbuild 0.28.2 browser and module worker bundles. The npm dry run and pack agreed on 54 entries, and an isolated offline installation verified the published exports and both the accepted and rejected intent paths. The original Test 11C JSON and Markdown reports retained their Test 11C.1 SHA-256 hashes.

[Baseline TAP](../release/test-11c2-baseline.tap) · [Focused TAP](../release/test-11c2-focused.tap) · [Full Node 22 TAP](../release/test-11c2-full-node22.tap) · [Full Node 24 TAP](../release/test-11c2-full-node24.tap) · [Pack manifest](../release/test-11c2-pack.json)

## Incremental local overhead

Node 24.14.1 ran the same synthetic fixture before and after the fix. Each series used 5,000 warm-up iterations and 101 batches of 500 operations. Each operation recognizes the question and validates once to model a cache hit or twice to model a cold candidate and its execution check. This isolates intent work from schema extraction, hashing, planning transport and row execution. Values are microseconds per operation within a batch.

| Workload | Validations | Before P50 | After P50 | P50 delta | Before P95 | After P95 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| First element | 1 | 4.196 | 6.445 | +2.249 | 5.648 | 14.619 |
| First element | 2 | 2.534 | 6.032 | +3.498 | 3.045 | 13.636 |
| Bound first element | 1 | 3.689 | 6.648 | +2.959 | 5.781 | 11.907 |
| Bound first element | 2 | 2.921 | 10.133 | +7.212 | 3.976 | 17.905 |
| All-rows control | 1 | 4.662 | 4.152 | −0.510 | 11.009 | 6.829 |
| All-rows control | 2 | 6.901 | 4.340 | −2.561 | 9.972 | 7.617 |

The control varied between runs, so the measured deltas indicate the local cost on this fixture and machine. They do not establish an end-to-end latency change. [Before measurements](../release/test-11c2-intent-before.jsonl) · [After measurements](../release/test-11c2-intent-after.jsonl)

## Owner-run targeted verification

All three target selections were verified with `--plan` and zero HTTP dispatches. Run the live commands from the project root after configuring the existing Gemini key and verifying quota. Use the pinned Test 11B runtimes for the competitor commands. Every command creates a separate report.

### Engine

```powershell
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$env:EJE_RUN_LIVE = '1'
node benchmarks/live-gemini-comparison.js --live --model gemini-3.5-flash-lite --target msme/10/nested-leaf/1:engine-raw-cold --target supply/10/nested-leaf/1:registered-cold --max-requests 2 --output "release/test-11c2-engine-$stamp.json"
```

These two cases previously executed but returned incorrect answers. Check the oracle, candidate path, execution flag and any `QUERY_INTENT_MISMATCH`. The live pilot uses one planning attempt per case.

### Competitors

```powershell
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$env:EJE_RUN_LIVE = '1'
node benchmarks/live-gemini-comparison.js --live --model gemini-3.5-flash-lite --target msme/10/nested-leaf/1:llamaindex --max-requests 2 --output "release/test-11c2-llamaindex-$stamp.json"
node benchmarks/live-gemini-comparison.js --live --model gemini-3.5-flash-lite --target msme/10/nested-leaf/1:langchain --max-requests 5 --output "release/test-11c2-langchain-$stamp.json"
```

Inspect LlamaIndex prediction, JSONPath completion and synthesis separately. For LangChain, inspect ReAct parsing, tool execution, finish reasons and usage field presence. The commands are independent, with a combined cap of seven requests. If a run reports HTTP 429, resolve the quota condition before the next run.

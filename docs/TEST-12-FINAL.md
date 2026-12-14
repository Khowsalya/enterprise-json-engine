# Test 12 consolidated integration verification

Version `0.3.0-beta.1` on `feature/beta-release`. The provider contract checks use deterministic HTTP replies. PostgreSQL checks use a disposable PostgreSQL 16.13 loopback server and the previously approved optional `pg` 8.23.1 driver. No owner or production database was contacted.

## Final owner results

Both owner-run Gemini cases passed. The owner supplied the dispatch and token counts below.

| Gemini measure | Total |
| --- | ---: |
| Live cases passed | 2 of 2 |
| HTTP requests | 2 |
| Actual input tokens | 995 |
| Actual output tokens | 76 |
| Reserved input tokens | 4,884 |
| Reserved output tokens | 512 |

Other providers were skipped because they were unconfigured. Their deterministic offline verification is recorded below. The owner PostgreSQL target was skipped. The earlier verification against an actual disposable PostgreSQL 16.13 server remains the database evidence for Test 12. These results close Test 12. The release freeze used the supplied results and existing database evidence.

## Provider capability matrix

| Target | Request contract verified offline | Usage and response verified offline |
| --- | --- | --- |
| Gemini | GenerateContent, explicit model path, API-key header, JSON MIME type, `maxOutputTokens` | Candidate text, separately reported thinking tokens, malformed and blocked responses |
| OpenAI | Chat Completions, explicit model, bearer key, JSON mode, `max_completion_tokens` | Choice content, prompt/completion usage, native refusal, malformed replies, auth failure, timeout and fallback |
| DeepSeek | Chat Completions, its own model and credentials, JSON mode, `max_tokens` | Choice content and usage, fallback target with its own token field |
| Groq | Chat Completions, its own model and credentials, JSON mode, `max_completion_tokens` | Choice content and usage, model switching, rate limit and owner request ceiling |
| Ollama | Loopback Chat, explicit model, non-streaming JSON, `options.num_predict` | Message content, evaluation counts, structured refusal, caller cancellation |
| Generic OpenAI-compatible | Explicit endpoint, model and optional key. Configurable token field and JSON mode. | Chat Completions-shaped replies. A prompt-only fallback also passed. |
| Custom `llm` | Explicit trusted callback and plan string | Same validation and deterministic execution. Callback owns network controls and usage reporting. |

All seven paths returned the independently expected local count `2` and fixed-scale sum `216.50` for two authorized amounts. Native PostgreSQL and the engine-generated aggregate agreed on `216.50` for the same two numeric operands. Tests also cover exact repeats, provider and model switches, retries and fallbacks under shared call and token ceilings, successful and failed usage reporting, configured per-model pricing, safe refusal handling, and credential redaction. Per-request transport switches stay cold under the project's cache policy. A client with an unchanged trusted configuration can reuse its own validated plan. Model-specific live compatibility remains owner verification. [Offline integrations](../tests/test-12-integration.test.js) · [Provider configuration](API.md)

## PostgreSQL operation matrix

| Capability | PostgreSQL 16.13 result |
| --- | --- |
| Projection and filters | Matched independent SQL for allowlisted projection, numeric filtering, bound text containing an apostrophe, and changed parameters |
| Count, sum, average, minimum, maximum | Matched PostgreSQL aggregates, including NULL-containing and empty inputs and exact numeric sums beyond JavaScript's safe integer range |
| Grouping | Matched native grouped sum and count |
| Sorting, top-K, bottom-K, limit | Matched bounded, ordered native results, including NULLS LAST for ranking |
| Distinct and offset | Rejected with `UNSUPPORTED_OPERATION` before connecting. The local JSON executor supports these stages. |
| Historical dates | Matched tenant and department scope and half-open UTC date boundaries. Overlong history was rejected before connecting. |
| Fresh data | Same registered query returned `216.50` and then `216.51` after a committed update |

SQL `COUNT(*)` counts rows including rows with null amounts. PostgreSQL numeric aggregates skip null amounts, return zero for an empty sum and null for an empty average or extrema. Node-postgres returns native `numeric` and `bigint` as strings with default parsers. A local count is a JavaScript number, and fixed-scale JSON aggregates reject non-decimal operands and round to the configured scale. SQL AVG uses PostgreSQL's numeric result scale. Postgres sort order for ties is unspecified without a unique sort key. The scoped compiler rejects pipeline orderings it cannot push down faithfully, indexed lookups, `distinct`, `offset`, string-pattern filters, joins and arbitrary SQL.

## PostgreSQL boundary and performance

The actual database checks used a role with SELECT grants restricted to the required columns. The adapter bound tenant, row, date, and caller values as parameters. It rejected unlisted tables, restricted columns, denied tenants and departments, and invalid date scopes before submitting SQL. A live lock forced statement timeout and host-triggered cancellation through `pg_cancel_backend`. Both paths exposed safe error codes, rolled back, released the connection and allowed a subsequent query to succeed. A separate driver mock confirmed that a planning reply outside the DSL never reaches the pool and raw driver errors stay private. [PostgreSQL matrix](../benchmarks/test-12-postgresql.js)

The benchmark uses two deterministic indexed datasets, one for MSME credits and one for supply-chain purchases. It compares a handwritten SQL aggregate with the compiler's SQL and times the adapter transaction separately. `EXPLAIN` confirmed an Aggregate node, and one result row crossed the connection at each tier. The JSON planning comparison uses a scripted planner with no HTTP or database. Each database tier verifies a subsequent write is visible. These local measurements describe the fixture and host. [Benchmark measurements](BENCHMARKS.md#test-12-postgresql)

## Owner-run verification

Run from the repository root. Start with preflight, which reads configuration and reports missing model or key names without dispatching.

```powershell
node --env-file-if-exists=.env benchmarks/test-12-owner.js
```

To run one or more configured live providers, choose them explicitly. This example requests one Gemini case and leaves the remaining integrations out of the run.

```powershell
node --env-file-if-exists=.env benchmarks/test-12-owner.js --live --targets=gemini --max-per-provider=1 --max-requests=1
```

To run the consolidated owner check, use the same entry point. Unconfigured targets are skipped. The default allows at most two requests per configured HTTP target and ten overall. The global input estimate reserves serialized request bytes plus 128 tokens per dispatch and reconciles upward when usage is reported. The global output reservation is 2,560 tokens with at most 256 per request. Input is capped at 96,000 reserved tokens. Flags can lower these ceilings. Quota errors stop the affected target immediately, and the runner performs zero automatic retries or corrections.

```powershell
node --env-file-if-exists=.env benchmarks/test-12-owner.js --live --targets=gemini,openai,deepseek,groq,ollama,postgresql --max-per-provider=2 --max-requests=10 --max-input=96000 --max-output=2560 --max-output-per-request=256
```

PostgreSQL is optional. Run just the database target with `--targets=postgresql`. The runner accepts only a loopback URL for a disposable database named `eje_test12`, with no URL query or fragment. Configure it through `TEST12_DATABASE_URL` or use the existing `DATABASE_URL` if it meets these conditions. Use the optional `pg` driver in the verification environment. If the fixture is missing, create a new local `eje_test12` database and run the following SQL there as the fixture owner. Grant a local test role SELECT on the fixture table, and put that role's URL in your existing private environment configuration.

```sql
CREATE TABLE public.eje_test_rows (tenant_id text NOT NULL, amount numeric(18, 2));
INSERT INTO public.eje_test_rows VALUES ('synthetic', 100.25), ('synthetic', 116.25), ('other', 999.00);
-- Replace eje_test_reader with the existing local test role.
GRANT SELECT ON public.eje_test_rows TO eje_test_reader;
```

The owner runner reports fixed statuses, safe error codes, HTTP statuses and available token counts. Credentials and response bodies stay out of the report. The final owner results above apply to the two tested Gemini cases and their configured model.

## Final regression and release audit

The earlier full-suite count of 569 passes already included the eight initial Test 12 integrations because they lived under `tests/*.test.js`. The earlier separately run eight were a focused view of those same tests. The 13 default skips covered five opt-in live checks and eight optional Python-runtime checks. Those gates are independent of the Test 12 mocked tests and the separately run real PostgreSQL fixture. Test 11 remains closed.

| Final check | Result |
| --- | --- |
| Node.js 22.23.5 and 24.14.1 | 582 passed, 13 skipped, zero failures on each version. The suites include provider, authorization, cache, concurrency, and resource-limit regressions. |
| Test 12 provider, owner-runner, PostgreSQL mocks | 21 tests included in the default suite |
| PostgreSQL 16.13 | 21 real operation and fresh-data checks, real interruption and pool recovery, ten performance tiers, and a successful owner runner database smoke |
| TypeScript and browser | Strict TypeScript consumer, headless Edge, authenticated loopback planner and worker smoke passed. Bundle inputs exclude the server adapter. |
| Package audit | The dry-run, npm pack, and archive inventories matched 57 files. The private tarball passed offline installation, strict TypeScript, and installed execution on both Node versions. |

The first Node 24 audit exposed a compatibility regression where a Gemini provider refusal was classified as a validated planner refusal. The final adapter preserves `PROVIDER_UNAVAILABLE` for native provider refusal and `QUERY_UNSUPPORTED` for a structured planner outcome. The existing security diagnostics tests passed with that distinction restored. [Initial audit](../release/test-12-final-node24.tap) · [Verified Node 22 suite](../release/test-12-verified-node22.tap) · [Verified Node 24 suite](../release/test-12-verified-node24.tap) · [Package audit](../release/test-12-package-final-audit.txt)

The table records the Test 12 milestone run. The final release audit records the separate freeze regression matrix and artifact checks. [PostgreSQL report](../release/test-12-postgresql-local.json)

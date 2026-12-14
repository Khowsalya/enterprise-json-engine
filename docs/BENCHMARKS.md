# Benchmark method

Timings and token counts describe the recorded fixtures, sample sizes, hosts and configurations. Production capacity depends on deployment infrastructure and workload. The two owner-run Test 12 Gemini cases provide live integration evidence for their tested configuration. The Test 11 competitor live matrix remains incomplete and supports no general performance ranking. [Test 12 owner results](TEST-12-FINAL.md#final-owner-results) · [Test 11 owner results](TEST-11-FINAL.md#final-owner-live-results)

## Release freeze benchmark

`npm run benchmark` completed on Windows and Node.js 24.14.1 with a scripted planner. The largest fixture contains 1,000,000 rows and 13,900,001 compact JSON bytes. The runner explicitly raises the fixture's byte allowance. The library defaults remain 10 MiB. One planner invocation served each concurrent batch at all five sizes.

| One-million-row workload, three samples | P50 (ms) | P95 (ms) |
| --- | ---: | ---: |
| Raw cold query | 1,380.824 | 1,747.323 |
| Raw exact cache hit | 1,420.359 | 1,460.663 |
| Raw parameterized cache hit | 1,360.443 | 1,385.446 |
| Registered exact cache hit | 557.869 | 658.887 |

Registration was outside the registered-query timing. The three-sample P95 is the largest observed timing and gives limited tail-latency evidence. These results cover local execution and mocked planning.

## Test 12 PostgreSQL

The disposable PostgreSQL 16.13 server used `pg` 8.23.1 on Windows and Node 24.14.1. Both datasets had a composite tenant, department, and date index. Timings include loopback and driver time. The native and generated arms each ran a scalar aggregate directly through the pool. The adapter arm includes its read-only transaction and statement-timeout setup. At each tier, three batches of four concurrent requests completed with matching values. The serial median uses five samples through 100,000 rows and three at one million.

| Dataset | Rows | Qualifying rows | Native P50 ms | Generated P50 ms | Adapter P50 ms | Four concurrent P50 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| MSME credits | 100 | 43 | 0.448 | 0.621 | 1.826 | 4.137 |
| MSME credits | 1,000 | 472 | 0.659 | 0.620 | 1.717 | 4.564 |
| MSME credits | 10,000 | 4,758 | 2.234 | 2.588 | 3.241 | 7.513 |
| MSME credits | 100,000 | 47,615 | 11.012 | 20.310 | 20.385 | 37.820 |
| MSME credits | 1,000,000 | 476,186 | 116.655 | 131.758 | 108.468 | 332.212 |
| Supply-chain purchases | 100 | 42 | 0.345 | 0.505 | 1.605 | 4.977 |
| Supply-chain purchases | 1,000 | 462 | 0.748 | 0.807 | 2.214 | 4.890 |
| Supply-chain purchases | 10,000 | 4,662 | 1.149 | 2.360 | 3.260 | 6.279 |
| Supply-chain purchases | 100,000 | 46,662 | 10.887 | 19.175 | 19.478 | 36.845 |
| Supply-chain purchases | 1,000,000 | 466,662 | 111.612 | 115.832 | 127.208 | 362.783 |

Every generated query transferred one result row and `EXPLAIN` showed a server Aggregate node. Every repeat after a committed update matched native SQL. Peak Node RSS was 69.0 MiB. PostgreSQL server memory was outside this measurement. The million-row tiers ran with 2.01 GiB of available process memory and 38.77 GiB of free disk at admission. The admission minimums were 512 MiB and 3 GiB. Five-sample JSON planning medians were 0.942 ms cold with a scripted plan and 0.295 ms on exact cache hits. End-to-end JSON medians were 1.118 and 0.414 ms respectively. Cache hits made zero scripted-planner calls. Those measurements used a two-row local fixture and no database or HTTP. Small sample sizes and variable local load limit latency comparisons. [Raw measurements](../release/test-12-postgresql-local.json) · [Integration and operation matrix](TEST-12-FINAL.md)

## Test 11 consolidated result

The consolidated report combines the matched offline cold comparison, engine plan reuse and fresh-data evidence, and the cache lifecycle on the installed LangChain and LlamaIndex runtimes. The final owner live run used four HTTP dispatches. Engine live acceptance passed for the two targeted nested lookups. Both returned the expected scalar on their initial attempts. LlamaIndex and LangChain each returned a malformed result, so competitor live acceptance is incomplete and the runner recorded `complete: false`.

| Live case | Outcome | Reported input / output tokens | Case elapsed ms | Estimated cost (USD) |
| --- | --- | ---: | ---: | ---: |
| Engine raw MSME | Correct | 665 / 18 | 1820.182 | 0.0002445 |
| Engine registered supply chain | Correct | 665 / 27 | 664.519 | 0.000267 |
| LlamaIndex | Malformed | 357 / 16 | 1317.950 | 0.0001471 |
| LangChain | Malformed | 745 / 399 | 3482.840 | 0.001221 |

The requests totaled 2,432 reported input tokens and 460 output tokens at USD 0.0018796 estimated cost. LlamaIndex failed in JSONPath parsing with unrecognized syntax. LangChain failed in ReAct parsing with an invalid JSON final answer and a provider finish reason of `MAX_TOKENS`. These single observations per arm are too few to rank the frameworks. [Per-request timings and diagnostics](TEST-11-FINAL.md#final-owner-live-results) · [Saved live report](../release/test-11-final-live-20261213-134812-431.json)

## Test 11B — offline competitor comparison

Test 11B compares the traditional raw JSON Gemini request, EJE raw and registered cold paths, the Python LangChain Classic JSON Agent, the Python LlamaIndex JSON Query Engine, and the independent JavaScript reference. The same authorized, ordered snapshots and business questions come from Test 10's seeded MSME and supply-chain fixtures. A hash recorded on both sides verifies the Python snapshot bytes. JavaScript owns the independent oracles and answer scoring.

Only the Gemini transport is scripted. LangChain runs `create_json_agent` with the actual `JsonToolkit` and `JsonSpec`. Its ReAct replies select tools and derive a final answer from actual observations. The native profile uses the default 200-character value display limit and 15-step executor. Its indexed reads can complete single-column questions at 10 rows. Two-field or nested multi-row workloads require a complete evidence path. The optimized profile raises the native value display limit to 64 KiB and requests a complete array where it fits the profile envelope. Both profiles use the same tools. LlamaIndex passes a declared schema to its JSONPath prompt, evaluates the returned path with the stock processor and normally calls Gemini again for synthesis. The pinned parser executes array length, sort, slice, indexed access and date filtering. Top K uses native ranking and slicing followed by projection in the scripted synthesis. In the optimized match-only profile the decoder accepts a single count, minimum, maximum or nested scalar value from the native result map. The harness's mock synthesis reasons over matches for operations such as grouped sums and averages, separate from deterministic JSONPath operations.

The actual Gemini adapters serialize requests to mocked HTTP transports. The `v1beta` transport records every intercepted dispatch, including tool turns and synthesis. The run reports zero live requests. An explicit synthetic model context size prevents LlamaIndex setup from looking up metadata. A Python process audit guard blocks network access, with a narrow exception for CPython's private event-loop socket pair on Windows. Requests use an in-memory placeholder key. Persisted reports contain only synthetic workload results, request metrics and sanitized event labels. The raw JSON offline provider reuses Test 10's deterministic DSL-backed solver. Its answer is checked against the separate oracle.

Coverage identifies native operations, model-reasoning paths, unsupported profiles, runtime unavailability and budget exclusions. The common accuracy denominator uses cases supported and attempted by all five natural-language arms. Started failures stay in the denominator. Optimized cases and native JavaScript are reported separately. The observed outcomes measure framework integration and deterministic mock behavior. Live language understanding, provider latency, token usage and costs require the owner-run phase. Cache, fresh-data and broader security comparisons are deferred. The canary check in this phase verifies only the common authorized input and outgoing mock payloads.

### Reproduce the offline run

Use Node.js 22+ and CPython 3.12 x64. Obtain approval before package-index access or dependency installation. The repository contains wheel-hash locks resolved for CPython 3.12 on Windows x64. Each Python environment uses its own Google SDK major. For other platforms, resolve the same direct pins using the approved index and regenerate the wheel-specific locks with `benchmarks/competitors/lock_requirements.py`.

```powershell
python -m venv release/.venv-test-11b-langchain
python -m venv release/.venv-test-11b-llamaindex
$langchainPython = '.\release\.venv-test-11b-langchain\Scripts\python.exe'
$llamaindexPython = '.\release\.venv-test-11b-llamaindex\Scripts\python.exe'
& $langchainPython -m pip --isolated install --only-binary=:all: --require-hashes -r benchmarks/competitors/requirements-langchain.lock
& $llamaindexPython -m pip --isolated install --only-binary=:all: --require-hashes -r benchmarks/competitors/requirements-llamaindex.lock
& $langchainPython -m pip check
& $llamaindexPython -m pip check

$env:EJE_RUN_LIVE = '0'
$env:EJE_TEST_COMPETITORS = '1'
node --test tests/competitor-comparison.test.js tests/raw-json-comparison.test.js
node benchmarks/competitor-comparison.js --competitors --sizes=10,100,1000,10000 --output=release/test-11b-offline-repeat.json

$env:EJE_TEST_COMPETITORS = '0'
npm.cmd test
npm.cmd pack --dry-run --ignore-scripts --offline --json --cache release/.verification/npm-cache
```

For the smallest runtime smoke use `--sizes=10 --workloads=count,nested-leaf`. Use `--langchain-python` and `--llamaindex-python` to select other isolated interpreter paths. Omitting `--competitors` runs the JavaScript references and records the Python arms as skipped. The Python worker requires the Node coordinator's explicit offline opt-in. The former standalone OpenAI first-record smoke invocation has been replaced by this benchmark.

Each run creates companion JSON and Markdown reports at a new output path. The scheduler rotates the order of the eight configurations. Request bodies are capped at 512 KiB, responses at 256 KiB, and each case at 15 dispatches and 20 seconds. The run has a shared 12,000-dispatch and 128 MiB request-body budget. The runner applies memory and lower-tier gates before 10,000 rows. For 100,000 rows add `--allow-100k` and include the smaller tiers in the same run. The raw JSON arm and other high-payload paths report a preflight or runtime budget outcome when the required evidence exceeds a limit. They never truncate a snapshot to make it fit.

The JSON report includes exact HTTP body sizes, estimates from UTF-8 prompt and candidate text bytes divided by four, separate worker startup and setup timings, per-query wall/CPU timings and observed local stages. Python worker time includes its telemetry writes. Host elapsed time includes IPC. Process RSS is sampled at setup and case completion and peak RSS is a cumulative high-water mark for each process. The JavaScript references share the Node coordinator's process, so process memory includes its state. P95 is shown only within a series with at least 100 samples. A single-repetition run gives descriptive P50 values only.

### Verified offline run

On Node.js 24.14.1 and CPython 3.12.10 x64, the final run covered both domains at 10, 100, 1,000 and 10,000 rows. All 686 attempted cases matched the independent oracle. Each natural-language arm matched all 24 common cases. The run intercepted 1,040 mock dispatches. Of the 274 cases outside the attempted set, 128 lacked support in the selected profile and 146 were excluded by request or evidence budgets. The 100,000-row tier was outside this run. The generated reports are `release/test-11b-offline-final.json` and `release/test-11b-offline-final.md`.

### Test 11C live benchmark implementation plan

1. Carry forward the verified fixture hashes, case IDs, comparators, support and budget matrix and the verified adapter pins. Review native operations and the stock LlamaIndex reply contract separately from custom decoders or model-reasoning paths. Keep the LlamaIndex match-only variant and LangChain display tuning as independently identified profiles.
2. Add a separately opted-in live entry point with an explicit owner-authorized run budget. Verify the selected model, Gemini Developer API version, thinking/output settings and timeouts for all adapters. Reconcile budgets at the HTTP boundary and tag every model turn, synthesis, retry and setup dispatch. Capture provider-reported candidate, reasoning, cached and input usage when available. Keep missing usage null and use a dated rate card to derive estimated cost per correct answer.
3. Start with the common 10- and 100-row pilot, a bounded request/byte/token envelope and rotated arm order. Freeze the workload/profile envelope before scoring. Record the matched and extended denominators, coverage gaps and failures. Extend only to viable workloads and tiers after the pilot. Use separate homogeneous samples for tail latency. Keep cache lifecycle and authorization experiments outside the cold comparison.
4. Retain the offline regression suite, use sanitized reports and store each owner-run artifact at a new path. This phase prepared the design and sent zero live requests.

### Test 11C owner-run Gemini pilot

The pilot takes its workload IDs and snapshot hashes from `release/test-11b-offline-final.json`. The default runs the shared nested-leaf question for both synthetic domains at 10 and 100 rows. The four cases schedule 20 evaluations across raw JSON, EJE raw cold, EJE registered cold, the native LangChain JSON Agent and the native LlamaIndex JSON Query Engine. The independent JavaScript oracle scores each answer. Test 11B used 32 requests for these four cases. The live count depends on model behavior. The full 10- and 100-row intersection contains 22 cases. Preview it with `--plan --workloads=all`. Select a subset with `--workloads=nested-leaf,count`. The extra count cases apply only at 10 rows.

The pilot uses the existing Test 11B Python environments and checks their recorded package versions. The workers keep the offline socket guard and send requests over the subprocess pipe. The Node process alone holds the key and sends requests to the fixed Gemini Developer API `v1beta` endpoint. The broker accepts only text-only generation for the selected model and blocks unexpected setup requests, redirects, repeated HTTP attempts for the same model turn, and excluded fixture markers. The two EJE paths disable plan caching, retries and corrections. LangChain uses its native tool profile. LlamaIndex uses its stock JSONPath processor and synthesis. [Gemini 3.5 Flash-Lite model and thinking settings](https://ai.google.dev/gemini-api/docs/models/gemini-3.5-flash-lite)

The default run allows 40 HTTP dispatches, 60,000 input tokens on the reservation ledger, 12,000 output tokens on the ledger, 512 generated tokens requested per call, and five LangChain turns per evaluation. A dispatch may use up to 48 KiB of request data and 64 KiB of response data. The shared request byte cap is 256 KiB. The run stops admitting requests after five minutes and individual HTTP calls have a 15-second deadline. Input reservations use full UTF-8 request bytes divided by three, rounded up, plus 128 tokens. The broker adjusts upward when Gemini reports more. Output reservations start at the configured per-call cap and reconcile against reported candidate and thinking tokens. Missing usage keeps its reservation and appears as null in the metrics. Input estimates can differ from billed usage, and the broker can detect a provider-reported overrun only after the response arrives. The JSON report records the dated standard paid rate card for the default model and estimates cost per correct answer when the necessary usage is available. [Gemini Developer API pricing](https://ai.google.dev/gemini-api/docs/pricing#gemini-3.5-flash-lite)

From the project root, preview the budget and fixture hashes before enabling live mode.

```powershell
node benchmarks/live-gemini-comparison.js --plan --model=gemini-3.5-flash-lite

$env:GEMINI_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Gemini API key' -AsSecureString)).Password
$env:EJE_RUN_LIVE = '1'
try {
    $test11cReport = 'release/test-11c-live-{0}.json' -f [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss-fff')
    node benchmarks/live-gemini-comparison.js --live --model=gemini-3.5-flash-lite --max-requests=40 --max-input-tokens=60000 --max-output-tokens=12000 --max-output-per-request=512 --max-langchain-turns=5 "--output=$test11cReport"
    $test11cExit = $LASTEXITCODE
} finally {
    Remove-Item Env:EJE_RUN_LIVE,Env:GEMINI_API_KEY -ErrorAction SilentlyContinue
}
$test11cExit
```

Use `--langchain-python` and `--llamaindex-python` for alternate paths to the same installed versions. For a broader owner run, `--max-run-bytes` and `--run-timeout-ms` also configure the shared request byte and time limits. The runner creates a new JSON report and a companion Markdown report. Both use exclusive creation. Reports record dispatch metrics and scores without prompts, model answers, or credentials. A matched case has an HTTP attempt from each of the five arms, including started failures. The full denominator also shows budget and setup exclusions. Exit code 1 marks any incomplete or incorrect pilot case. A single sample per arm and case gives no tail-latency estimate. Live results are pending the owner run.

The live Gemini pilot defaults to a 15,000 ms HTTP deadline (`--request-timeout-ms`) and engine budgets of 30,000 ms for planning (`--engine-planning-timeout-ms`), 12,000 ms for local execution (`--engine-execution-timeout-ms`) and 45,000 ms overall (`--engine-total-timeout-ms`). The shared broker run deadline is 300,000 ms by default and can shorten a dispatch. The Python worker case budget is 75,000 ms. The default `--planning-profile single-attempt` allows one engine planning dispatch per case. `--planning-profile bounded-correction` requires explicit engine-only targets and permits one correction after a correctable failure, with at most two engine dispatches per case. Both profiles disable HTTP retries and plan caching. The engine planning budget must cover the configured HTTP deadline times the allowed number of attempts. The total engine budget must exceed planning plus execution. `--plan` shows the resolved settings without dispatching. See the [Test 11C.4 investigation](TEST-11C4-PLANNING-RELIABILITY.md) for the targeted commands.

## Test 10 — raw JSON versus enterprise-json-engine

Test 10 uses the seeded MSME lending and supply chain fixtures at 10, 100, 1,000, 10,000 and 100,000 authorized rows. Both arms use the same question, authorized data, trusted field descriptions and effective parameter bindings. A synthetic excluded row and a denied field are removed from the common snapshot. A separate lifecycle exercise supplies the original fixture to a managed engine client and applies the access policy there.

The 14 questions cover count, sum, average, minimum, maximum, filtered count and sum, grouped totals, top five, distinct categories, date-window sum, filtered grouped ranking, a rebound threshold and a nested sparse and nullable count. The test also repeats identical questions and updates the registered snapshot. Date windows include the start and exclude the end. Top five ties use input order and ranked groups break ties by first appearance.

| Arm | Timed work |
| --- | --- |
| Raw JSON cold | Send the full authorized JSON snapshot, question, descriptions and any parameter values. Read a structured final answer. |
| Engine raw cold | Admit the snapshot, infer schema, send planning context, validate the plan and execute locally. Plan caching is disabled. |
| Registered cold | Ask against the registered snapshot with a declared schema, generate a new plan, then validate and execute locally. Registration is measured separately. |
| Registered exact | Use the plan primed by registered cold, with the same question and bindings. |
| Registered parameterized | Rebind a warmed threshold plan to a second value. A separate raw JSON call measures the new binding in the conventional arm. |
| Registered fresh | Reuse compatible exact plans after an update that changes a numeric value, deletes one row and inserts two rows. The timed query uses the new snapshot. |
| Native | Run the direct JavaScript oracle on the authorized snapshot. |
| Conventional answer cache | Serve a saved final answer for the same question, bindings, and version. Invalidate when the version changes and call the provider again. Production keys also need the applicable authorization, dataset identity and answer format. |

The Gemini adapter uses the same model, temperature zero, JSON response mode and output cap for comparable calls. Each cold trial allows at most one HTTP attempt. Retries and corrections are disabled. The raw prompt asks for one `answer` property or an exact refusal object. The engine sends the DSL instructions, question, schema and completeness information, descriptions and parameter types. Actual binding values stay local in the engine arms. Registered queries use a declaration and raw engine queries use sampling. The run executes the cold raw answer first for each query, followed by the engine arms, so provider-side caching and execution order can influence live timings.

The wire observer measures compact UTF-8 dataset bytes, the serialized Gemini request, unescaped prompts, schemas, provider response envelopes and candidate text. Reports record the byte counts and whether each request contains a dataset, a known authorized value, schema, the question, trusted metadata, parameter values or types, and the denied-field and unauthorized-row canaries. Field names, question text and approved metadata can themselves disclose information.

Diagnostics for synthetic scalar workloads record the numeric reference, the actual value if it is a finite number or null, and the actual type. For a decimal string they record whether its numeric value would match under the same comparison. Scoring still requires numeric JSON. The report includes provider response classifications, recognized finish reasons, and allowlisted parser and plan rejection reasons when available. It omits headers, credentials, raw prompts, raw response text, plan contents, and nested answer payloads.

Offline raw answer generation runs a known DSL plan against the rows parsed from the captured request. The mock planner supplies a known DSL plan. Both are checked against independent JavaScript calculations. The expected answer is kept out of model prompts and mock replies. The native arm times the JavaScript oracle itself. Integer answers must match exactly. Fractional answers use an absolute tolerance of `1e-8` plus a relative tolerance of `1e-10`. Unranked grouped and distinct outputs are normalized for ordering. Ranked output order and object fields must match.

The report includes every attempted query in the accuracy denominator. Incorrect, malformed, refused, timed-out, provider-failed and execution-failed attempts count as unsuccessful. A limit exceeded after transmission is a budget rejection. Preflight-blocked and otherwise unrunnable workloads are recorded as skips. Warm trials require a completed cache prime. Cache hits and freshness require the expected hit type as well as the correct answer. The offline run measures deterministic correctness with a controlled provider. Live natural-language planning and answer accuracy require the opt-in run.

Offline token estimates independently round up UTF-8 prompt and candidate text bytes divided by four. The report keeps those heuristic estimates apart from measured byte counts. Mock transport timing includes in-process response generation, including solving the raw JSON task. Latency reports separate end-to-end, transport and local processing, with engine-reported planning and execution times per query. Queries exclude fixture preparation, registration, update and oracle evaluation from elapsed time. P50 uses nearest rank. P95 is reported for series with at least 100 samples.

Large mock cases use elevated dataset limits. With `--expose-gc`, the harness collects between 100,000-row workloads outside the timed region to bound the temporary serialization and parsing footprint.

### Run offline from PowerShell

```powershell
$env:EJE_RUN_LIVE = '0'
node --test tests/raw-json-comparison.test.js tests/resource-limits.test.js tests/selective-cache.test.js tests/field-security.test.js tests/schema-mode-security.test.js tests/tenant-isolation.test.js
node --test tests/*.test.js
node --expose-gc --max-old-space-size=512 benchmarks/raw-json-comparison.js --input-usd-per-million=1 --output-usd-per-million=2 --output=release/test-10-offline.json
npm.cmd pack --dry-run --ignore-scripts --offline --json --cache release/.verification/npm-cache
```

The offline pricing flags supply illustrative rates for the synthetic model in USD per million estimated tokens. Omit both to omit cost estimates. `--sizes=10,100` limits the offline run. Full evidence is written under the ignored `release/` directory.

### Offline payload and cache results

All 1,140 timed results matched their oracle and expected cache state, with zero skips in the comparison matrix. The separate seven-case lifecycle verified exact reuse, TTL expiry, incompatible schema replanning, cache clearing, a narrowed authorization grant and no provider call on revocation. The full offline regression suite passed 508 tests with five live skips. The focused resource, comparison, cache, field security and tenant isolation run passed 294 with one live skip. Both had zero failures and zero TODOs.

Complete request body bytes for the count workload. The cold engine column uses the raw engine input arm. Each cell lists MSME and supply chain, respectively.

| Rows | Authorized compact JSON bytes | Raw JSON request bytes | Cold engine request bytes |
| ---: | ---: | ---: | ---: |
| 10 | 2,361 / 2,625 | 3,349 / 3,640 | 2,741 / 2,757 |
| 100 | 23,137 / 25,790 | 27,075 / 29,953 | 2,759 / 2,775 |
| 1,000 | 231,512 / 258,953 | 264,984 / 294,612 | 2,759 / 2,775 |
| 10,000 | 2,324,347 / 2,608,840 | 2,653,181 / 2,959,499 | 2,759 / 2,775 |
| 100,000 | 23,342,855 / 26,286,800 | 26,625,327 / 29,787,459 | 2,759 / 2,775 |

Cold raw JSON and cold raw engine each made 140 mock HTTP attempts. Registered cold made 140 more as a separate arm. Once primed, 140 registered exact queries, 10 rebound threshold queries and 140 fresh queries each made zero further attempts. The conventional answer cache made zero attempts for 140 identical repeats and made 140 attempts after data-version invalidation. The raw JSON arm made 10 calls for the new threshold bindings.

Across the 140 cold raw JSON requests and 140 matching cold raw engine requests, full body size went from 877,097,086 to 406,036 bytes. Unescaped prompts went from 771,580,030 to 347,632 bytes. The engine prompts contained 82,110 bytes of serialized schema, and response envelopes grew from 26,459 to 36,620 bytes. The size-weighted body reduction was 99.954%. At 10 rows the fixed planning prompt is a larger share of the request.

Using the offline heuristic, estimated input tokens fell from 192,895,058 to 86,968 (99.955%), and estimated output tokens rose from 2,187 to 4,235. Total estimated tokens fell from 192,897,245 to 91,203 (99.953%). Applying the illustrative USD 1 input and USD 2 output rates per million estimated tokens gives USD 192.899432 versus USD 0.095438, or USD 1.377853 versus USD 0.000682 per correct cold answer. The resulting 99.951% illustrative reduction is dominated by the largest raw requests, which can be skipped in live preflight. It is an offline pricing calculation with synthetic rates.

All 290 raw JSON transmissions included the authorized dataset and its value canary. The 280 cold engine transmissions included schema without the value canary or parameter values. All 570 requests included the question and trusted descriptions. Neither exclusion canary appeared in any outgoing request. The lifecycle also checked the denied-field and excluded-row canaries on the managed engine path.

Final Node.js 24.14.1 timings in milliseconds across both fixtures and all tiers. Blank percentiles indicate too few samples. Mock provider time covers the in-process transport and its simulated response generation.

| Arm | End-to-end P50 | End-to-end P95 | Local P50 | Mock provider P50 |
| --- | ---: | ---: | ---: | ---: |
| Raw JSON cold | 12.808 | 1,555.504 | 4.291 | 8.614 |
| Engine raw cold | 9.770 | 1,108.494 | 9.503 | 0.242 |
| Registered cold | 2.264 | 82.416 | 2.014 | 0.211 |
| Registered exact | 1.424 | 101.350 | 1.424 | |
| Registered parameterized | 1.711 | | 1.711 | |
| Registered fresh | 1.536 | 139.375 | 1.536 | |
| Conventional answer cache | 0.007 | 0.027 | 0.007 | |
| Native JavaScript | 0.054 | 10.374 | 0.054 | |

At 100,000 rows, MSME and supply chain registration took 1,256 and 2,269 ms. Their updates took 2,317 and 3,907 ms. Raw JSON cold P50 was 1,417 and 1,491 ms, compared with 977 and 955 ms for cold raw engine, and 66 and 69 ms for registered exact. Results describe this host and the synthetic workloads.

An earlier priced run had one mock provider failure during the 100,000-row supply-chain fresh distinct query, after a 737-second transport stall. Its report is retained at `release/test-10-offline-stall.json`. The final complete repeat used a 512 MiB V8 old-space limit and explicit collection between the largest workloads. The final report has zero unsuccessful comparison queries. The comparison tests also passed on Node.js 22.

### Owner-run Gemini comparison

Use an environment that already supplies `GEMINI_MODEL` and `GEMINI_API_KEY`. This command defaults to 10 and 100 rows and one count workload per domain, for up to 12 HTTP requests across the three cold arms.

```powershell
$env:EJE_LIVE_MAX_REQUESTS = '12'
$env:EJE_LIVE_MAX_REQUEST_BYTES = '49152'
$env:EJE_LIVE_MAX_INPUT_TOKENS = '32768'
$env:EJE_LIVE_MAX_OUTPUT_TOKENS = '1024'
$env:EJE_LIVE_MAX_TOTAL_INPUT_TOKENS = '150000'
$env:EJE_LIVE_MAX_TOTAL_OUTPUT_TOKENS = '12288'
$env:EJE_LIVE_TIMEOUT_MS = '15000'
node benchmarks/raw-json-live.js --live --sizes=10,100 --queries=1 --output=release/test-10-live.json
```

For a second workload with new bindings, run a single domain and allow up to 16 HTTP requests.

```powershell
$env:EJE_LIVE_MAX_REQUESTS = '16'
$env:EJE_LIVE_MAX_TOTAL_OUTPUT_TOKENS = '16384'
node benchmarks/raw-json-live.js --live --domains=msme --sizes=10,100 --workloads=count,threshold --queries=2 --output=release/test-10-live-threshold.json
```

`--answer-cache` adds the conventional repeat and version-invalidation comparisons, and the re-requests share the same global budget. The 1,000-row tier requires an explicit size and remains subject to all limits. The 10,000- and 100,000-row tiers also require `--allow-large`. The runner skips oversized requests without transmitting or truncating them. A local preflight reserves one input unit per UTF-8 prompt byte and the full output cap per request. This is a conservative heuristic. Reported usage reconciles the reservations and any reported overrun stops further transmission. Missing usage remains unavailable in reported token totals, while the guard retains its reservation.

### Test 10D targeted owner verification

With the historical model and credentials configured in the owner environment, run the two affected workloads in both domains. The 12-request limit covers three cold arms for each of four domain and workload combinations. The output path preserves the original advanced report.

```powershell
$env:EJE_LIVE_MAX_REQUESTS = '12'
$env:EJE_LIVE_MAX_REQUEST_BYTES = '49152'
$env:EJE_LIVE_MAX_INPUT_TOKENS = '32768'
$env:EJE_LIVE_MAX_OUTPUT_TOKENS = '1024'
$env:EJE_LIVE_MAX_TOTAL_INPUT_TOKENS = '150000'
$env:EJE_LIVE_MAX_TOTAL_OUTPUT_TOKENS = '12288'
$env:EJE_LIVE_TIMEOUT_MS = '15000'
node benchmarks/raw-json-live.js --live --sizes=100 --domains=msme,supply --workloads=sum,average --queries=2 --output=release/test-10d-live-targeted.json
```

Inspect `comparison` on the four raw answer records and `responseClassification`, `finishReason` and `validationDiagnostics` on any failed registered record. A registered average with a successful cold prime should read the exact cache and then reuse its plan against the updated snapshot without further transport calls. The original advanced report retains byte counts and outcome codes. It contains no answers or candidate plans for attributing the historical failures.

For estimated USD, set `EJE_GEMINI_INPUT_USD_PER_MILLION` and `EJE_GEMINI_OUTPUT_USD_PER_MILLION` to your model’s rates. Optionally set `EJE_GEMINI_CACHED_INPUT_USD_PER_MILLION` and `EJE_LIVE_MAX_COST_USD` after configuring both required rates. The guard checks estimated cost before each transmission. Gemini cached input tokens use the configured discounted rate when reported. Missing cached-token metadata is priced at the ordinary input rate. Known output includes candidate and reported thought tokens. Estimated USD excludes storage and other billing adjustments. Provider failure attempts may have unavailable usage and therefore unavailable total estimated cost. Use model- and account-specific billing records for actual charges.

### Test 10F registered supply-chain average investigation

Both historical reports show a successful raw engine average and a rejected registered average. Test 10D recorded four correct raw engine cold results and three correct registered cold results across the two domains and two workloads. The registered supply-chain average received HTTP 200 with Gemini finish reason `STOP`, 70 candidate bytes, 584 input tokens and 20 output tokens. The engine returned `INVALID_QUERY_PLAN` with `phase=validation`, `reason=field_unavailable` and `stageIndex=0`. Corrections were disabled, so registered exact and fresh were skipped for this workload. The reports retained response sizes and outcomes. The actual candidate text, field spelling and stage operation remain unknown.

The four traditional raw JSON answers in Test 10D were finite JSON numbers. All four differed from the independent oracle. The advanced and targeted reports were preserved.

| Domain | Workload | Expected | Traditional raw JSON |
| --- | --- | ---: | ---: |
| MSME | Sum | 483264 | 453140 |
| MSME | Average | 4832.64 | 4825.96 |
| Supply chain | Sum | 483264 | 490918 |
| Supply chain | Average | 4832.64 | 4697.5 |

#### Planning and validation trace

| Area | Raw engine cold | Registered engine cold |
| --- | --- | --- |
| Fixture and policy | Admits the 100 authorized fixture rows and applies the client field policy. | Uses the same authorized rows. Registration normalizes and conforms the declaration, projects visible data and schema, and sets the managed dataset ID. |
| Schema | Samples up to 16 elements of each array. The root sample reports `{complete:false,reasons:["sampled-array"],mode:"sample"}`. | Supplies `{complete:true,mode:"declared",reasons:[]}` for the authorized declaration. Dataset scope completeness is separate. |
| Fields | Root array of row objects. The 12 row fields include `procurementCost` and `orderQuantity` as numbers and `warehouse` as a string. | Same field names and types, including the nested shape. The sampled and declared schema objects compared equal in mocks. Property order and completeness metadata differ in the serialized prompts. The historical schema was 592 bytes in both arms. |
| Prompt and pruning | Sends the common DSL instructions, the schema and its status, the question, and the visible description at `data[*].procurementCost`. The historical multi-sentence question fails the exact aggregate pruning pattern and has no marked fields. | Same instructions and pruning decision. The optional V2 dataset binding is checked against the host ID. The prompt context omits that ID. |
| Static validation | Sampled object shapes can defer unknown fields to runtime. A mocked unknown aggregate field reached execution and failed with `invalid_execution` for this exact benchmark wording. | The declaration enables strict schema validation. The same unknown field fails before row execution, with `field_unavailable`. |

The planner instructs V1 to use a root-relative `path` and V2 to start directly on root arrays. The legacy V1 plan is `{"op":"avg","path":"data","field":"procurementCost"}`. The V2 plan is `{"version":2,"pipeline":[{"op":"avg","field":"procurementCost"}]}`. Both use a case-sensitive, row-relative aggregate field. V2 `get.path` uses the root syntax and changes the shape seen by subsequent stages. Array traversal uses numeric indices in root paths. The `[*]` in policy and description paths is metadata syntax. Both valid plans returned `4832.64` through public raw and registered entry points. A separate bare-question replay, `What is the average procurementCost?`, pruned both prompts to the single numeric field. For a pruned first attempt the engine uses the full schema for request validation plus hint-specific checks. A correction receives the full authorized context.

- [Static schema validation](../src/core/static-schema.js) generates the lowercase `field_unavailable` reason when a syntactically valid path cannot resolve against the current shape. V1 checks the root path, filter operands, filter projection and numeric aggregation fields. V2 checks `get` paths, filter leaves, projections, group keys and aggregation fields, order/rank fields, distinct fields, and scalar aggregates. V2 reports the failing stage index. A stage's derived shape can make an earlier field unavailable. A resolvable field of the wrong type produces `incompatible_field_type`.
- [Client planning](../src/core/client.js) parses the candidate JSON, validates the V1 or V2 grammar and parameters, checks field authorization and the optional V2 dataset ID, then validates the full schema and applicable intent. The explicit-field pruning branch can also check against a reduced schema. The same request checks run at execution, including on cache hits. In the historical question, the follow-up sentence after the question mark means the current intent recognizer does not derive an aggregate constraint. The benchmark uses the independent oracle for accuracy. The protected correction tests additionally provide explicit `avg` and `procurementCost` requirements and reject an existing numeric field that disagrees with them.
- [Dataset routing](../src/core/dataset.js) authorizes the managed lookup and binds the planning and execution snapshot. This benchmark registers an unprotected, prefiltered fixture with the client deny policy, and no row filter, tenant or metadata callback. A protected registration can apply tenant, row and metadata grants. A trusted metadata grant can retain an authorized declaration for planning. Refresh of row-filtered snapshots, managed database planning with a declaration, and explicit local managed execution with a declaration also call the static validator. The mock correction tests use a protected registration, verify wrong-tenant access makes zero calls, and reject a denied field or foreign dataset ID before execution.
- The [public schema validator](../src/core/plan.js) calls the same static checker in strict mode, including when the [authenticated planner endpoint](../src/server/planner.js) validates a candidate with a trusted schema. The [public plan formatter](../src/core/public-plan.js) catches strict known-field check failures and emits a redacted summary. A missing marked question field can instead raise the uppercase `FIELD_UNAVAILABLE` or `SCHEMA_INCOMPLETE` before planning. Legacy execution can raise uppercase `FIELD_UNAVAILABLE` for missing root paths, filters and row fields. V2 uses that aggregation executor and has separate runtime field checks. These execution failures are classified generically during planning and differ from the historical lowercase validation reason.

Mock V2 candidates with `procurement_cost`, `ProcurementCost`, `data.procurementCost`, `data[0].procurementCost`, or an initial `get` of `data.items` each reproduced the historical registered error and stage index. A legacy typo yielded the same reason without a stage index. Averages over `warehouse` yielded the type error. These reproductions support an invalid provider reference as the explanation, and valid candidates succeeded on both paths. The exact historical reference and what led the provider to choose it remain unknown.

The bounded mock used a rejected candidate followed by a valid candidate. Generic feedback contained the reason, operation and stage index. It omitted the rejected field name. Execution and plan publication stayed at zero until the valid candidate, which returned `4832.64` within two planner and HTTP calls. Exact and fresh queries reused the validated plan with zero further calls. Repeated invalid candidates and candidates that violated field policy, dataset binding, explicit intent or stage limits failed closed. A first valid candidate made one call, and an HTTP 503 incurred no transport retry.

#### Owner-run Test 10F

Use the historical model and credentials already configured in the owner environment. Both profiles use the historical supply-chain average question at 100 rows and run only raw engine cold, registered cold, registered exact, and registered fresh. The fresh fixture updates a value and replaces a row while keeping 100 records. Each report uses a distinct file. Test 10F refuses to overwrite an existing report. Use a new `--output` path on a repeat.

```powershell
$env:EJE_LIVE_MAX_OUTPUT_TOKENS = '1024'
$env:EJE_LIVE_MAX_REQUESTS = '2'
$env:EJE_LIVE_MAX_TOTAL_OUTPUT_TOKENS = '2048'
node benchmarks/raw-json-live.js --live --test-10f=single-attempt --capture-synthetic-plans --output=release/test-10f-live-single-attempt.json

$env:EJE_LIVE_MAX_REQUESTS = '3'
$env:EJE_LIVE_MAX_TOTAL_OUTPUT_TOKENS = '3072'
node benchmarks/raw-json-live.js --live --test-10f=bounded-correction --capture-synthetic-plans --output=release/test-10f-live-bounded-correction.json
```

The raw engine is single-attempt in both profiles. Bounded registered cold allows two planner calls and one correction, with zero transport retries. The global request and output budgets cover both first attempts and the optional registered correction. The standard input, time and optional cost ceilings still apply. A successful first registered attempt leaves the correction allowance unused.

Each arm reports first-attempt and final accuracy separately, correction count, HTTP attempts, provider-reported input and output tokens, and end-to-end, provider and local latency. First-attempt accuracy applies to cold arms. Skipped arms have no accuracy. `budget.requests` is the total HTTP count. Budget input and output may retain conservative reservations if Gemini omits usage, while the measured token fields in `summary` remain null for incomplete usage. The exact and fresh arms should each report zero calls after a successful registered prime.

The optional capture flag works only for this fixed synthetic fixture. It records the schema mode, completeness and target field type, plus a bounded structural summary using known DSL operations and field names from the visible fixture schema. Recognizable path mistakes retain the canonical field and path shape, with case mismatches tagged and numeric indices replaced by `[index]`. Unknown or unauthorized names are marked redacted. The diagnostic omits raw responses, prompts, dataset IDs, aliases, literals and credentials.

## Test 9A — resource limit consistency

The broad Test 9 correctness and memory runs below are the baseline at `7c79de4`. Test 9A reran the affected resource and correctness checks and repeated the filtered-sum comparison at 10,000 and 100,000 rows. The interrupted session had already recorded the matched Node comparison before implementation in `release/test-9a-before.jsonl`.

```powershell
$env:EJE_RUN_LIVE = '0'
New-Item -ItemType Directory -Path release -Force | Out-Null
node --test tests/resource-limits.test.js tests/large-dataset.test.js tests/planning.test.js
node --test tests/concurrency.test.js tests/field-security.test.js tests/schema-mode-security.test.js tests/tenant-isolation.test.js tests/dataset-security.test.js tests/historical.test.js tests/query-intent.test.js
node --test tests/*.test.js
tsc.cmd --noEmit --strict --target ES2022 --module NodeNext --moduleResolution NodeNext --lib ES2022,DOM tests/consumer.mts
node tests/consumer.mts
node benchmarks/large-dataset.js --min-size=10000 --max-size=100000 --workload=filtered-sum --output=release/test-9a-after.jsonl
node benchmarks/browser-performance.js --min-size=10000 --max-size=100000 --output=release/test-9a-browser.json
```

Run the offline suite with Node.js 22 and 24. The bundled counterpart to the browser benchmark uses the existing browser smoke fixture and a separate worker bundle. On Windows with esbuild and Edge installed, run these commands from the project root.

```powershell
New-Item -ItemType Directory -Path release/.verification/test-9a-browser -Force | Out-Null
esbuild.cmd tests/browser-smoke.js --bundle --platform=browser --format=esm --outfile=release/.verification/test-9a-browser/app.js
esbuild.cmd src/browser/worker.js --bundle --platform=browser --format=esm --outfile=release/.verification/test-9a-browser/worker.js
node tests/browser-harness.js release/.verification/test-9a-browser 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
```

The focused suite passed 93 tests. The security, history, intent and concurrency suite passed 321 tests with one live test skipped. The full suite passed 498 tests on both Node.js 22.23.5 and 24.14.1, with five live tests skipped, zero failures and zero TODOs. Strict TypeScript 7.0.2 and the consumer runtime check passed.

The recovered baseline transcript recorded 481 passes, five live skips and six TODO findings. The interrupted working tree already contained the common admission walk, declared schema key check, browser cap, provider usage reconciliation, and resource error routing. Verification of that state exposed two regressions in the tests. The concurrent snapshot test expected the previous error code, and the worker byte-padding test tried to count elements hidden by its own field policy. Test 9A corrected both and added coverage for dropped input keys, direct schema and Excel admission and alternate registration views. Evidence is under `release/` with the `test-9a-` prefix, including the full Node 22 and 24 TAP reports.

### Node filtered sum before and after

Both runs matched the independent oracle on all 144 measurements. The same fixture seed, workload, machine and Node.js 24.14.1 were used. Before and after runs occurred on different dates with about 1.0 GiB and 2.0 GiB free at startup, respectively. Values are P50 milliseconds, before → after, across seven measured samples per series at 10,000 rows and five at 100,000.

| Fixture | Rows | Raw ask | Registered cold | Exact | Parameterized | Direct registered | Native |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| MSME | 10,000 | 63.28 → 99.97 | 5.83 → 11.93 | 6.53 → 14.93 | 6.45 → 14.08 | 6.78 → 11.34 | 0.484 → 0.651 |
| Supply | 10,000 | 75.62 → 93.75 | 7.56 → 19.06 | 6.21 → 15.19 | 8.09 → 15.70 | 5.64 → 12.92 | 0.790 → 0.798 |
| MSME | 100,000 | 747.20 → 1,062.45 | 58.25 → 82.85 | 77.45 → 107.60 | 86.34 → 104.90 | 80.08 → 65.04 | 7.819 → 7.818 |
| Supply | 100,000 | 953.61 → 1,234.25 | 57.36 → 102.27 | 63.86 → 105.48 | 64.05 → 112.87 | 59.81 → 72.12 | 5.132 → 8.662 |

Raw `ask` now visits every input value for byte and key admission. Its P50 rose in all four series. Differing available memory and changes measured on native and previously registered data show run-to-run variation. The measurements leave the exact admission overhead uncertain. Registration took 182 → 262 ms and 212 → 191 ms at 10,000 rows, and 2,034 → 1,889 ms and 1,846 → 1,619 ms at 100,000 rows for MSME and supply, respectively. No million-row or ten-million-row engine workload was run for Test 9A.

### Edge and worker before and after

Headless Edge 158 matched all 96 results for count and filtered sum at 10,000 and 100,000 rows. The table compares filtered-sum P50 milliseconds with the matching series from Test 9. Each series has five samples at 10,000 rows and three at 100,000. These runs used elevated benchmark limits.

| Fixture | Rows | Standalone main thread | Registered main thread | Worker |
| --- | ---: | ---: | ---: | ---: |
| MSME | 10,000 | 135.0 → 121.0 | 15.6 → 16.4 | 340.6 → 388.3 |
| Supply | 10,000 | 115.4 → 131.2 | 11.9 → 11.9 | 391.2 → 305.8 |
| MSME | 100,000 | 959.0 → 933.7 | 111.5 → 106.1 | 2,427.8 → 2,298.5 |
| Supply | 100,000 | 1,020.8 → 1,142.6 | 115.8 → 107.4 | 2,448.5 → 2,443.6 |

Browser registration, raw `ask`, direct execution and worker submission accepted 9,999 and 10,000 rows and rejected 10,001 at the default cap. They accepted six and seven bytes and rejected eight with a seven-byte cap. Worker cancellation settled in 0.1–0.6 ms after the abort request in three 100,000-row trials. End-to-end settlement took 1.02–1.09 seconds including admission and dispatch. The worker deadline and subsequent recovery passed. All 53 observed workers terminated, with zero active workers or unhandled rejections at the end. The separate esbuild 0.28.2 bundle smoke passed and exercised the default cap at the worker message handler. This run did not measure browser heap or establish the exact overhead with fewer than 100 samples per series.

## Test 9 — large datasets and resource limits

This offline verification uses seeded MSME lending and supply-chain fixtures and an independent JavaScript oracle. The source under `src/` and the package configuration are outside the benchmark changes. The two fixtures include sparse nested objects, arrays and explicit null values. All comparable paths use a policy that denies `internalMarker`. The larger authorization test separately applies tenant, row, historical, metadata and field grants, including revocation and replanning.

### Run from PowerShell

```powershell
$env:EJE_RUN_LIVE = '0'
New-Item -ItemType Directory -Path release -Force | Out-Null
node --test tests/large-dataset.test.js tests/resource-limits.test.js
node benchmarks/large-dataset.js --output=release/test-9-large-dataset.jsonl
node benchmarks/large-dataset.js --native-only --min-size=1000000 --max-size=1000000 --output=release/test-9-native-million.jsonl
node benchmarks/large-dataset.js --native-only --domain=supply --min-size=1000000 --max-size=1000000 --output=release/test-9-native-million-supply-retry.jsonl
node --expose-gc --max-old-space-size=384 benchmarks/large-dataset-memory.js --output=release/test-9-memory.jsonl
node --expose-gc --max-old-space-size=512 benchmarks/large-dataset-memory.js --size=100000 --cycles=4 --output=release/test-9-memory-100k.jsonl
node benchmarks/browser-performance.js --output=release/test-9-browser.json
node --test tests/concurrency.test.js tests/field-security.test.js tests/schema-mode-security.test.js tests/tenant-isolation.test.js
node --test tests/*.test.js
npm.cmd pack --dry-run --ignore-scripts --offline --json --cache release/.verification/npm-cache
```

Run benchmarks sequentially on an otherwise idle machine. Pass `--domain=msme` or `--domain=supply` to isolate a fixture, `--min-size=100000 --max-size=100000` to repeat one size, or `--browser=<executable>` to choose an installed Chromium browser. Include `--max-size=10000000 --allow-10m` to opt into the ten-million-row tier. That tier currently permits the native scalar comparison only, requires the same free-memory guard and starts its own heap- and time-bounded child. Its full fixture exceeds the engine client's 100-million-data-node configuration maximum. The profiling harness also keeps browser runs at or below 100,000 rows.

### Comparison boundaries

| Approach | Timed path |
| --- | --- |
| Raw JSON | `ask` on an already parsed array, with policy projection, sampled schema, mock planning and execution on each call. |
| Registered, cold plan | Reusable registered snapshot and schema with plan caching disabled. Registration is timed separately. |
| Exact plan | Registered `ask`, same question and bindings as the untimed cache prime. |
| Parameterized plan | Registered `ask`, same validated plan and a different numeric binding. The count workload has no binding. |
| Direct plan | Registered `execute` with a prevalidated plan. The timed call includes normal request checks and execution. |
| Native JavaScript | Array length or an independent filter and reducer on the original in-process array. The two scalar queries use only allowed fields and reveal no denied payload. The native timings exclude engine validation and projection. |
| Browser main thread | Both raw `executePlan` and registered `execute` on main. |
| Browser Web Worker | A fresh module worker per `executeInWorker` call, including main-thread policy projection, structured cloning, startup, execution and cleanup. |

The shared Node and browser comparisons use count and a numeric filter followed by sum. The Node harness measures 16 additional plans with registered direct execution. The tests compare the registered and standalone plan results to independent expected outputs for all 18 workloads. The expanded matrix covers low- and high-match filters, low- and high-cardinality grouping, ascending sort, TopK, BottomK, distinct, field selection, bounded date ranges and filtered/grouped/sorted pipelines. Sampled and exhaustive inference and declared schemas are recorded during preparation and checked independently by tests.

The Node harness isolates fixture/size pairs in fresh processes. It records seeded generation time, exact compact UTF-8 JSON byte size, separate projection and schema probes, registration costs, and the first cache-prime request. Warm-up and measured iterations are explicit in the result records. A mock Gemini transport reports fixed synthetic usage of 128 input and 24 output tokens per attempt. End-to-end timing excludes generation, validation of expected results and cache priming. The engine's reported planning time includes other work before and after the provider call. Its reported execution time includes plan/intent checks. The project does not expose independent intent or lookup timing. The separate projection and schema probes are standalone measurements and should not be summed into the end-to-end timings.

The benchmark reports nearest-rank P50 and min/max. P95 requires at least 100 samples and P99 at least 500 per series. Throughput is the reciprocal of mean sequential query latency. Node CPU measurements cover the timed query calls. Heap and RSS are sampled between queries, and OS peak RSS covers the whole child. The event-loop histogram, zero- or one-millisecond timer probes and observed GC include ordinary runtime activity in their measurement windows. Browser CPU and browser heap/RSS are unavailable with this harness. The memory lifecycle run forces GC between cycles and logs post-GC heap, RSS and active Node resource counts. Growth in a single series is insufficient to diagnose a leak.

The host memory check includes a working-set estimate and reserves at least 512 MiB for the OS and other processes. Memory and timeout limits are benchmark-local. Temporary browser profiles are created outside the repository and cleaned up. Data is generated in memory and results go to the ignored `release/` directory. Full live AI and PostgreSQL runs are outside Test 9.

### Offline Node.js results

Run on December 8, 2026 against `7c79de4` using Windows build `10.0.26300`, Node.js `24.14.1` x64 and an Intel Core i5-10210U with eight logical CPUs. The host reported 7.83 GiB of system RAM and 2.18 GiB free at benchmark startup. All 1,940 measured Node queries matched the oracle across both fixtures. Count and filtered sum accounted for 1,364 results and the expanded operation matrix for 576. The measured series recorded 496 logical planner calls, 496 mocked HTTP attempts and 372 cache hits. Each cached series verified its expected cache type on every request. The six Node methods used 25, 25, 7 and 5 measured iterations per series at increasing sizes. Expanded direct workloads used five, five, five and three. P95 and P99 are omitted because the series are too small.

Filtered-sum end-to-end P50 in milliseconds. Each pair is MSME / supply chain.

| Rows | Raw | Registered, cold plan | Exact | Parameterized | Direct | Native |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 2.491 / 2.459 | 1.303 / 1.170 | 0.783 / 0.832 | 0.723 / 0.986 | 0.346 / 0.325 | 0.018 / 0.017 |
| 1,000 | 10.810 / 11.463 | 1.816 / 2.383 | 1.349 / 1.395 | 1.269 / 1.473 | 0.890 / 0.839 | 0.054 / 0.059 |
| 10,000 | 75.934 / 96.738 | 8.984 / 8.363 | 8.159 / 6.913 | 8.670 / 6.724 | 4.934 / 4.702 | 0.531 / 0.411 |
| 100,000 | 909.978 / 1,284.363 | 73.753 / 75.865 | 52.597 / 55.505 | 72.111 / 70.214 | 52.523 / 58.433 | 3.815 / 8.818 |
| 1,000,000 | Skipped | Skipped | Skipped | Skipped | Skipped | 107.578 / 123.640 |
| 10,000,000 | Skipped | Skipped | Skipped | Skipped | Skipped | Skipped |

Count end-to-end P50 in milliseconds. Each pair is MSME / supply chain.

| Rows | Raw | Registered, cold plan | Exact | Direct | Native |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | 2.657 / 2.153 | 0.858 / 0.975 | 0.552 / 0.607 | 0.185 / 0.215 | 0.008 / 0.004 |
| 1,000 | 10.053 / 10.016 | 1.080 / 1.248 | 0.890 / 0.967 | 0.512 / 0.421 | 0.007 / 0.005 |
| 10,000 | 78.367 / 98.250 | 3.938 / 3.436 | 4.383 / 3.652 | 3.405 / 2.215 | 0.014 / 0.009 |
| 100,000 | 1,078.237 / 946.021 | 28.212 / 32.775 | 34.773 / 32.775 | 36.712 / 19.056 | 0.013 / 0.005 |
| 1,000,000 | Skipped | Skipped | Skipped | Skipped | 0.015 / 0.012 |

At 100,000 rows the JSON payloads were 27.74 and 30.69 MB. Generation took 68.1 and 65.5 ms. Sampled inference on projected rows took 0.9 and 1.1 ms versus 188 and 244 ms for exhaustive inference. The standalone field projection took 663 and 681 ms. Sampled-schema registration took 1.99 and 2.29 seconds. Registration with a declared schema took 3.02 and 3.85 seconds, including validation of the supplied values. Single-run preparation numbers are order-sensitive. Registered cold-plan filtered sums were 12.3× and 16.9× faster than raw requests by P50, after registration. Exact and parameterized hits removed all mocked HTTP calls. The exact count median at 100,000 rows remained close to the registered cold median. The native count reads array length in constant time. The engine count traverses rows, and the native filtered-sum baseline bypasses the engine's validation and query setup.

The 100,000-row children peaked at 572 and 623 MiB RSS. Those process-lifetime peaks include both retained registrations in the comparison harness, transient copies, output handling and garbage collection. Five raw filtered sums used 7.19 and 13.03 seconds of process user CPU, versus 0.33 seconds per domain for five registered cold-plan sums. The raw phases observed 82 and 91 GC events totaling 291 and 691 ms. Maximum one-millisecond timer overshoot during those raw phases reached 819 and 1,392 ms. It reached 79 and 61 ms in the corresponding registered cold phases. Parallel V8 work can contribute to process CPU. Actual mock-adapter execution was below 1 ms at P50 in both raw filtered-sum series.

The 100,000-row full sort took 775 and 955 ms at P50, and high-cardinality grouping took 656 and 381 ms. Date-range filtering took 240 and 300 ms. The one-million-row engine arms were skipped with about 1.77 GiB available and 3.29 GiB required by the working-set estimate plus reserve. The native-only run used a lower working-set estimate because it keeps the input array without engine snapshots. An early native attempt reached its guard. Both domains subsequently ran in separate children once the 1.39 GiB admission threshold was met. All 12 measured native results matched their references. The one-million-row payloads measured 278.43 MB and 308.86 MB with peak process RSS of 274 MiB and 399 MiB. The expanded workloads were outside the native-only run. The ten-million tiers were skipped because `--allow-10m` was absent. These measurements describe the tested local machine and limits.

### Headless Edge results

All 312 measured browser queries matched the oracle in Edge 158.0.4370.61. The browser reported 158.0.0.0 in its user agent. The run used two warm-ups and nine measurements at 100 and 1,000 rows, two and five at 10,000, and one and three at 100,000. Browser registration at 100,000 took 2.21 seconds for MSME and 2.62 seconds for supply chain. The initial sandboxed launch failed in Edge's GPU subprocess, and the first outside-sandbox run hit its watchdog. The successful run used per-workload progress capture, a shorter 100,000-row series, and a 150-second watchdog. It removed the temporary profile.

Filtered-sum P50 in milliseconds. Each pair is end-to-end latency / main-thread timer delay.

| Rows | Domain | Main raw | Main registered | Web Worker |
| ---: | --- | ---: | ---: | ---: |
| 100 | MSME | 1.9 / 4.2 | 0.4 / 4.6 | 40.0 / 2.1 |
| 100 | Supply | 1.7 / 4.2 | 0.4 / 4.3 | 63.4 / 2.1 |
| 1,000 | MSME | 11.4 / 11.5 | 2.1 / 4.7 | 66.8 / 9.9 |
| 1,000 | Supply | 8.5 / 8.6 | 1.6 / 4.9 | 89.7 / 15.4 |
| 10,000 | MSME | 135.0 / 135.2 | 15.6 / 15.6 | 340.6 / 145.5 |
| 10,000 | Supply | 115.4 / 115.5 | 11.9 / 12.0 | 391.2 / 151.5 |
| 100,000 | MSME | 959.0 / 959.1 | 111.5 / 111.7 | 2,427.8 / 959.9 |
| 100,000 | Supply | 1,020.8 / 1,021.5 | 115.8 / 115.9 | 2,448.5 / 980.9 |

At 100,000 rows, each filtered-sum series recorded three main-thread long tasks. The worker API projects the input and hands it to structured cloning on the main thread before the worker can run. The benchmark measures dispatch as one step. Main-thread stalls of roughly one second persisted with the worker. A fresh-worker startup and its extra data handling made it slower end to end on these two workloads.

The 10,001-row default browser boundary was rejected by registration and accepted by raw `ask` and the worker path. For three 100,000-row sorts, the harness received a worker start signal, requested cancellation and settled in 0.2–0.5 ms from that request. Start-to-settlement from the original caller was 1.07–1.26 seconds, including projection and dispatch. The worker deadline produced `EXECUTION_TIMEOUT`, and an immediate small query succeeded. The harness observed termination for all 140 workers it created, no active workers at completion and no unhandled rejections. The 1-million and 10-million browser tiers were outside the harness cap. Browser resource readings are limited to the timer, long-task, worker and correctness observations.

### Memory, lifecycle and cache results

Over eight measured cycles using 10,000 MSME rows, all 80 results matched the oracle. The lifecycle covered repeated raw queries, repeated registered queries, two concurrent dataset registrations, update, disposal, cache clearing and same-ID recovery. Across warm-up and measurement, nine mock provider calls observed cancellation. No mock attempt, request ID or cache entry remained after cleanup. The internal in-flight map size is unavailable. The same key replanned and succeeded after each cancellation.

Post-GC heap was 7.52–7.87 MiB during the measured cycles, 7.79 MiB on the last cycle, and 18.57 MiB after the warm-up. RSS after GC ranged from 220 to 224 MiB during the measured cycles. Process peak RSS was 237.5 MiB. Forced collections took 5–12 ms per measured cycle. Three stdio resources remained in each post-GC sample, with no retained timer in those samples. These observations do not establish a general memory-leak guarantee. Independent two-entry cache exercises observed exact and parameterized eviction and replanning, cache clearing, and TTL expiry at the configured 50 ms wall-clock boundary.

A second lifecycle run at 100,000 MSME rows matched all 40 measured queries and recorded five provider cancellations including warm-up. Post-GC heap stayed within 7.39–7.47 MiB during the four measured cycles, while post-GC RSS stayed within 555–558 MiB. Process peak RSS was 663.7 MiB. Each measured cycle consumed 22.2–22.9 seconds of process CPU for registration, updates, queries, cancellation and disposal. The final cache and active-provider counts were zero.

### Resource enforcement and investigation priorities

- Registration rejected snapshots over the exact UTF-8 byte ceiling. Raw `ask` and standalone `executePlan` admitted the same over-budget payload under that setting. Data-node limits applied to both raw and registered inputs. Exhaustive schema inference rejected excessive schema nodes or keys, sampled inference reported incomplete schemas, and declared schema validation rejected excess schema nodes. A declared snapshot with three keys registered successfully under a two-key `maxKeysPerObject` setting.
- Result rows and bytes, intermediate rows and pipeline stages were enforced. Direct execution exposed specific rejection codes. The `ask` facade returned `INVALID_QUERY_PLAN` for the tested oversized result and candidate plan, with execution and validation stages in the respective diagnostics. Rejected workloads did not publish plan cache entries.
- Registration in the browser client enforced the 10,000-row default through `maxDatasetRows`. The separately named `maxBrowserRows` option had no effect, and raw browser `ask` accepted 10,001 rows. Mocked provider call and token reservations applied at the configured limits. The output-token cap was passed to Gemini. The mock's reported output-token overrun was accepted and recorded as usage.
- Planning and overall timeouts aborted the mocked asynchronous provider and forced fresh planning on the next same-key request. A synchronous scan hit its cooperative execution deadline and returned `EXECUTION_TIMEOUT`. Pending-request cancellation released the request ID and discarded the orphaned plan. A same-thread timer cannot preempt synchronous JavaScript, so timer delays are a responsiveness measurement. Timeouts on the main thread rely on cooperative checks between units of work.
- Prioritize consistent documented resource admission and error codes across entry points. For local throughput, profile the repeated raw projection and the copies and serialization at registration. For large authorized data, evaluate execution routing and bounded loading before further increasing the in-process limits. Profile high-cardinality grouping, full sorts and date normalization separately. Worker dispatch and data transfer merit their own profile before relying on workers for responsiveness.

### Offline test runs and artifacts

| Run | Passed | Failed | Skipped | TODO findings |
| --- | ---: | ---: | ---: | ---: |
| Original offline baseline | 419 | 0 | 5 | 0 |
| Focused correctness and resource tests | 62 | 0 | 0 | 6 |
| Concurrency, field security, schema-mode security and tenant isolation | 276 | 0 | 1 | 0 |
| Full offline suite | 481 | 0 | 5 | 6 |

Skipped tests were live provider and PostgreSQL runs. The six TODOs record measured differences in resource coverage and are excluded from the passing counts. The Node, native-only and memory reports are JSON Lines, and the browser report is JSON, under `release/` with the `test-9-` prefix. Test transcripts use TAP. The npm dry run excludes the verification fixtures, browser profiles, reports and test code.

## Query intent validation

`node benchmarks/query-intent.js` measures the added local work for a named, parameterized sum. Each iteration parses caller requirements, resolves fields against a synthetic schema and validates the candidate once or twice. Two checks model candidate validation followed by caller-side revalidation. Each series warms up for 2,000 iterations and measures 101 batches of 100. The percentiles are for per-operation times within those batches.

| Schema fields | One check P50 / P95 (µs) | Two checks P50 / P95 (µs) |
| ---: | ---: | ---: |
| 8 | 14.53 / 25.69 | 12.57 / 15.72 |
| 64 | 27.09 / 35.27 | 28.05 / 51.02 |
| 256 | 81.91 / 127.69 | 79.29 / 100.34 |

This Windows sample used Node.js 24.14.1. The measurements exclude network, hashing and row execution. Resolving a recognized field currently walks the visible schema, so schema width affects the cost. Timing variation between the two series includes warmup and runtime noise. The check adds zero mandatory provider calls. End-to-end production latency and billing impact were outside this measurement.

## Engine workloads

Run `npm run benchmark` on Node.js 22 or newer. The benchmark uses deterministic synthetic rows, a direct JavaScript reducer, sampled schema inference, local execution, a mocked planner, exact and parameterized caches, and a deterministic template. Rows are 100 through 1,000,000. Reported memory is a point-in-time process RSS. The million-row workload uses elevated local limits and is not a supported browser capacity claim. Compare P50 and P95 within the same run. The raw and schema byte counts exclude fixed prompt instructions.

Live AI timing, provider token usage and pricing, live PostgreSQL, a ten-million-row table, LangChain and LlamaIndex were unavailable for this run. No performance claims are made for those comparisons.

## Concurrent MSME requests

Run these commands from the repository root in PowerShell. The example defaults to mocked Gemini. For `--live`, set `GEMINI_MODEL` and `GEMINI_API_KEY` in the local environment first. The live example runs batches of 2, 5 and 10 sequentially and makes at most one cold HTTP call per batch. Retries and corrections are disabled, and a rate limit ends the run.

```powershell
node --test tests/concurrency.test.js
node examples/msme-credit/live-concurrency.js
node benchmarks/concurrency.js
npm.cmd test
node examples/msme-credit/live-concurrency.js --live
```

The benchmark uses 24 synthetic loan applications, a JavaScript reducer as the expected-result oracle, and the real Gemini adapter with an injected mock transport. A barrier waits for every cold caller to begin waiting for a plan before the benchmark starts the 15 ms mock provider delay. Both paths receive an untimed warmup and alternate batch order. For the independent cold baseline, `cache: false` disables both plan caching and sharing. Its exact and parameterized runs use the normal cache after an unmeasured seed. In each measured warm phase, every request hits the intended cache, and both arms make zero planner or HTTP calls.

The benchmark emits JSON Lines with per-phase request totals, accuracy, logical planner calls, mock HTTP starts, retries, cache hits, token usage fields, estimated price, latency, throughput and heap samples. Token counts come from the mock's Gemini usage metadata. Each mock HTTP response reports 128 input and 24 output tokens. The configured synthetic rates are USD 1 and USD 2 per million input and output tokens. A separate test verifies that a mocked 429 followed by a success produces one logical call, two HTTP attempts and one retry, with unknown total usage for the failed attempt. Batch P50 and P95 include all call outcomes. Heap values are single-process samples subject to garbage collection. All mock HTTP attempts settle by the end of each wave. The internal in-flight map size is unavailable through the API and is emitted as `null`. Cleanup tests verify cancellation, request ID release, listener removal and subsequent cold planning on the same key.

### Offline sample on Node.js 24.14.1

All 10,002 measured requests succeeded and matched the expected results. Each column with two values shows shared planning followed by independent planning. Milliseconds and throughput are rounded here. The raw run includes warm-phase metrics and heap samples for every level.

| Requests | Cold planner calls and HTTP attempts | Calls avoided | Reduction | P50 ms | P95 ms | Wall ms | Requests/s | Estimated USD saved |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2 | 1 / 2 | 1 | 50% | 21.0 / 23.8 | 21.7 / 24.2 | 21.7 / 24.2 | 92 / 82 | 0.000176 |
| 5 | 1 / 5 | 4 | 80% | 29.4 / 25.7 | 30.4 / 26.7 | 30.4 / 26.7 | 165 / 187 | 0.000704 |
| 10 | 1 / 10 | 9 | 90% | 30.3 / 29.0 | 33.1 / 31.3 | 33.1 / 31.3 | 302 / 319 | 0.001584 |
| 50 | 1 / 50 | 49 | 98% | 49.0 / 84.6 | 58.3 / 95.2 | 59.1 / 96.4 | 847 / 519 | 0.008624 |
| 100 | 1 / 100 | 99 | 99% | 92.9 / 147.0 | 106.5 / 160.0 | 108.4 / 161.8 | 923 / 618 | 0.017424 |
| 500 | 1 / 500 | 499 | 99.8% | 265.3 / 457.1 | 331.5 / 514.9 | 340.7 / 521.5 | 1,468 / 959 | 0.087824 |
| 1,000 | 1 / 1,000 | 999 | 99.9% | 445.6 / 752.0 | 572.0 / 861.7 | 586.2 / 876.3 | 1,706 / 1,141 | 0.175824 |

At 1,000 cold requests, the shared and independent runs ended at about 89 and 99 MiB of heap, respectively. The shared run used 128 mock input tokens and 24 mock output tokens, and the independent run used 128,000 and 24,000. Cold shared planning reduced P95 by about 290 ms and improved throughput by about 565 requests/s in that batch. Cold P95 was higher for sharing at 5 and 10 requests in this sample. These timings describe local mocked workloads. Live latency, rate limits, bills and production capacity require separate measurement.

### Revocation regression

The revocation regression holds two shared callers at a mock Gemini response barrier, revokes access, and releases the response. Both callers receive `ACCESS_DENIED` and the exact cache remains empty. Restoring access requires a new planning call. The suite also covers a surviving authorized waiter, host grant revisions and revocation signals, and invalidation between execution and cache publication.

```powershell
node --test --test-name-pattern='plans from wholly revoked' tests/concurrency.test.js
```

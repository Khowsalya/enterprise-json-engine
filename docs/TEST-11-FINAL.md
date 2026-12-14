# Test 11 consolidated competitor benchmark and hardening

Version `0.3.0-beta.1` on `feature/beta-release`, with committed baseline `b2d5018` and existing workspace changes. Test 11 offline verification is complete. Engine live acceptance passed for the two targeted cases in the saved owner run. Competitor live acceptance is incomplete.

## Production and benchmark changes

The shared planner prompt now shows zero-based array indexes, a generic nested object and array lookup, the `data` root relative to each V2 `get` stage input, and the difference between scalar lookup and array-preserving `limit`. The addition is 284 UTF-8 prompt bytes. The earlier capture measured a 292-byte increase after JSON serialization. The provider interfaces, validated DSL, authorization checks and resource budgets are unchanged. The existing cache identity already includes the prompt and authorization context. Automatic deterministic compilation remains outside this release phase. [Planner instructions](../src/core/client.js) · [Prompt measurements and prior timeout investigation](TEST-11C4-PLANNING-RELIABILITY.md)

The consolidated owner runner uses one broker and one ledger across the engine cases, eligible corrections, LlamaIndex and LangChain. The new offline lifecycle benchmark runs both installed Python frameworks on original and updated fixture snapshots. It measures the native configuration and an optional cache configuration separately. [Owner-run entry point](../benchmarks/live-gemini-comparison.js) · [Lifecycle benchmark](../benchmarks/competitor-lifecycle.js)

## Workload capabilities

The independent oracles calculate answers in JavaScript from the authorized snapshot. Test 11B ran the pinned LangChain Classic JSON Agent and the pinned LlamaIndex JSON Query Engine through their actual Gemini adapters. Its scripted provider replies drive real JSON tools, JSONPath evaluation and synthesis. A prediction supplied by a mock is evidence of operation support and integration. Natural-language planning accuracy requires live verification.

| Workload | Raw JSON with LLM | Enterprise JSON Engine | LangChain JSON Agent | LlamaIndex JSON Query Engine | Native JavaScript |
| --- | --- | --- | --- | --- | --- |
| Nested scalar lookup | Reads authorized snapshot | Indexed V1 or V2 `get`, raw or registered | Indexed `JsonSpec` tool read, then model answer | JSONPath read and model synthesis. Match-only profile can return one scalar. | Direct indexed path |
| Count, sum, average, min, max | Model computes over supplied rows | Deterministic count and aggregations | Native tools supply evidence. Scripted model aggregates where the display and turn budgets allow. | JSONPath supplies evidence. Count, min and max also have match-only cases. Sum and average use synthesis. | Count and reducers |
| Filters and parameterized queries | Values accompany the question | Typed V2 bindings are applied locally. Compatible plans can be reused across values. | Prompt values and tool observations drive reasoning. Common threshold cases were scored. | JSONPath predicate with supplied values. Common threshold and other filtered cases were scored. | Predicates and reducers |
| Sorting and top-K | Model reasons over available rows | Deterministic sort, rank and limit | Multi-field ranking was outside the native evidence profile. The larger-display profile could attempt it where the snapshot fit. | JSONPath rank and slice with synthesis for projection | Sort and slice |
| Grouping and combined stages | Model reasons over available rows | Deterministic grouping, aggregation, ordering and limits | The larger-display profile could perform scripted reasoning over complete evidence where it fit. | JSONPath supplies rows or groups of matches to model synthesis. | Group and reduce |
| Repeats, updates and fresh data | Test 10 separately measured a versioned host answer cache | Reuse compatible validated plans and execute on current data. Invalidate when schema, scope or authorization changes. | Default repeat calls model. Optional `InMemoryCache` reuses model generations within a snapshot. Rebuild after update. | Default repeat predicts and synthesizes. Optional host HTTP memo reuses mock response bodies within a snapshot. Rebuild after update. | Run against current snapshot |

The 24 matched Test 11B cases include nested lookup, count, sum, average, min, max, filtering, filtered sum, distinct and threshold binding. Date filtering, sorting with a composite pipeline, grouping, top-K and sparse nested inputs have broader coverage in the per-workload matrix. Support and budget exclusions are separate from incorrect answers. [Test 11B per-workload results](../release/test-11b-offline-final.md) · [Capability and fixture definitions](../benchmarks/competitor-workloads.js)

## Cold accuracy and performance

These are the 24 matched Test 11B cases per arm. Native JavaScript timings use the same case IDs. HTTP counts below are intercepted mock requests. Input/output tokens are text-byte estimates. The USD columns apply illustrative rates of USD 1 per million input tokens and USD 2 per million output tokens to those estimates for every arm. They are not billed costs. P95 is omitted for these 24-case samples. All matched arms had zero incorrect answers, refusals and malformed results in this scripted run.

| Arm | Correct / attempted | AI calls / mock HTTP | Request bytes | Estimated input / output | Illustrative USD total / per correct | P50 ms | Peak process RSS MiB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Raw JSON cold | 24 / 24 | 24 / 24 | 687,428 | 150,511 / 170 | 0.150851 / 0.006285 | 1.659 | 112.5 |
| Engine raw cold | 24 / 24 | 24 / 24 | 67,898 | 14,505 / 466 | 0.015437 / 0.000643 | 3.468 | 112.5 |
| Engine registered cold | 24 / 24 | 24 / 24 | 67,874 | 14,501 / 466 | 0.015433 / 0.000643 | 2.434 | 112.5 |
| LangChain native | 24 / 24 | 252 / 252 | 1,044,066 | 239,951 / 7,054 | 0.254059 / 0.010586 | 83.309 | 144.3 |
| LlamaIndex native | 24 / 24 | 48 / 48 | 68,779 | 14,853 / 446 | 0.015745 / 0.000656 | 17.343 | 178.7 |
| Native JavaScript | 24 / 24 | 0 / 0 | 0 | 0 / 0 | 0 / 0 | 0.038 | 112.5 |

The full 10–10,000 row run had 686 correct attempts, 1,040 intercepted requests, 128 unsupported profile cases and 146 budget preflight exclusions. The native LangChain profile attempted 26 of 120 cases, with 40 unsupported and 54 budget exclusions. Its larger-display profile attempted 64 with 56 budget exclusions. Native LlamaIndex attempted 114 with six budget exclusions. Its match-only profile attempted 32 with 88 unsupported. Raw JSON attempted 90 with 30 budget exclusions. Both cold engine arms and native JavaScript attempted all 120 each. Across the full set, the recorded P50/P95 in milliseconds were 12.899/187.561 for raw engine, 3.001/19.315 for registered engine, 23.396/1,346.392 for native LlamaIndex and 0.083/1.823 for native JavaScript. The sample mixes sizes and workload types. Raw JSON and LangChain had fewer than 100 attempts each.

RSS is a cumulative process peak. JavaScript arms share the Node process. Python timings include host coordination and separate framework processes. At 10,000 rows, engine registration took 270 ms for MSME and 310 ms for supply chain. Native LangChain setup in its running worker took 1.54/1.52 seconds, and native LlamaIndex took 2.42/2.25 seconds. The setups reflect different work and exclude Python import time. Full-arm peak RSS reached about 253 MiB for the shared Node process, 171 MiB for LangChain and 179 MiB for LlamaIndex on this run. These figures characterize the benchmark host and workloads. [Raw Test 11B evidence](../release/test-11b-offline-final.json)

## Cache, updates and concurrency

Test 10 provides the engine comparison on 10–100,000 rows. All 1,140 timed cases matched the oracle and the expected cache state. Each cold planning arm made 140 mock calls. The three warmed engine arms below had zero additional calls, request bytes, tokens or provider cost after priming. Updated compatible snapshots returned fresh values. The separate seven-case lifecycle exercised TTL expiry, schema invalidation, clearing, narrowed authorization and revocation. Its versioned raw answer-cache arm made zero calls for 140 identical repeats and 140 calls after answer invalidation.

| Test 10 offline registered path | Correct | Plan hits | Extra mock HTTP | P50 ms | P95 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Cold | 140 / 140 | 0 | 140 | 2.264 | 82.416 |
| Exact repeat | 140 / 140 | 140 / 140 | 0 | 1.424 | 101.350 |
| Parameter rebound | 10 / 10 | 10 / 10 | 0 | 1.711 | — |
| Fresh execution after compatible update | 140 / 140 | 140 / 140 | 0 | 1.536 | 139.375 |

The existing engine concurrency evidence compares 1,000 simultaneous identical requests with shared planning versus independent calls. It recorded 1 versus 1,000 planner calls and mock dispatches, P50 of 445.6 versus 752.0 ms, and P95 of 572.0 versus 861.7 ms. The regression verifies authorization revocation before publication and cancellation without stale cache entries. The competitor lifecycle below is sequential. Equivalent competitor request coalescing and parameterized plan reuse were outside the tested configurations. [Test 10 offline evidence](../release/test-10-offline.json) · [Concurrency evidence and boundaries](BENCHMARKS.md#concurrent-msme-requests)

The new 32-case lifecycle used the nested workload in both domains. For each installed framework and cache configuration, it queried and repeated an original snapshot, rebuilt with a changed first tag, then queried and repeated the updated snapshot. All 32 matched the independent oracle. Each first-query row below includes two original and two updated attempts. Both optional configurations invalidated their cache at rebuild. Both continued to execute the real JSON tool or JSONPath work on repeats. LangChain's optional cache reused 12 of 24 model generations across the four cold and four repeat queries. The optional LlamaIndex host memo reused eight of 16 transport replies while the framework still made its prediction and synthesis calls.

| Framework and configuration | First / repeat mock HTTP | First / repeat framework model calls | First / repeat request bytes | First / repeat P50 ms |
| --- | ---: | ---: | ---: | ---: |
| LangChain default | 12 / 12 | 12 / 12 | 41,328 / 41,328 | 12.906 / 12.100 |
| LangChain with `InMemoryCache` | 12 / 0 | 12 / 0 | 41,328 / 0 | 11.511 / 3.489 |
| LlamaIndex default | 8 / 8 | 8 / 8 | 11,486 / 11,486 | 9.705 / 9.172 |
| LlamaIndex with snapshot-scoped host memo | 8 / 0 | 8 / 8 | 11,486 / 0 | 10.168 / 9.458 |

First-query token estimates were 9,437/262 for LangChain and 2,482/69 for LlamaIndex in both configurations. Default repeats spent the same mock transport budget, while cached repeats made zero HTTP requests. Optional-cache peaks were about 139 MiB for LangChain and 145 MiB for LlamaIndex. Each lifecycle latency cell covers four samples. The LlamaIndex memo is a host benchmark control limited to successful mock responses and 16 entries per snapshot. Caching behavior and timings apply to these configurations. [New lifecycle report](../release/test-11-final-competitor-lifecycle.json)

## Security and resource comparison

| Control | Engine verification | Raw and competitor boundaries |
| --- | --- | --- |
| Restricted fields, rows and tenants | Core validates field paths against policy and the registered client resolves authorized rows and access revisions before execution and cache publication. Regression checks distinct tenants, denies fields and verifies refresh and revocation. | The host provides a pre-authorized snapshot. Denied-field and excluded-row canaries are checked before broker transport. Python runs with sanitized environment and a socket audit guard. The tested `JsonSpec` and JSONPath engines operate on the supplied snapshot. |
| Prompt injection, malformed plans and unsafe paths | The prompt treats inputs as untrusted. Strict grammar, intent and safe own-property traversal enforce the execution boundary. Regressions cover malicious instructions, wrong operands, malformed paths and fail-closed correction. | The raw model can see all supplied authorized values. JSON tool parsing and JSONPath grammar provide framework-local constraints. The host controls data disclosure, tool scope, scoring and sanitized diagnostics. Malformed model/path/synthesis and transport failure were exercised with actual pinned adapters. General-purpose injection resistance was not established for the competitor arms. |
| Requests, tokens, deadlines and cancellation | Core call, token, byte, query and execution ceilings include cancellation and accounting when provider usage is unknown. | The broker sets shared call, byte and token budgets, clamps HTTP timing, stops dispatches on quota and guards fixed endpoint/model and payload. The Python worker watchdog cancels outstanding broker work. LangChain's tool iteration limit is framework-native. |
| Large data, results and process memory | Test 9/9A measured up to one million JSON rows with explicit benchmark budgets. Regression covers row/byte/node admission, intermediate rows, output shape/size and cooperative cancellation in Node, browser and worker. | Test 11B exercised both competitors through the 10,000-row configured tier, with separate evidence and size exclusions. LangChain display limits are part of the selected tool profile. The host enforces snapshot, request, response and process time gates. The 100,000-row competitor tier was outside the verified run. |

Prompt text cannot replace authorization. The tests cover the stated deployment boundary, including host protections around the competitor arms. Direct JavaScript in the baseline receives the already-authorized data and runs the independently specified operation. [Security tests](../tests/tenant-isolation.test.js) · [Resource gates](../tests/resource-limits.test.js) · [Previous large-data measurements](BENCHMARKS.md#test-9a--resource-limit-consistency) · [Worker broker tests](../tests/live-gemini-comparison.test.js)

## Historical live evidence

The original Test 11C owner run stopped at HTTP 429 after 17 requests. It recorded raw JSON 3/3 correct, raw engine 0/3 with one incorrect, one malformed and one refusal, registered engine 0/3 with one incorrect and two malformed, LangChain 0/4 with three malformed and one provider failure, and LlamaIndex 0/3 with three malformed. One phase was incomplete. Raw JSON had 9,367 reported input and 18 output tokens and USD 0.002855 estimated cost, or USD 0.000952 per correct result under the recorded rate card. The other arms had zero correct results in that run, so cost per correct was undefined. Some provider usage was missing. These are historical observations, before the intent, deadline and prompt fixes. [Original live report](../release/test-11c-live-20261213-054630-765.json)

Test 11C.2 confirmed a 3-second planning timeout on the raw MSME case and a malformed V2 path on the supply-chain registered case. The registered HTTP response reported 595 input and 110 output tokens at USD 0.0004535 estimated cost. Test 11C.4 reproduced both failures offline and verified the corrected deadline and bounded correction. [Owner 11C.2 report](../release/test-11c2-engine-20261213-124033-000.json) · [Offline timeout and correction evidence](TEST-11C4-PLANNING-RELIABILITY.md)

## Final owner live results

The December 13 owner run used `gemini-3.5-flash-lite` via Gemini `v1beta` with `MINIMAL` thinking. It recorded four HTTP 200 dispatches, one per case, with no budget stop and no correction phase. Both engine cases returned the expected scalar `priority` on their initial attempts. The runner recorded `complete: false` after both competitor cases returned malformed results. [Saved final live report](../release/test-11-final-live-20261213-134812-431.json)

| Case | Outcome | Reported input / output / total tokens | Case elapsed ms | HTTP elapsed ms | Estimated cost (USD) |
| --- | --- | ---: | ---: | ---: | ---: |
| Engine raw MSME, `msme/10/nested-leaf/1` | Correct | 665 / 18 / 683 | 1820.182 | 1796.171 | 0.0002445 |
| Engine registered supply chain, `supply/10/nested-leaf/1` | Correct | 665 / 27 / 692 | 664.519 | 651.751 | 0.000267 |
| LlamaIndex native, `msme/10/nested-leaf/1` | Malformed | 357 / 16 / 373 | 1317.950 | 1295.230 | 0.0001471 |
| LangChain native, `msme/10/nested-leaf/1` | Malformed | 745 / 399 / 1144 | 3482.840 | 3291.414 | 0.001221 |

The four dispatches totaled 2,432 reported input tokens, 460 output tokens and 2,892 total tokens. The sum of the four reported cost estimates was USD 0.0018796, including USD 0.0005115 for the two engine cases. The report used its recorded standard paid rate card of USD 0.30 per million input tokens and USD 2.50 per million output tokens. Cached and thought token counts were missing on all four responses. Costs are estimates from the saved usage, and timings are rounded to three decimal places.

- **Engine.** Gemini returned `STOP` and a recognized legacy `get` for `data[0].detail.tags[0]` in both cases. Raw MSME took 1817.093 ms to plan and 1.170 ms to execute. Registered supply chain took 659.033 ms to plan and 0.375 ms to execute. Both completed execution with no validation diagnostics.
- **LlamaIndex.** Gemini returned `STOP` with one text part. The saved diagnostic classified the JSONPath candidate as unrecognized syntax. Prediction completed, then `jsonpath-find` failed. The recorded failure phase was `jsonpath-parse` with `ValueError`.
- **LangChain.** Gemini returned `MAX_TOKENS` with three text parts. The saved ReAct diagnostic recorded both a final-answer marker and a `json_spec_list_keys` action referencing `data`. It classified the final answer as invalid JSON. The recorded failure phase was `react-parse` with `ValueError`.

Engine live acceptance passed for these two targeted cases. Competitor live acceptance is incomplete. This sample provides case-level observations and is too small to support general framework rankings or latency percentiles.

## Recorded owner-run configuration

The owner plan reserves up to 2 single-attempt engine requests, up to 4 across eligible bounded-correction cases, up to 2 for LlamaIndex, and up to 5 for LangChain. A fresh correction-profile run starts only for an engine case whose first HTTP 200 response was rejected as a correctable plan and did not execute. Timeouts, refusals and recognized intent mismatches do not enter that phase. HTTP 429 and structured quota or rate-limit errors stop further provider dispatches. Completed records remain in the report. The global cap is 13 HTTP requests, 60,000 reserved input tokens, 6,656 output tokens and 512 output tokens per HTTP request. Deadlines are configurable and the command sets HTTP/planning/execution/overall limits of 15/30/12/45 seconds. The four-case schedule was exercised at its full 13-request budget through mocked HTTP, including both installed frameworks. Test 10 owner runs already verified exact and compatible fresh-data hits with zero additional HTTP. No extra live cache cases are scheduled. [Live Test 10 cache evidence](../release/test-10-live.json)

The documented owner-run command for this verification was the following. Node loads an existing `.env` when present and otherwise uses the configured environment. Output files use a new timestamp.

```powershell
$env:EJE_RUN_LIVE='1'; node --env-file-if-exists=.env benchmarks/live-gemini-comparison.js --live --consolidated --model gemini-3.5-flash-lite --max-requests 13 --max-input-tokens 60000 --max-output-tokens 6656 --max-output-per-request 512 --request-timeout-ms 15000 --engine-planning-timeout-ms 30000 --engine-execution-timeout-ms 12000 --engine-total-timeout-ms 45000 --output "release/test-11-final-live-$(Get-Date -Format 'yyyyMMdd-HHmmss-fff').json"
```

## Final offline gates and Test 12 readiness

| Gate | Result |
| --- | --- |
| Node 24.14.1 full suite | 569 passed, 5 opt-in live skips, 0 failures, 0 TODOs |
| Node 22.23.5 full suite | 569 passed, 5 opt-in live skips, 0 failures, 0 TODOs |
| Focused Node 24 suite | 433 passed, 1 opt-in live skip, 0 failures, 0 TODOs |
| Strict TypeScript | Source and offline-installed consumers checked with TypeScript 7.0.2 |
| Browser and worker | Headless Edge executed the bundles, including worker policy and authenticated loopback planning |
| Package | Offline `npm pack --dry-run`, actual pack manifest comparison and offline tarball install with both Node versions |

The focused run covered planner behavior, security, tenant isolation, cache and concurrency, resource limits and installed competitor adapters. The full-suite skips were the Gemini example smoke check and the Gemini, OpenAI, Ollama and PostgreSQL live integrations. The new tarball is in `release/.verification/test-11-final/` and the historical release artifacts were preserved. [Focused TAP](../release/test-11-final-focused-node24.tap) · [Node 24 TAP](../release/test-11-final-full-node24.tap) · [Node 22 TAP](../release/test-11-final-full-node22.tap) · [Browser smoke](../release/test-11-final-browser.txt) · [Pack dry run](../release/test-11-final-pack-dry-run.json)

Test 12 proceeds with multi-provider and PostgreSQL integration work. Comparable live accuracy, tail latency, cross-framework concurrency and production security for untrusted competitor workloads remain outside the verified results.

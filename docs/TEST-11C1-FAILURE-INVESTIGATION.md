# Test 11C.1 live competitor pilot failure investigation

The Test 11C pilot scheduled 20 evaluations, attempted 16, scored 3 correct and dispatched 17 HTTP requests. The CLI returned exit code 1 because the pilot had incomplete shared coverage and failed evaluations. The original [JSON report](../release/test-11c-live-20261213-054630-765.json) and [Markdown report](../release/test-11c-live-20261213-054630-765.md) were inspected in full. This investigation made zero live API requests.

Branch `feature/beta-release`, committed baseline `b2d5018`. The original SHA-256 hashes matched before and after the investigation.

| Report | SHA-256 |
| --- | --- |
| JSON | `28733421d37ab1521e8e9f4b9c2116a640b47045512f8c9d5dfd447b945cdeb4` |
| Markdown | `cb044771b9f52b365e4a0fdc0645d136c3286272261210f3f604b46ecd16420c` |

## Per-case findings

The historical report retained the expected value for every arm. Actual values and types, generated plans, predicted JSONPath strings, agent tool inputs and observations, detailed validation errors, and the HTTP 429 body and headers were absent. A successful execution or a local stage does not identify its output. Each row below records all retained outcome-specific evidence and the execution state supported by that evidence. Every evaluated case used cold execution with application plan and result caching disabled. No plan or result cache was used, and provider prompt-cache token counts were unreported on all 17 dispatches.

| Domain and row counts | Exact natural-language question | Independent expected value |
| --- | --- | --- |
| MSME, 10 and 100 | In the first record in input order, what is the first tag in detail.tags? Use the MSME lending synthetic report. | String `"priority"` |
| Supply, 10 and 100 | In the first record in input order, what is the first tag in detail.tags? Use the supply chain synthetic report. | String `"priority"` |

`MSME/10`, for example, identifies the MSME question above on 10 authorized rows. All rows use workload ID `nested-leaf/1`. A dash in the HTTP column indicates no dispatch.

| Case | Framework and arm | HTTP status / finish reason | Recorded outcome and diagnostics | Execution |
| --- | --- | --- | --- | --- |
| MSME/10 | Traditional raw JSON | 200 / STOP | Correct. The strict scorer implies the decoded value was the expected string. The report omitted the actual result. | Answer decoded and scored |
| MSME/10 | Enterprise JSON Engine raw | 200 / STOP | Incorrect. Planning took 1,197 ms and execution took 0.954 ms. The exact plan, value and type cannot be reconstructed. | Completed |
| MSME/10 | Enterprise JSON Engine registered | 200 / STOP | Malformed, `INVALID_QUERY_PLAN`. The report omitted the underlying validation or execution phase and the candidate. The exact reason cannot be reconstructed. | Completion unverified |
| MSME/10 | LangChain native | 200 / STOP, then 200 / MALFORMED_FUNCTION_CALL | Malformed, `ValueError`. One `list-keys` stage occurred after the first agent turn. The second provider response was marked as a malformed function call. Exact tool input, observation, response content and exception cause are unavailable. | Local list-keys stage ran. Agent did not return a final answer. |
| MSME/10 | LlamaIndex native | 200 / STOP | Malformed, `ValueError`. Prediction reached `jsonpath-find`, and synthesis never started. The exact JSONPath and parse or evaluation exception cannot be reconstructed. | JSONPath processing entered and failed |
| Supply/10 | Enterprise JSON Engine raw | 200 / STOP | Malformed, `INVALID_QUERY_PLAN`. The report omitted the underlying phase and the candidate. The exact reason cannot be reconstructed. | Completion unverified |
| Supply/10 | Enterprise JSON Engine registered | 200 / STOP | Incorrect. Planning took 1,538 ms and execution took 0.991 ms. The exact plan, value and type cannot be reconstructed. | Completed |
| Supply/10 | LangChain native | 200 / STOP | Malformed, `ValueError` on turn 1 with zero local tool calls. The exact adapter or parser cause cannot be reconstructed. | Agent did not return a final answer |
| Supply/10 | LlamaIndex native | 200 / STOP | Malformed, `ValueError` after prediction reached `jsonpath-find`. The exact JSONPath and parse or evaluation exception cannot be reconstructed. | JSONPath processing entered and failed |
| Supply/10 | Traditional raw JSON | 200 / STOP | Correct. The strict scorer implies the expected string. The report omitted the actual result. | Answer decoded and scored |
| MSME/100 | Enterprise JSON Engine registered | 200 / STOP | Malformed, `INVALID_QUERY_PLAN`. The report omitted the underlying phase and the candidate. The exact reason cannot be reconstructed. | Completion unverified |
| MSME/100 | LangChain native | 200 / STOP | Malformed, `ValueError` on turn 1 with zero local tool calls. The exact adapter or parser cause cannot be reconstructed. | Agent did not return a final answer |
| MSME/100 | LlamaIndex native | 200 / STOP | Malformed, `ValueError` after prediction reached `jsonpath-find`. The exact JSONPath and parse or evaluation exception cannot be reconstructed. | JSONPath processing entered and failed |
| MSME/100 | Traditional raw JSON | 200 / STOP | Correct. The strict scorer implies the expected string. The report omitted the actual result. | Answer decoded and scored |
| MSME/100 | Enterprise JSON Engine raw | 200 / STOP | Refusal, `QUERY_UNSUPPORTED`. The planner's closed union establishes a structured `cannot_answer` outcome. Gemini did not report a safety block, and offline valid plans establish the question was answerable. The provider's rationale is unknown. | No local query execution |
| Supply/100 | LangChain native | 429 / unavailable | Provider failure, `GoogleRateLimitError`. First agent turn. The exact quota, retry timing and sanitized error fields were absent from the historical report. | No local tool calls or final answer |
| Supply/100 | LlamaIndex native | — | `budget_or_provider_stop`, `provider_http_429`. No candidate or diagnostics. | Never started |
| Supply/100 | Traditional raw JSON | — | `budget_or_provider_stop`, `provider_http_429`. No candidate or diagnostics. | Never started |
| Supply/100 | Enterprise JSON Engine raw | — | `budget_or_provider_stop`, `provider_http_429`. No candidate or diagnostics. | Never started |
| Supply/100 | Enterprise JSON Engine registered | — | `budget_or_provider_stop`, `provider_http_429`. No candidate or diagnostics. | Never started |

## Exact stop condition and accounting

Dispatch 17 was the first LangChain turn for `supply/100/nested-leaf/1`. The broker saw HTTP 429 and set the shared stop reason to `provider_http_429` as soon as it read the response status. The SDK surfaced `GoogleRateLimitError`. Case rotation placed LangChain first for this workload. The next four arms checked the same broker latch and never dispatched. Earlier malformed outputs and structured refusal did not latch a stop, and later arms continued after them. The final HTTP error was a shared provider stop under the configured policy. The report does not identify whether the underlying limit was requests per minute, tokens per minute, a daily quota, project limits or another provider constraint.

| Limit | Configured | At stop |
| --- | ---: | --- |
| Shared HTTP requests | 40 | 17 dispatched, including the 429. 23 slots available. |
| Shared estimated input tokens | 60,000 | 26,561 debited. 33,439 available. |
| Shared output tokens | 12,000 | 2,128 debited. 9,872 available. |
| Output per request | 512 | Largest known output 502. No observed overrun. |
| Shared normalized request bytes | 262,144 | 73,137 used. 189,007 available. |
| Per-request / per-response bytes | 49,152 / 65,536 | Largest 27,193 / 2,507. |
| LangChain HTTP turns per case | 5 | Largest 2. Final case stopped on turn 1. |
| Request, case and run timeouts | 15 s, 75 s, 300 s | Zero timeout classifications. The sum of dispatch timings was 26.97 s. The report omitted total run wall time. |

- Before dispatch 17, 16 requests had consumed 69,863 bytes, 25,341 reserved input tokens and 1,616 reserved output tokens. Dispatch 17 added 3,274 bytes, an estimated input debit of 1,220 and an output reservation of 512. There was capacity for that request under every local limit.
- Input accounting used `ceil(normalized UTF-8 request bytes / 3) + 128` and reconciled upward when reported input exceeded an estimate. The 26,561 total equals the sum of estimates. Known input was 17,047 across 16 requests. The difference was 8,294 of conservative estimation margin plus 1,220 retained for the HTTP 429 request with missing usage.
- Known output was 1,104 across 15 requests. Of 8,704 initially reserved, 6,576 were released when actual output was available. The 2,128 remaining comprised 1,104 known output plus 1,024 retained for two unknown outputs, one on the malformed function-call turn and one on the 429. Known provider totals summed to 18,151 across 16 dispatches. Partial sums do not represent total billed usage. The runner awaited each case in sequence, so there were zero requests in flight at report completion. The remaining debits are consumed amounts or retained reservations for unknown usage.

## Enterprise JSON Engine

- Valid V1 and V2 `get` plans at `data[0].detail.tags[0]` match the independent oracle through raw and registered entry points on all four frozen snapshots. A V2 chain can open the root array, first row, nested object and tags array using `data` relative to each stage's input. V1 `filter` takes row-relative `field: "detail.tags[0]"` and returns an array. V2 `filter` followed by `get` returns the selected scalar. V2 `select` accepts top-level field names and rejects dotted nested projections by design.
- Both planner contexts contained the nested tag path and equivalent field descriptions. Raw sampled 10 rows, so the 10-row fixtures were complete and the 100-row fixtures reported `sampled-array`. Registered used the authoritative declared schema. There was no pruning for the pilot questions. An explicit-field pruning example kept the nested scalar and its filter field and produced the oracle value. Denying the tag elements rejected the candidate in both APIs before execution.
- Mock candidates with an omitted root, a missing root index, a field typo and a dotted V2 `select` fail for different reasons. In the typo case the declared schema rejects during validation, and the permissive sampled object shape defers a missing property to execution. Both return `INVALID_QUERY_PLAN` after one attempt in the pilot configuration. Those are different fail-closed paths and cannot be distinguished in the old report. No deterministic defect was found in the supported nested lookup executor.
- The current intent recognizer does not constrain the exact introductory phrase `In the first record in input order` with an indexed nested target. On both entry points a plan that reads `data[8].detail.tags[0]` is structurally valid, executes, and returns `"standard"`. A plan returning the entire tags array also differs from the scalar oracle. A recognized projection form such as `What is the first record's detail.tags?` rejects an unrelated field with `QUERY_INTENT_MISMATCH`. The wrong-row result establishes a production intent coverage gap, but cannot identify either historical incorrect plan.
- Both supported structured refusals stop before execution. An envelope that combines a refusal and plan fields is malformed. The historical MSME/100 raw outcome was a valid application refusal for an answerable question. The comparison scored it separately. Neither malformed cases nor valid refusals populate a plan cache.

The failing production regression is the TODO test named *the exact pilot question should reject the wrong row before execution* in [tests/test-11c1.test.js](../tests/test-11c1.test.js). The smallest proposed production change is a narrowly scoped general recognizer for an explicit first record in input order and an explicit first element of a known array field. Compare the ordered source path and required scalar shape for the unambiguous intent, after authorization and schema validation. Permit equivalent V1/V2 path spellings and V2 traversal, and test that valid sequential traversal still passes and an unrelated field, nonzero index, or array result fails. Leave other question forms under the current rules. Production source remains subject to project owner approval.

## LangChain

- The native worker uses `langchain-community` 0.4.2, `langchain-classic` 1.1.0, `langchain-core` 1.9.4, `langchain-google-genai` 4.6.0 and Google Gen AI SDK 3.7.0. The benchmark intercepts the SDK's synchronous `httpx2` transport and forwards a Gemini `generateContent` request through the Node broker. The benchmark feeds the provider response back to the actual adapter. The agent is the text ReAct JSON agent, which expects `Action:` plus `Action Input:` for the local JsonSpec tools and `Final Answer:` for its final answer. It does not send function declarations. The native executor has 15 maximum iterations, subject to the broker's lower five-turn HTTP cap and the 75-second case deadline. No live case hit those limits.
- A direct JSON object without a ReAct final label can throw an agent parsing `ValueError` after a successful HTTP response. The mocked single- and two-turn failures exercise the actual adapter and ReAct parser. The historical MSME/10 second dispatch has the distinct provider finish reason `MALFORMED_FUNCTION_CALL`. No native function tool call was executed on that turn. The internal candidate payload and error are missing, so the finish reason identifies the provider symptom only.
- The pinned native `JsonSpec.keys` skips integer zero because its loop guards traversal with `if i`. `JsonSpec.value` traverses zero correctly. An installed-runtime test demonstrates both paths on the seeded snapshot. The historical list-keys input is absent, so this defect cannot be assigned to that evaluation.
- LangChain input counts were 738, 790, 738, 738, then unknown. Candidate/output counts were 44, unknown, 40, 502, then unknown. The 790-input turn reported total 790, with no usable candidate or thought count. The HTTP 429 returned no usable usage. This was captured at the raw HTTP boundary before SDK conversion, so an absent or unusable wire field accounts for the historical unknowns. The old report does not distinguish a missing field from an invalid wire value. The SDK's later internal token defaults do not establish actual usage. The matched input sum is 3,004. All-scheduled input and output and matched output are incomplete and remain null. The new instrumentation records wire-field presence and validity per dispatch and keeps estimates out of actual usage totals.

## LlamaIndex

- The native worker uses `llama-index-core` 0.14.26, `llama-index-llms-google-genai` 0.12.0, `jsonpath-ng` 1.17.0 and Google Gen AI SDK 2.1.0. It brokers the SDK's synchronous `httpx` transport. Schema and snapshot have a single `records` property holding the same authorized array. Business field descriptions are included in the schema. The planner expects `JSONPath: <expression>`. The stock processor strips JSONPath label variants, splits comma-separated expressions, parses each expression with `jsonpath_ng.ext`, executes matches, and joins match values into strings keyed by path suffix. That stock representation can lose scalar/array shape during synthesis.
- All three live failures took one prediction dispatch with HTTP 200 / STOP, 16 reported output tokens and one `jsonpath-find` stage ending in `ValueError`. The stock native processor wraps both parser and lookup failures in `ValueError`. Synthesis and benchmark final-answer parsing were never reached. The old reports establish the failing stage but cannot distinguish invalid syntax, response wrappers, or a lookup-time exception.
- The prior pilot wrapper appended a final JSON answer instruction to the LlamaIndex query string. This placed a conflicting instruction in the JSONPath prediction prompt. The benchmark change scopes the JSON envelope to LlamaIndex's existing synthesis prompt and to LangChain's ReAct final answer. Scripted fenced JSONPath, incomplete JSONPath and a JSON answer object each fail at the native JSONPath stage. A valid wildcard lookup reaches synthesis with the flattened string `priority, standard`, and a bare string from synthesis is separately rejected by the scorer. The successful offline test drives the valid indexed expression through the Gemini adapter, stock processor and synthesis. The optimized Test 11B path-only profile remains separate.

## Fairness and comparison

All four snapshot hashes regenerated from the Test 11B corpus and matched the historical plan and both Python worker setup hashes for each domain and size. Snapshot creation excludes the designated denied field and the unauthorized synthetic row before every arm sees the input. The workers wrap the exact hashed row sequence for their APIs. Both engine entry points also enforce the benchmark field policy. The same natural-language question, with no bindings for this workload, was passed to all five arms. The live broker normalized all requests to the same Gemini Developer API model `gemini-3.5-flash-lite`, temperature 0, one candidate, and MINIMAL thinking with a 512-token output cap. Prompt formatting and wire response MIME type follow each arm's mechanism.

Business descriptions describe the same currency field and units across raw prompts, schema prompts, the LangChain prefix and the LlamaIndex schema. The independent oracle directly indexes the first authorized row and first tag before any model or DSL execution. The scorer compares strings exactly and preserves scalar/array shape. Finite numeric JSON values must match integer expectations exactly or satisfy the existing tolerance for fractional expectations. Numeric strings are not coerced. All model answers use a strict JSON envelope at the final answer boundary and engine results use their structured value directly. No evidence establishes a comparison defect in the old run, and no scoring tolerance or normalization was changed. Historical scores compare the selected native configurations only. The Test 11B optimized configurations remain separate.

## Benchmark changes

- [benchmarks/live-gemini-comparison.js](../benchmarks/live-gemini-comparison.js) produces format-2 reports with the exact question, stable fixture hash, schema mode/shape, execution and cache flags, selected comparison shape, failure phase, and allowlisted validation diagnostics. It also supports repeated `--target CASE_ID:ARM` selectors verified against the frozen baseline. A targeted arm requires its own pinned runtime and does not depend on an unrelated worker initializing.
- [benchmarks/live-gemini-budget.js](../benchmarks/live-gemini-budget.js) records dispatch sequence, structured response shape, wire usage field state, stop trigger, reservation accounting, and allowlisted provider error codes, detail types and retry delays. No provider messages, quota subjects, request headers or authorization data are stored. A report with a thought token count but missing candidate count leaves total output unknown.
- [benchmarks/pilot-diagnostics.js](../benchmarks/pilot-diagnostics.js) retains bounded candidate structure, schema-vocabulary paths and ReAct/JSONPath formatting markers. Unknown names, literals, and arbitrary string results are redacted. Exact expected strings can be shown when returned, and wrong string results still preserve the result type. A future complex expression may be below the report's safe capture detail.
- [benchmarks/competitors.py](../benchmarks/competitors.py) records stage completion, controlled exception phase, and actual local tool invocations with sanitized paths in the Node report. It adds explicit rate-limit classification while preserving both stock competitors and the existing optimized modes.
- [benchmarks/competitor-comparison.js](../benchmarks/competitor-comparison.js) retains final-answer decoder errors, using the validation diagnostic allowlist exported from [benchmarks/raw-json-comparison.js](../benchmarks/raw-json-comparison.js). [tests/test-11c1.test.js](../tests/test-11c1.test.js) covers the offline reproductions and the pending production regression.

## Offline verification

| Run | Passed | Unexpected failures | Skipped | Failing TODO |
| --- | ---: | ---: | ---: | ---: |
| Node 24.14.1 pre-change baseline | 531 | 0 | 9 | 0 |
| Node 22.23.5 focused, installed competitor SDKs | 20 | 0 | 0 | 1 |
| Node 24.14.1 full, installed competitor SDKs | 543 | 0 | 5 | 1 |

The focused and full suites ran the successful rehearsal through the real SDKs with 20/20 correct on 32 mocked dispatches, then reproduced the shared HTTP 429 stop at mocked dispatch 17. The pending production regression failed with `Missing expected rejection` as recorded in both TAP logs. The full suite skipped the opt-in Gemini smoke checks and live Gemini, OpenAI, Ollama and PostgreSQL tests. The targeted plan preview sent zero requests. Both original reports matched their initial hashes, and the production source and package declarations had no changes against the committed baseline.

[Baseline log](../release/test-11c1-baseline.tap) · [Focused Node 22 log](../release/test-11c1-focused-node22.tap) · [Full Node 24 log](../release/test-11c1-full.tap)

## Proposed minimal live verification

1. After the owner verifies provider quota is available, use `--plan` with explicit targets to inspect the case/arm selection. Reserve a new report path. Keep the existing shared 429 stop, no transport retries, five agent turns and 512 output tokens per request.
2. Run `msme/10/nested-leaf/1:llamaindex` first, capped at two requests. Inspect JSONPath format, processor completion and synthesis envelope. Then use a separate bounded run for `msme/10/nested-leaf/1:langchain`, capped at five requests. Inspect the ReAct transcript shape, tool stages, finish reason and raw usage-field presence. These two targets require at most seven live requests.
3. If production intent handling is approved, implemented and passes offline regression, target the two historical executable-but-incorrect arms `msme/10/nested-leaf/1:engine-raw-cold` and `supply/10/nested-leaf/1:registered-cold` with one request each. With the improved diagnostics, target at most one historical engine `INVALID_QUERY_PLAN` initially to establish its current failure stage. Expand only for a distinct unresolved mechanism. The raw-answer arm already produced three validated reference answers.

Use the same pinned runtimes, model and frozen snapshots for comparability. A replay cannot recover historical provider bodies.

```powershell
node benchmarks/live-gemini-comparison.js --plan --target msme/10/nested-leaf/1:llamaindex --max-requests 2
```

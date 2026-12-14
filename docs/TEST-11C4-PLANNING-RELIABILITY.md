# Test 11C.4 nested lookup planning reliability

Branch `feature/beta-release` at committed baseline `b2d5018`, with the existing scoped-intent changes in the workspace. The investigation made zero live requests. It used a synthetic Gemini transport and the existing offline fixture oracle.

## Latest owner report

| Case | HTTP and timing | Outcome |
| --- | --- | --- |
| MSME raw engine | Aborted after 3,004.21 ms. Query elapsed 3,026.70 ms. No response, HTTP status or usage. | `PLANNING_TIMEOUT` |
| Supply-chain registered engine | HTTP 200 after 1,418.69 ms. 595 input tokens, 110 output tokens, `STOP`. | `INVALID_QUERY_PLAN`, `invalid_stage`, stage 2 |

Both cases expected `priority`. Both stopped before execution. [Latest 11C.2 JSON report](../release/test-11c2-engine-20261213-124033-000.json)

## Deadlines and cancellation

| Deadline | 11C.2 configuration | 11C.4 default |
| --- | --- | --- |
| Engine planning, shared by attempts | 3,000 ms from the core `ResourceBudget` default | 30,000 ms, `--engine-planning-timeout-ms` |
| HTTP per attempt | 15,000 ms configured. The adapter used the smaller of that and remaining planning time, so at most 3,000 ms for the engine in 11C.2. | 15,000 ms, `--request-timeout-ms`, capped by remaining planning and broker run time |
| Local execution | 12,000 ms from `benchmarkLimits` | 12,000 ms, `--engine-execution-timeout-ms` |
| Overall engine ask | 20,000 ms from `benchmarkLimits` | 45,000 ms, `--engine-total-timeout-ms` |
| Python worker case | 75,000 ms | 75,000 ms |
| Shared broker run budget | 300,000 ms | 300,000 ms, `--run-timeout-ms` |

The old benchmark set `timeoutMs` on the adapter and omitted `aiBudget.maxPlanningTimeMs`. The adapter combined the caller's cancellation signal with its own timeout, so the broker's 15-second timer could not keep the request alive past the engine's planning deadline. The broker caps its own timer at the time left in the run. The run budget gates broker work and caps in-flight HTTP. Local engine execution has its own cooperative timer and overall query check. [Core budget](../src/core/budget.js) · [Provider adapter](../src/adapter.js) · [Benchmark limits](../benchmarks/large-dataset-fixtures.js) · [Broker](../benchmarks/live-gemini-budget.js)

The shared live-example fix established a 30-second planning budget, a 15-second HTTP budget and a 40-second overall deadline. Its controlled-clock tests cover a delayed response and a shared deadline across a retry and correction. The pilot uses the same planning and HTTP values, retains its 12-second execution budget, and sets 45 seconds overall to allow planning, execution and setup overhead. Profiles share a planning deadline across attempts, so early work can shorten the second HTTP window. The raw-answer arm keeps its direct adapter and broker deadlines. [Live-example settings](../examples/msme-credit/planning-diagnostics.js) · [Existing regression](../tests/live-example-planning.test.js)

With the old engine settings, the mock HTTP signal stayed active at 2,999 ms and aborted at 3,000 ms with `PLANNING_TIMEOUT`. With the benchmark fix, both targeted arms completed with a response delayed to 3,500 ms. When the provider remained pending until the new 15,000 ms HTTP boundary, it was aborted and the engine returned `PROVIDER_TIMEOUT`. The broker settled all in-flight reservations, retained the estimated input and the 512-token output reservation, and left HTTP status, usage, finish reason and estimated cost null. After a correction with known usage on the second attempt, the first attempt's usage remained unknown, 110 output tokens were charged for the second mock response, and 402 tokens of that second reservation were released. [Offline regressions](../tests/test-11c4.test.js)

## Canonical plans and the malformed candidate

These are the exact pilot questions.

> In the first record in input order, what is the first tag in detail.tags? Use the MSME lending synthetic report.

> In the first record in input order, what is the first tag in detail.tags? Use the supply chain synthetic report.

Both datasets have an array at `data` and use the same V1 plan.

```json
{"op":"get","path":"data[0].detail.tags[0]"}
```

V2 expresses the same lookup as a single stage.

```json
{"version":2,"pipeline":[{"op":"get","path":"data[0].detail.tags[0]"}]}
```

The plan indexes the first row, descends through object properties and indexes the nested array. The independent oracle `rows[0].detail.tags[0]` returned the same scalar string as both plan versions. Both natural-language queries passed with sampled raw and declared registered schemas. The sampled schema reports coverage and the declared schema is checked strictly. Both represent this path as a root array of objects containing `detail.tags`, an array with string items. The schema describes item shape. Runtime lookup verifies that the requested indices exist. Omitting the final `[0]` returns the array. Limiting that array to one item returns an array with one element. [Workload and independent oracle](../benchmarks/competitor-workloads.js) · [Path handling](../src/core/path.js) · [Static schema validation](../src/core/static-schema.js)

The historical report retains the stage-0 path as `data.?`. The offline reproduction used the synthetic stand-in `data.syntheticRows`, followed by `limit`, `get detail.tags` and another `limit`. `get detail.tags` raises `INVALID_PATH` and the stage validator annotates it with `invalid_stage` at stage 2. Engine `ask` surfaces `INVALID_QUERY_PLAN`. Grammar validation visits every stage before static schema validation. In isolation the stand-in root path fails strict schema validation as `field_unavailable`. The report cannot identify the original path or establish what schema result that original path would have produced.

Every V2 `get` requires a path rooted at `data`, interpreted against its current stage input. After `limit`, the stage input is still an array, so `data.detail.tags` also fails on that shape. A `get` may follow `limit` if it indexes a valid path on the resulting array. An array operation such as `limit` after scalar `get` fails the type check. The recognized first-element intent separately rejects a wrong index, an array-valued answer and extra row-selection stages. [Pipeline validator](../src/core/pipeline.js) · [Intent validation](../src/core/query-intent.js)

## Planner instructions and approval-only changes

The captured 1,514-byte instruction line describes a legacy `data`-rooted path, tells V2 callers to start directly on root arrays, and shows `data.items` opening an array under an object. It explains that each stage uses fields from its input. It gives no numeric index example, no nested scalar lookup example and no explicit statement that each V2 `get` roots its path at `data` for that stage's input. The wording about starting directly on root arrays applies to row operations and leaves indexed `get` implicit. The prompt and DSL are compatible. The gap is in showing the syntax and distinguishing scalar lookup from array operations.

The context sent to Gemini contained the question and authorized schema, schema status and descriptions. The engine recognized both questions locally and recorded the path tokens `['0', 'detail', 'tags', '0']` for validation. That derived intent is absent from the serialized provider context. Explicit caller requirements can be serialized for the supported aggregate and projection operations. Their public shape omits an indexed lookup operation. Gemini uses JSON MIME mode, Ollama requests JSON, and the OpenAI-compatible transport requests a JSON object. These modes provide JSON formatting. The Gemini pilot request carries no DSL response schema, and a response schema would still need to be followed by authorization, stage-shape and intent validation. [Production prompt](../src/core/client.js) · [Provider formats](../src/adapter.js)

If a generic prompt change is warranted after owner verification, the proposed edit is to insert one space and the following text immediately after the existing V2 nested-array sentence in `src/core/client.js`. The change requires approval.

> Use zero-based brackets for array indexes. For the first label of the first record in a root array, return {"op":"get","path":"data[0].meta.labels[0]"}. Each V2 get path starts at data, meaning that stage's input. A scalar lookup returns the value directly. Limit preserves an array.

| Pilot arm | Prompt bytes | Serialized broker request bytes | Broker input estimate |
| --- | ---: | ---: | ---: |
| MSME raw engine | 2,387 → 2,671 | 2,859 → 3,151 | 1,081 → 1,179 |
| Supply-chain registered engine | 2,405 → 2,689 | 2,877 → 3,169 | 1,087 → 1,185 |

The addition is 284 UTF-8 prompt bytes and 292 serialized request bytes in both cases. The benchmark's prompt heuristic of one token per four bytes adds 71 estimated tokens. The broker's request reservation heuristic adds 98. Both are estimates. The generic example executed correctly through a host-supplied template, and the same template path rejected an array-valued substitution for scalar intent. The measured prompt edit was simulated on captured requests offline. Its effect on Gemini output is unmeasured. [Prompt measurements](../release/test-11c4-prompt-overhead.json) · [Template regression](../tests/test-11c4.test.js)

**Separate optimization for review.** A deterministic compiler is feasible for the narrow local JSON subset where recognition yields a complete, available, unbound first-element intent on the authorized array snapshot and no competing requirements. Build a V1 `get` from canonical path tokens using numeric brackets and named object segments. Send the resulting candidate through the existing grammar, field policy, schema, intent, runtime scope and execution budget checks. Execution still needs to handle empty or sparse data and enforce access changes. Bound predicates, conflicting requirements, incomplete or ambiguous schema evidence and database execution need separate design and regression evidence. The current template registry accepts an exact host-supplied question-to-plan mapping and already runs plan checks with zero provider calls. Automatic compilation remains a separate proposal requiring approval.

## Bounded correction and regression results

The benchmark keeps `single-attempt` as its default and offers an engine-only `bounded-correction` profile. On the first malformed candidate, validation rejected the plan before execution or publication. The second prompt carried generic correction feedback and the sanitized reason and stage index. It excluded the candidate's private text and synthetic stand-in path. A valid second reply executed once and matched the oracle. Two invalid replies exhausted the two-attempt cap with `INVALID_QUERY_PLAN` before execution. Separate tests blocked dispatch when call or token reservations were exhausted, rejected a wrong tenant without calling the provider, prevented execution and caching of a denied field, and returned the first authorized record when a hidden record preceded it in the source. A recognized `QUERY_INTENT_MISMATCH` stops immediately under the existing policy. [Benchmark profiles](../benchmarks/live-gemini-comparison.js) · [Core correction loop](../src/core/client.js) · [Regressions](../tests/test-11c4.test.js)

| Offline run | Passed | Failed | Skipped | TODOs |
| --- | ---: | ---: | ---: | ---: |
| Baseline on Node 24.14.1 | 555 | 0 | 5 | 0 |
| Focused on Node 24.14.1 | 30 | 0 | 0 | 0 |
| Full on Node 24.14.1 | 567 | 0 | 5 | 0 |
| Full on Node 22.23.5 | 567 | 0 | 5 | 0 |

Both full runs enabled the local competitor runtimes at mocked HTTP boundaries. The five live skips were the Gemini example smoke check and the Gemini, OpenAI, Ollama and PostgreSQL integration checks. All 72 pre-existing top-level release files retained their SHA-256 hashes. [Baseline TAP](../release/test-11c4-baseline-node24.tap) · [Focused TAP](../release/test-11c4-focused-final-node24.tap) · [Node 24 TAP](../release/test-11c4-full-node24.tap) · [Node 22 TAP](../release/test-11c4-full-node22.tap)

## Owner-run verification

Use the already configured local Gemini credential. Run A first and inspect result status, candidate path, execution flag, deadline and usage fields. Both commands write new JSON and Markdown report files.

### A. Single attempt, up to two HTTP requests total

```powershell
$env:EJE_RUN_LIVE = '1'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
node benchmarks/live-gemini-comparison.js --live --model gemini-3.5-flash-lite --planning-profile single-attempt --target msme/10/nested-leaf/1:engine-raw-cold --target supply/10/nested-leaf/1:registered-cold --max-requests 2 --output "release/test-11c4-single-$stamp.json"
```

### B. Bounded correction, up to two HTTP requests per case

Run B only if A produces a correctable planning failure such as `INVALID_QUERY_PLAN` with `invalid_stage`. Timeout, provider quota and recognized intent mismatch use their existing stop paths.

```powershell
$env:EJE_RUN_LIVE = '1'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
node benchmarks/live-gemini-comparison.js --live --model gemini-3.5-flash-lite --planning-profile bounded-correction --target msme/10/nested-leaf/1:engine-raw-cold --target supply/10/nested-leaf/1:registered-cold --max-requests 4 --output "release/test-11c4-correction-$stamp.json"
```

LlamaIndex and LangChain remain separate owner runs with the existing limits of two and five HTTP requests, respectively. [Competitor commands](TEST-11C2-SCOPED-INTENT-FIX.md#competitors)

## Remaining limitations

Gemini planning accuracy, live latency and real token cost for these profiles remain unverified. The time at which Gemini would have completed the cancelled MSME request is unknown. The original redacted stage-0 path and Gemini's reason for choosing its pipeline are unavailable. Production planner, prompt, validator, authorization and resource defaults received no changes.

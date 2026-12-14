# Beta implementation and verification notes

## Test 11 planner and comparator hardening

The generic planner prompt explains zero-based nested lookup, the V2 `get` root and scalar versus array output. Scoped intent validation, authorization, resource limits, cache identity and bounded correction continue to run through their existing paths. The consolidated owner Gemini runner uses a shared request and token budget and stops dispatches after rate-limit or quota responses. The offline comparison separates native framework behavior from LangChain model caching and a snapshot-scoped LlamaIndex host memo. Node 22 and 24 each passed 569 tests, with five opt-in live skips. Test 12 is ready for offline work and the final Test 11 live comparison is pending. [Evidence and owner command](TEST-11-FINAL.md)

## Declared schemas and pruning

Supply a structural schema using the engine's type, properties, items and anyOf vocabulary. The registry checks the schema document without invoking accessors and checks each supplied snapshot against it. Object fields are optional. Extra fields are rejected. Array item and union types are checked. The registry intersects field permissions with the declaration before passing schema information to the planner. The validator walks the plan in order and resolves paths and operation types against the current stage's shape. It tracks columns produced by select and grouping, including aliases. Use validatePlanAgainstSchema to verify a plan without evaluating data. Inferred schemas remain best-effort because sampling can miss fields. Runtime validation and projection still apply.

Pruning recognizes a narrow scalar aggregate with one unambiguous, exact field name on a root array. Broader questions retain the original schema. Descriptions for other fields are excluded from the reduced context. A plan returned from a reduced context must match that operation and field. A correction uses the full authorized schema. Set pruneSchema to false to preserve full context on every attempt.

## Cancellation and observability

maxTotalTimeMs defaults to 8000 ms and starts before managed authorization. It covers waiting for planning, projection and deterministic scans through cooperative checks, and managed adapter execution. Shared planner calls keep their own bounded planning lifetime so cancelling one waiter does not cancel another. A custom callback that ignores its AbortSignal can continue running after its waiter receives a timeout.

PostgreSQL caps statement_timeout to the remaining request budget and supports an optional cancelQuery(connection) callback. The query acquires no new pool client for cancellation. A host hook can use its driver's cancellation capability or a separate, appropriately scoped control connection. Cleanup waits for the query and cancellation hook to settle before release. Keep the hook bounded. Worker termination provides isolation for browser jobs. Synchronous code checks deadlines at safe points and cannot yield to a new browser abort event while a single stack is running.

Enable telemetry per client with telemetry: true and read or reset the aggregate using getTelemetry and resetTelemetry. It stores bounded latency samples and counters, excludes data, question and identity fields, and sends no events externally. P50 and P95 use the most recent 512 recorded queries. Provider transition counters use provider and model identity. The process memory and GC measurements in the benchmark come from Node, independent of client telemetry.

## Million-row cache investigation

The original recorded exact/cold P50 was 1776.315/1717.665 ms. A pre-change rerun returned 1768.498/1659.931 ms. Both phases passed a mutable raw dataset into ask. Both built an authorized copy, sampled its schema, and executed the same scan. The cold path's mock planner has negligible external latency. The original phases were measured in blocks of three samples, so allocation and GC can shift the median.

The interleaved phase benchmark measures projection, policy projection, row callback cloning, post-projection schema inference, dataset and plan cloning, and execution separately. The recorded profile showed 1094 ms projection P50, 1870 ms policy projection, 2367 ms row filtering with per-row cloning, 0.126 ms sampled schema inference on projected data, 1417 ms dataset cloning, 0.024 ms plan cloning and 101 ms execution. Raw cold and exact measured 1570 and 1224 ms, while a registered exact hit measured 182 ms. GC accumulated 7028 ms across the whole stress run. This does not identify which pause caused the original gap, and the workloads use different data shapes and plans. Raw plan hits still require dataset authorization and execution.

Managed datasets with no row or historical filter now prepare the field-authorized snapshots at registration and reuse them after dataset authorization on each request. Public object results are cloned before returning. Dynamic row and historical restrictions still run against the owned snapshot per request. Path projection avoids allocating path arrays when no field rules are configured.

## Reproduce and examples

Run npm test, npm run benchmark, and node benchmarks/profile.js. Reduce the profiling dataset with EJE_PROFILE_ROWS on memory-constrained machines. The profile uses a full-size data clone and a row-by-row clone as separate diagnostic workloads. Its memory field is a point-in-time sample.

Run node examples/msme-credit/index.js, node examples/supply-chain/index.js and node examples/excel/index.js for offline checks. The Excel example also accepts a local workbook path with the optional xlsx parser installed. It sums an amount column and never evaluates workbook formulas. The Ask Your CSV browser demo has a constrained offline question set. PostgreSQL uses a host-owned pool and trusted history callback, with synthetic opt-in live verification in tests/live.test.js.

The Test 11B offline competitor runner uses separate Python environments with pinned LangChain and LlamaIndex packages. It exercises the framework JSON paths and the Gemini adapters with an intercepted transport. The benchmark method describes setup, opt-in commands and the owner-run Test 11C plan. [Test 11B method](BENCHMARKS.md#test-11b--offline-competitor-comparison)

- [LangChain JSON agent reference](https://reference.langchain.com/python/langchain-community/agent_toolkits/json/base/create_json_agent)
- [LlamaIndex JSON query engine example](https://developers.llamaindex.ai/python/examples/query_engine/json_query_engine/)
The last block benchmark on the completed implementation measured 1806.359 ms cold P50 and 1900.729 ms raw exact P50 at one million rows. Exact P95 was 1962.368 ms versus 2914.362 ms cold. The interleaved profile favored exact hits, and the block benchmark did not. The managed snapshot path is the verified optimization. There is no general claim that plan caching alone improves raw-query latency.

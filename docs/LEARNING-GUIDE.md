# Learning and interview guide

This inventory covers every runtime file under `src/` and all public declaration files for `0.3.0-beta.1`.

## Source inventory

| File | Responsibility |
| --- | --- |
| `src/index.js` | Node root entry that forwards server exports. The package export map selects the browser facade under the browser condition. |
| `src/adapter.js` | Provider factories, credential and origin configuration, wire formats, bounded responses, retries, fallback and usage. |
| `src/cache.js` | Source-level forwarding module for the core cache. |
| `src/path.js` | Source-level forwarding module for core path helpers. |
| `src/plan.js` | Source-level forwarding module for core plan helpers. |
| `src/schema.js` | Source-level forwarding module for core schema helpers. |
| `src/browser/index.js` | Browser client facade, authenticated planner transport and browser-specific execution entry points. |
| `src/browser/limits.js` | Resolves the effective row ceiling for browser and worker execution. |
| `src/browser/worker-client.js` | Validates plan and data before posting, handles cancellation and terminates the worker. |
| `src/browser/worker.js` | Module worker message handler that rechecks and executes the supplied plan. |
| `src/core/budget.js` | Reserves AI time, calls, input bytes, tokens and estimated cost. Reconciles reported usage. |
| `src/core/cache.js` | Cloned plan or schema entries with bounded LRU and TTL. |
| `src/core/calendar.js` | Parses supported ISO dates and resolves business-timezone boundaries. |
| `src/core/client.js` | Builds planner context, derives cache keys, shares in-flight work, validates plans and executes local queries. |
| `src/core/dataset.js` | Registry, snapshots, scope selection, authorization checks, local and database routing and request tracking. |
| `src/core/deadline.js` | Query clocks, combined abort signals and cancellation-aware waits. |
| `src/core/field-authorization.js` | Tracks plan-stage input provenance and checks source field paths against policy. |
| `src/core/history.js` | Resolves requested reporting windows and enforces historical limits. |
| `src/core/index.js` | Universal public entry points and error boundaries. |
| `src/core/loaders.js` | Bounded JSON and CSV loading and the injected Excel row reader. |
| `src/core/path.js` | Safe path grammar, own-property reads and bounded JSON admission and projection. |
| `src/core/pipeline.js` | V2 DSL grammar, predicate binding, sequential transforms, bounded ranking and grouping. |
| `src/core/plan.js` | Legacy DSL, plan validation, deterministic execution, fixed-scale BigInt arithmetic and result limits. |
| `src/core/planner-outcome.js` | Parses closed refusal and clarification outcomes and maps them to typed failures. |
| `src/core/public-plan.js` | Redacts generated literals and metadata from public plans and constrains output aliases. |
| `src/core/query-error.js` | Public error types, error classification and safe boundary wrappers. |
| `src/core/query-intent.js` | Parses explicit requirements and recognizes bounded natural-language forms for plan checks. |
| `src/core/schema.js` | Samples or exhaustively inspects authorized JSON and reports inference completeness. |
| `src/core/static-schema.js` | Normalizes declarations, checks conformance and stage shapes, and prunes visible schema and descriptions. |
| `src/core/telemetry.js` | Bounded latency samples and query, cache, provider and budget counters. |
| `src/platform/web.js` | UTF-8 accounting, bounded response reads, high-resolution timing and Web Crypto hashing. |
| `src/server/index.js` | Server facade and composition of the core client, provider factories and planner handler. |
| `src/server/planner.js` | Fetch-compatible authenticated planner endpoint with bounded input and trusted disclosure policy. |
| `src/server/postgresql.js` | Catalog-guarded SQL compiler and pooled read-only executor with typed predicates and statement timeouts. |
| `core.d.ts` | Common DSL, data, options, client, metrics and error types. |
| `index.d.ts` | Node root and server declarations, including provider and planner handler contracts. |
| `browser.d.ts` | Browser client, browser row ceilings and worker declarations. |
| `postgresql.d.ts` | PostgreSQL pool, catalog, authorization and request declarations. |

## Execution flow

1. The public facade admits raw JSON or resolves the registered dataset against trusted identity and scope. The registry applies row and history restrictions and projects authorized fields.
2. The JSON client uses an approved declaration or infers a schema from the projected input. It derives a cache identity from the planning context and scope. A validated plan may come from an exact or parameterized cache, a host template, or a shared planning request.
3. A fresh planner call sends schema and metadata within its budget. Replies go through outcome, grammar, field, binding, schema and recognized-intent checks. Cached plans are checked again for each caller.
4. The executor runs the authorized plan on the current input. The facade checks access and result limits before returning a result or publishing a cache entry.
5. A browser planner request uses the authenticated endpoint and applies browser validation again on return. Explicit worker execution validates on both sides of the worker boundary. A managed PostgreSQL query uses the host database planner callback or a direct plan, then compiles the supported stages with mandatory tenant, row and history predicates.

## Design patterns

| Pattern | Use and trade-off |
| --- | --- |
| Facade and factory | Client factory functions wire entry-specific capabilities behind a shared query API. The separate package exports keep the browser graph small. |
| Adapter and dependency injection | Provider adapters translate requests. Host callbacks and the pool interface let consumers substitute integrations while retaining their own transport and policy responsibilities. |
| Strategy | Local, explicit worker and PostgreSQL execution have different costs. Worker isolation adds copy overhead. SQL pushdown reduces transfer within a constrained dialect. |
| Pipeline and ordered policy checks | Version 2 stages compose deterministic transformations. Authorization, binding and schema checks run before execution. Functions keep the validation sequence visible. |
| Repository and cache-aside | The registry owns snapshots. The cache stores reusable plans and schemas, so each query computes its result from the current authorized input. |
| Singleflight | A map shares compatible planning promises. Each waiter retains its own access checks and deadline. Cache isolation depends on the host using equivalent authorization scopes for equivalent grants. |

## Recommended learning sequence

1. **Projection and schema.** Trace `project`, `tokens`, `read`, and `schemaOf` on nested data. Projection costs O(n) in data nodes and uses recursive walks bounded by configured depth and node count. Schema samples arrays to bound context size. Compare descriptor reads, ordinary bracket lookup and full schema scans. Exercise an inherited field and a forbidden subtree. **Interview:** Why inspect descriptors? A plain lookup can traverse a prototype or run a getter.
2. **Execution and accuracy.** Trace `executePlan` into a legacy aggregate and then a v2 pipeline. A single aggregate scans rows once. A heap selects K rows in O(n log K) time and O(K) auxiliary space. Full sorting costs O(n log n). Grouping retains groups and member references. Exercise stable ties and a negative decimal average. **Interview:** Why return decimal strings? BigInt values are exact but native JSON serialization requires an explicit representation.
3. **Authorization and data scopes.** Follow trusted registration, lookup, row filters, authorization and history. Durable identities belong to the host while projected snapshots belong to the registry. `Map` avoids inherited keys and provides explicit insertion order. Exercise a cross-tenant request and an incomplete entire-table query. **Interview:** Why filter rows before inferring schema? Even a field's presence can disclose unauthorized information.
4. **Planning and cache.** Inspect cache-aside lookup, the SHA-256 identity, cloned values, LRU order and TTL expiration. A WeakMap is useful for identity-based memoization where collection follows the referenced object. The plan cache needs explicit size and eviction controls and uses Map. Exercise different bound parameters with the same question. **Interview:** What does singleflight share? A planning promise whose settled entry is removed. Each caller applies its own plan to its own data.
5. **Providers and cancellation.** Compare wire formats and output token settings. Study closures around the provider configuration, async/await in the retry loop and the event loop's scheduling of promise continuations. Structured output limits the execution interface. Token estimation and schema-only prompting limit transfer cost. Exercise fallback on a transient mock error. **Interview:** Can Promise rejection cancel an HTTP request? The AbortSignal must reach fetch, and provider-side completion remains outside client control.
6. **Workers and database.** Compare a module worker, local computation and SQL pushdown. ES modules keep runtime boundaries explicit. Worker isolation keeps heavy execution off the UI thread and adds message-copy overhead. SQL parameters protect values, while a catalog protects identifiers. A pool mitigates connection overhead and read-only transactions constrain capability. Exercise compiling a tenant-scoped sum and explain how a tenant/date index could reduce scanned rows. **Interview:** Why specify a statement timeout alongside a row cap? A database can scan many rows before returning one aggregate.
7. **Schema completeness and planner context.** Compare sampled, auto and exhaustive inference on data with a rare field near the end. Inspect the completeness flag, then use an explicit field reference and trace the reduced and full-schema validation paths. Explain why an omitted field should trigger a bounded correction or a clear failure, and how constraint checks preserve authorization.
8. **Read the integration boundaries.** Run the deterministic MSME and supply-chain examples and compare those templates with mocked provider tests. Read Test 12's disposable PostgreSQL and owner Gemini reports, then trace the npm exports through the TypeScript consumer and browser smoke. **Interview:** Which claims follow from a deterministic mock, and which require a real provider or production workload?

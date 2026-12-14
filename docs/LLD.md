# Low-level design

| Module | Responsibility and trade-off |
| --- | --- |
| core/path and core/schema | Count compact JSON bytes, nodes, keys and configured array lengths during safe own-property projection. Schema inspection applies inference budgets to the projected data. Sampling controls prompt size and can omit rare fields. |
| core/dataset | Stores bounded snapshots. Authorizes the dataset, applies row and date restrictions, then projects fields. Each successful update replaces the snapshot and advances its internal revision. |
| core/client and core/cache | Hashes planning context, clones plans and shares pending planning work. Exact keys retain significant casing and whitespace. |
| core/planner-outcome | Accepts an executable candidate or one of two exact refusal objects. A refusal ends planning before execution and cache publication. |
| core/query-intent | Captures structured requirements and recognizes a bounded set of field, projection and aggregate requests against authorized metadata. Checks the candidate's source fields, terminal operation and named predicates. Other prose keeps the existing planning path. |
| core/pipeline and core/plan | Checks stage shape and bounded predicate depth. Legacy arithmetic is reused by pipeline aggregations. Top-K uses a bounded heap. |
| core/budget and adapter | Reserve attempt and token budgets, reconcile higher reported input and reported output, and terminate on an overrun. Provider-specific requests map output limits and propagate abort signals. |
| browser/index and platform/web | Read planner and provider response bodies incrementally and cancel oversized streams before parsing. Use Web Crypto for plan identity and UTF-8 bytes for transport limits. |
| browser/limits, browser/worker-client and browser/worker | Resolve the browser row cap, validate and project before posting, and enforce limits again in the worker. A denied array slot can become a larger JSON `null` during projection. Worker submission accounts for that padding only after the original input meets its byte cap. |
| server/planner | Bounded request body. Server-owned hooks decide which dataset metadata and planning context to use. |
| server/postgresql | Parameterizes values and quotes allowlisted identifiers. A read-only transaction sets a statement deadline and always releases the pooled connection. |
## Dataset cache identities

The registry uses a content revision for inferred schema lookups and a registration identity for plan isolation. Re-registering a dataset assigns a new registration identity even when the public version stays the same. Plan keys include registration identity, request scope, tenant and authorization scope, and the current authorized schema and completeness metadata. Each lookup validates the plan and executes it against the current request's authorized data and resource limits.

Incomplete schema inspections restrict reuse to the same content revision because uninspected records can hide schema changes. With a declared schema, updates must conform before replacing the snapshot. Registering, replacing or disposing of a dataset leaves other datasets' plans available. Unreachable plan and schema entries remain bounded by the existing LRU and TTL, and `clearCache()` clears them along with pending planning lookups.

Admission avoids serializing a second full copy of the input solely to count bytes. Registered queries reuse admitted snapshots. Raw and direct execution pay for admission each time. Documented resource errors are terminal for the current caller, so an over-limit result neither triggers a correction nor evicts a previously successful exact plan.

## Parameter binding in the planner

The JSON planner adds binding instructions only when request parameters are available. It builds a sorted name-to-type map from the projected request parameters and includes that map in the initial and correction prompts. The map participates in the plan cache identity, while the exact cache also includes the binding values in its hash. The planner validates each generated binding locally before sharing a plan. Each request validates and executes the plan against its own bindings and authorized snapshot.

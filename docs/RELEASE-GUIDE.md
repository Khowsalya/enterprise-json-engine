# Private beta release verification

The release target is 0.3.0-beta.1. Keep private enabled until owner review. The source ZIP and npm tarball go in the project release directory and are excluded from source contents. Inspect the npm dry-run output, install the tarball in an isolated consumer, compile the consumer in strict TypeScript mode and bundle the browser entry and worker. Serve the browser bundle on loopback and run the headless smoke test. Extract the source ZIP and compare the hash of every entry against the selected source tree.

## Schema guarantees

Use schemaInference set to sample, exhaustive or auto. Sampling is the default and has a fixed per-array sample size. Exhaustive mode visits every projected value within node, depth, property and token budgets and fails with SCHEMA_LIMIT_EXCEEDED when it cannot finish. Auto tries exhaustive inference and falls back to bounded sampling. inspectSchema exposes completeness, reasons and the effective inference mode. The planner also receives completeness information. requireCompleteSchema rejects any incomplete inspection. An explicit @field reference missing from the projected schema causes SCHEMA_INCOMPLETE or FIELD_UNAVAILABLE before any planner call. Computed schemas describe the authorized snapshot and never certify that upstream pagination has loaded all rows.

Advanced pruning recognizes explicit row-field references such as @team and @metrics.total. Include every relevant source field for the requested filter, grouping, sort or ranking. Derived aliases are introduced by a pipeline stage. The reduced schema contains only structural metadata and descriptions for visible paths. The engine validates the proposed plan against the reduced and full schemas and checks that the result shape is unchanged. If a narrow plan fails validation, one correction uses the full authorized schema within the same request budget. Questions without explicit relevance use the full authorized schema.

## Snapshot policy

Registration copies caller data. Snapshots with stable field permissions are projected once and remain internal. Object results are copied before return. Client field policy arrays are copied, so replacing policy is an explicit registration or new client operation. Dataset identity, tenant, scope and authorization context govern cache keys. Registration, replacement and disposal invalidate plan and schema entries. An in-flight request rechecks authorization and registration identity before returning. Dynamic row policies are reapplied to the result path before publication. maxRegistryBytes caps retained serialized snapshot bytes across registered datasets and does not model JavaScript heap overhead. Per-snapshot byte and row limits also apply.

## Runtime integrations

The core and browser builds use only Web platform APIs. A React component can start a query in an effect and abort it in the cleanup function. Vue can use onScopeDispose or onBeforeUnmount for cancellation. Angular can use DestroyRef.onDestroy or pass an AbortSignal from a service. Frameworks should create the browser client once per application context and use escaped view bindings for results. The Express host can adapt request and response to standard Fetch Request and Response in a POST route. Use trusted authentication, body limits and rate limiting. The planner endpoint accepts an authorized declared schema from the server-side authorization hook and rejects plans outside it.

## Stable errors

QueryError exposes name, code and a safe message. Use the code in control flow. Input and shape checks include INVALID_REQUEST, INVALID_OPTION, INVALID_PATH, INVALID_DATA, INVALID_DATASET, INVALID_SCHEMA, INVALID_QUERY_PLAN, UNSUPPORTED_OPERATION, FIELD_UNAVAILABLE and NUMERIC_OVERFLOW. Snapshot and authorization checks include ACCESS_DENIED, DATASET_NOT_FOUND, DATASET_CHANGED, DATASET_LIMIT_EXCEEDED, UNSUPPORTED_SCOPE, DATE_POLICY_REQUIRES_ROWS and DATE_RANGE_EXCEEDED. Budgets include INVALID_BUDGET, SCHEMA_INCOMPLETE, SCHEMA_LIMIT_EXCEEDED, QUERY_TOO_COMPLEX, RESULT_LIMIT_EXCEEDED, TOKEN_BUDGET_EXCEEDED, PROMPT_BYTE_BUDGET_EXCEEDED, AI_CALL_BUDGET_EXCEEDED and COST_BUDGET_EXCEEDED. Runtime codes include QUERY_CANCELLED, QUERY_TIMEOUT, PLANNING_TIMEOUT, EXECUTION_TIMEOUT, PROVIDER_TIMEOUT, PROVIDER_RATE_LIMITED, PROVIDER_NETWORK_ERROR, PROVIDER_UNAVAILABLE, ADAPTER_NOT_AVAILABLE and PLATFORM_UNAVAILABLE. Planner HTTP responses use their own machine-readable status codes.

## PostgreSQL behavior

The adapter is read-only and single-table. It binds tenant equality, half-open date ranges, trusted row constraints, nested boolean predicates and typed parameter values. Grouping, numeric aggregation, sorting and bounded top-K compile to SQL. Projected names and aggregation aliases are allowlisted at each stage. Driver numeric values retain their original representation. PostgreSQL NULL aggregation and collation follow the database. Stable paging by a unique key and driver-specific immediate cancellation depend on the host configuration. Untranslatable operations fail with UNSUPPORTED_OPERATION.

## Optional verification

Gemini, OpenAI, Ollama, PostgreSQL, real Excel workbooks and live competitor benchmarks require separately configured infrastructure or dependencies. Four opt-in provider and PostgreSQL checks are skipped by default. The synthetic Excel adapter, mocked PostgreSQL tests, Node 22 and 24 suites, a real Edge smoke test, strict npm consumer and benchmarks exercise the locally testable surface.
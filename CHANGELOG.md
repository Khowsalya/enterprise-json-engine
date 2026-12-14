# Changelog

## 0.3.0-beta.1

- Enforced the browser planner's response-byte ceiling while reading successful replies and error diagnostics. Oversized responses are cancelled before parsing.
- Verified both owner-run Gemini cases and reused the actual PostgreSQL 16.13 disposable database results. Other provider coverage remains offline, and competitor live acceptance remains incomplete.

- Correct historical query planning and date-range execution across JSON, browser workers and PostgreSQL. Added native historical scopes, injectable reporting clocks and safe plan validation diagnostics.

- Clarified advanced v2 planner syntax with examples and added offline MSME cases with mocked provider regressions.
- Distinguished provider rate limiting, network failure, unavailability and timeout. Counted HTTP starts and shared planning work independently of query completion.
- Abort and remove orphaned shared planning after the final waiter leaves. Documented opt-in live deadlines and required a successful cold result before checking the exact cache.
- Reuse compatible validated plans across dataset updates while isolating schema, policy and registration changes.
- Documented named v2 filter bindings in provider prompts, with type-only parameter metadata and cache isolation by parameter signature.
- Added safe rejected-plan stages and failed-request AI usage counts.

- Added v2 security-checked pipeline execution, grouped aggregation, deterministic ordering, bounded top-K and typed parameters.
- Added tenant, row and dataset authorization hooks and explicit scope controls.
- Added cache templates, parameterized reuse and concurrent planning deduplication.
- Added authenticated planner transport, browser worker execution and bounded data loaders.
- Added a read-only PostgreSQL adapter, public declarations and synthetic examples.
- Retained the legacy query plan and local client signature. Planning now applies default AI request and token budgets.
- Added bounded exhaustive inference, explicit completeness reporting, authorized advanced schema pruning, stable public error codes and retained snapshot limits.
- Fixed PostgreSQL sorting and limit pushdown and added nested bound predicates, timeout and cleanup coverage.

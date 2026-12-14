# Requirements traceability

Rows follow the order of `REQUIREMENTS.md`. Paths under `core/`, `browser/`, and `server/` refer to `src/` unless another root is shown. Test names refer to `tests/`. Execution evidence is in `test-results.txt`, `benchmark-results.txt`, and `profile-results.txt`.

| Section | Requirement | Implementation | Verification | Remaining limits |
|---|---|---|---|---|
| 1 | Role and deliverables | RELEASE-STATUS.md; RELEASE-CHECKLIST.md | all gates | Private beta acceptance recorded in RELEASE-STATUS.md. |
| 2 | Project, Node, ESM and MIT | package.json; LICENSE | npm pack; consumer.mts | Windows Node 22 and 24 verified. |
| 3 | Business objective and deterministic answers | src/core/client.js; plan.js | core.test.js; benchmark-results.txt | Natural-language accuracy varies by provider. |
| 4 | Alpha compatibility | src/core/plan.js; adapter.js | core.test.js; providers.test.js | Default budgets were introduced in development. |
| 5 | Modular architecture | src/core; src/browser; src/server; docs/HLD.md | unit and consumer tests | Architecture uses functions and thin adapters. |
| 6 | Browser, server and core exports | package.json; browser/index.js; server/planner.js | browser-smoke.js; consumer.mts | Shared Web API integration documented for React, Angular, Vue and Express. |
| 7 | Input formats | core/loaders.js; examples/excel | loaders.test.js; offline Excel example | Real workbook parsing depends on consumer-selected adapter. |
| 8 | Registration, schema, metadata and update | core/dataset.js; static-schema.js | dataset.test.js; beta-hardening.test.js | Declared object fields are optional and closed to extra keys. |
| 9 | Scope, pagination and completeness | core/dataset.js | dataset-security.test.js | Host supplies snapshots and pagination metadata. |
| 10 | History policy and timezone | core/calendar.js; core/dataset.js | dataset-security.test.js | Natural-language recognition is limited to documented forms. |
| 11 | Versioned query language | core/plan.js; pipeline.js; static-schema.js; client.js | pipeline.test.js; advanced-planning.test.js; test-11c4.test.js | Root and nested indexed lookups preserve scalar semantics. Sampling reports incomplete coverage. |
| 12 | Deterministic execution and accuracy | core/plan.js; pipeline.js | core.test.js; pipeline.test.js | Grouping retains row references within its intermediate limit. |
| 13 | Bounded reusable caches | core/cache.js; client.js; dataset.js | planning.test.js concurrent exact hits and nested parameter rebinding; benchmark-results.txt | Registry invalidation remains conservative across pages and datasets. |
| 14 | Concurrent deduplication | core/client.js | planning.test.js verifies initiator and waiter cancellation, provider failure cleanup, deadline expiry and independent snapshots | Shared planning continues only with active waiters and within its original planning budget. |
| 15 | Providers, fallback and retries | src/adapter.js; benchmarks/test-12-owner.js | [Test 12 owner run](TEST-12-FINAL.md#final-owner-results); test-12-integration.test.js; test-12-owner.test.js | Both live Gemini cases passed. Other providers were unconfigured and have deterministic offline coverage. |
| 16 | Schema pruning and planning optimization | core/static-schema.js; core/client.js | beta-hardening.test.js; planning.test.js | Explicit field hints cover advanced pipelines. Ambiguous relevance uses the full schema. |
| 17 | Resource budgets and cost | core/budget.js; deadline.js; pipeline.js; browser/index.js | planning.test.js; resource-limits.test.js; test-12-integration.test.js; test-12-owner.test.js | Token and cost reservations are estimates. Higher reported input reconciles shared budgets. Custom transports own their response limits. |
| 18 | Execution routing | core/dataset.js; browser/worker-client.js; server/postgresql.js | dataset-security.test.js; postgresql.test.js | Worker strategy is explicit. |
| 19 | Cancellation and deadlines | core/deadline.js; adapter.js; server/postgresql.js | planning.test.js; test-12-integration.test.js; [PostgreSQL interruption and cleanup](TEST-12-FINAL.md#postgresql-boundary-and-performance) | A real PostgreSQL lock exercised statement timeout and host-driven cancellation. Hosts supply the cancellation hook for their pool. |
| 20 | PostgreSQL read-only adapter | server/postgresql.js; examples/postgresql | postgresql.test.js; [Test 12 PostgreSQL operation matrix](TEST-12-FINAL.md#postgresql-operation-matrix) | PostgreSQL 16.13 matched independent SQL for supported operations. Distinct and offset are unsupported. Owner-managed PostgreSQL skipped. |
| 21 | Application and security boundaries | core/path.js; dataset.js; server/planner.js | core.test.js; dataset-security.test.js; planner-endpoint.test.js | Hosting must establish identity and configure network egress. |
| 22 | Observability | core/telemetry.js; core/client.js; dataset.js | advanced-planning.test.js; beta-hardening.test.js | Counters are per client. HTTP starts and planner calls are counted at start. Transition counters use completed attempts. |
| 23 | Stable structured errors | core/query-error.js; deadline.js | beta-hardening.test.js; planning.test.js | Public failures use stable QueryError codes. |
| 24 | Automated and live verification | tests; release verification logs | [Test 12 final owner and offline results](TEST-12-FINAL.md) | The default suite skips opt-in live and optional Python-runtime checks. The owner Gemini and disposable PostgreSQL checks ran separately. |
| 25 | Performance and comparison harnesses | benchmarks/test-12-postgresql.js; existing Test 11 comparison harnesses | [Test 12 PostgreSQL benchmark](BENCHMARKS.md#test-12-postgresql); [closed Test 11 results](TEST-11-FINAL.md#final-owner-live-results) | Native and generated SQL compared on synthetic data through one million rows. The 10M-row test and competitor live acceptance remain incomplete. Production capacity varies by deployment. |
| 26 | Representative applications | examples/msme-credit; supply-chain; ask-your-csv; excel; postgresql | offline scripts; advanced-planning.test.js; browser smoke; [disposable PostgreSQL](TEST-12-FINAL.md#postgresql-operation-matrix) | CSV exposes a constrained natural-language vocabulary. The owner PostgreSQL target was skipped. |
| 27 | Source organization | src; tests; benchmarks; examples; docs | npm pack file list | Existing layout retained. |
| 28 | Public API and declarations | core.d.ts; browser.d.ts; index.d.ts; postgresql.d.ts | tests/consumer.mts | Browser and backend capabilities are entry-specific. |
| 29 | Documentation and diagrams | README.md; docs/API.md; HLD.md; LLD.md; SECURITY.md; PUBLISHING.md | manual repository review | Framework integration patterns documented; dedicated framework integration suites are optional. |
| 30 | Learning and interviews | docs/LEARNING-GUIDE.md | runtime and declaration inventory, execution flow and pattern walkthrough | Examples are representative. |
| 31 | Environment isolation | .env.example; .gitignore; package.json | npm pack --dry-run | Owner configures opt-in tests. |
| 32 | Version and npm packaging | package.json; docs/PUBLISHING.md | private beta consumer install; npm pack | Private beta pending owner review. |
| 33 | Required files and archives | RELEASE-STATUS.md; CHANGELOG.md; test-results.txt; benchmark-results.txt | private beta verification | Verified private beta ZIP and tarball in release/. |
| 34 | Acceptance | RELEASE-STATUS.md; RELEASE-CHECKLIST.md | local suite; profile; consumer checks | Remaining gaps are listed here and in status. |
| 35 | Execution rules | AGENTS.md; REQUIREMENTS.md | feature/beta-release; git diff --check | No npm publication or remote push. |

\# Enterprise JSON Engine — Complete Release Implementation



\## 1. Your role



Act as a senior Node.js architect, full-stack AI engineer, database engineer, application security engineer, performance engineer and npm package maintainer.



You are responsible for completing an existing npm library, not merely providing suggestions, architecture diagrams, pseudocode or partial implementations.



\## 2. Project information



\- Package name: `enterprise-json-engine`

\- Existing development version: `0.3.0-alpha.2`

\- Target release: `0.3.0-beta.1`

\- Language: Modern JavaScript (ES modules)

\- TypeScript declaration support required

\- Node.js: 22 and above

\- Development environment: Windows

\- Browser and backend compatible

\- License: MIT

\- Core runtime dependencies: Prefer zero

\- Final source archive: `enterprise-json-engine-v0.3.0-beta.1.zip`



Inspect the entire existing codebase, README, tests, package.json and RELEASE-STATUS.md before making changes.



Preserve working functionality and backward compatibility wherever reasonable. Document any breaking changes.



Do not stop after completing an individual development phase. Continue implementing, testing and correcting the package until all feasible release requirements are satisfied.



\## 3. Business objective



Build a lightweight, secure, provider-independent natural language query engine for structured enterprise data.



Users should be able to ask natural language questions about JSON, API responses, frontend tables, CSV files, Excel files and authorized database records.



Example questions:



\- What is the total credit amount for the last six months?

\- Which five suppliers have the highest purchase order value?

\- What is the average monthly business turnover?

\- How many shipments were delayed last month?

\- Which transactions exceed ₹50,000?

\- Show the top ten customers by outstanding loan amount.



The library must avoid sending complete raw datasets to an LLM whenever possible.



The LLM should generate a structured query execution plan. The library should validate and execute that plan deterministically using JavaScript or an authorized database adapter.



The primary objectives are:



\- Reduce AI API calls.

\- Reduce input and output token consumption.

\- Reduce AI cost.

\- Reduce end-to-end latency.

\- Improve numerical accuracy.

\- Minimize sensitive data exposure.

\- Support frontend and backend use cases.

\- Support large datasets without downloading millions of records.

\- Provide reusable execution plans.

\- Remain independent of any single AI provider.



Do not claim measured superiority over competing libraries without actual benchmark evidence.



\## 4. Existing functionality to preserve



Inspect and preserve or improve:



\- JSON schema extraction.

\- Configurable schema depth and array sampling.

\- Safe path resolution.

\- Own-property access.

\- Prototype pollution prevention.

\- Allowed and denied field paths.

\- Strict query plan validation.

\- Local deterministic query execution.

\- Financial decimal precision using BigInt.

\- SHA-256 cache keys.

\- LRU and TTL plan caching.

\- Multiple AI provider adapters.

\- Custom LLM adapters.

\- Retry and fallback mechanisms.

\- Provider usage metrics.

\- Estimated AI cost.

\- Browser-compatible platform utilities.

\- Dataset registration, updates and disposal.

\- Basic historical data restrictions.

\- Basic AI resource budgets.



Audit existing code for defects rather than assuming that existing tests prove correctness.



\## 5. Target architecture



Implement a modular architecture with the following logical components:



\- JsonQueryClient

\- BrowserQueryClient

\- DatasetRegistry

\- SchemaManager

\- SchemaPruner

\- PolicyEngine

\- ResourceBudgetManager

\- TokenBudgetManager

\- CacheManager

\- DatasetCache

\- SchemaCache

\- PlanCache

\- ParameterizedPlanCache

\- TemplateRegistry

\- RequestDeduplicator

\- QueryPlanner

\- ProviderRegistry

\- ProviderAdapter

\- PlanValidator

\- ParameterBinder

\- ExecutionRouter

\- JsonExecutor

\- WorkerExecutor

\- PostgresExecutor

\- SqlCompiler

\- DecimalEngine

\- CancellationManager

\- MetricsCollector

\- ResultFormatter

\- QueryError



Use appropriate design patterns:



\- Adapter for AI providers and data sources.

\- Strategy for execution strategies.

\- Factory for client and provider creation.

\- Facade for the public API.

\- Chain of Responsibility for sequential security and policy validation.

\- Repository for dataset and cache abstractions where appropriate.

\- Pipeline for query execution.

\- Cache-aside for caching.

\- Singleflight for concurrent request deduplication.

\- Dependency Injection for interchangeable implementations.



Do not introduce unnecessary classes or abstractions merely to demonstrate design patterns. Prefer maintainable code.



Document why each pattern is used and its alternatives.



\## 6. Universal frontend and backend support



Provide separate package exports:



\- `enterprise-json-engine`

\- `enterprise-json-engine/core`

\- `enterprise-json-engine/browser`

\- `enterprise-json-engine/server`

\- `enterprise-json-engine/postgresql`



The universal core must not import Node.js-only modules.



Use platform-compatible utilities:



\- Web Crypto for hashing.

\- TextEncoder for UTF-8 byte measurement.

\- performance.now() for elapsed time.

\- AbortController and AbortSignal for cancellation.



Support:



\- React

\- Angular

\- Vue

\- Vanilla JavaScript

\- Node.js

\- Express

\- Other compatible backend frameworks



Browser bundles must not contain server credentials, PostgreSQL drivers or server-only modules.



Provide a browser-safe client that communicates with an authenticated backend planner endpoint.



The browser should send only authorized schema information, business metadata, question and required planning context.



The backend must validate requests and enforce trusted policies.



The browser must validate returned plans again before local execution.



Never expose AI API keys in frontend code.



\## 7. Supported data sources



Implement:



\- JSON objects.

\- JSON arrays.

\- REST API responses.

\- GraphQL responses.

\- Frontend table data.

\- Paginated API responses.

\- Uploaded JSON files.

\- CSV files.

\- Optional Excel file integration.

\- Monthly and yearly data exports.

\- Read-only PostgreSQL single-table queries.



Keep CSV, Excel and PostgreSQL dependencies optional or isolated from the core.



For Excel integration, use a documented optional adapter.



MongoDB, multi-table joins and additional SQL dialects are outside this release scope.



\## 8. Dataset lifecycle management



Support dataset registration with:



\- Dataset ID.

\- Dataset version.

\- Data source type.

\- Data or database configuration.

\- Explicit schema or inferred schema.

\- Business field descriptions.

\- Tenant and authorization context.

\- Allowed and denied fields.

\- Historical data policy.

\- Pagination metadata.

\- Resource limits.



Provide APIs equivalent to:



\- registerDataset()

\- getDataset()

\- updateDataset()

\- disposeDataset()

\- clearDatasets()

\- ask()

\- execute()



Dataset updates must invalidate relevant stale data and schema caches.



Plan caches may be reused only when schema, authorization, query semantics and policy remain compatible.



Provide bounded memory usage and cleanup mechanisms.



\## 9. Query scopes and pagination



Support explicit query scopes:



\- currentPage

\- loadedData

\- filteredData

\- dateRange

\- entireTable



Example:



A frontend displays 25 records from a database table containing one million records.



If the user selects currentPage, execute only against the current 25 records.



If the user selects loadedData, execute against all currently loaded records.



If the user selects filteredData, respect the defined filter scope.



If the user selects entireTable or dateRange and the data is not fully loaded, use an authorized backend/database execution strategy.



Never silently answer an entire-table question using only the current page.



Return scope and completeness information with every result.



Dataset cache keys must include relevant:



\- Tenant ID.

\- User or authorization scope.

\- Dataset ID.

\- Dataset version.

\- Limit.

\- Offset or cursor.

\- Filters.

\- Sort order.

\- Selected columns.

\- Date range.

\- Policy version.



Changing pages should not unnecessarily invalidate reusable schema or plan caches.



Changing tables should select the appropriate dataset and schema.



\## 10. Historical data restrictions



Large enterprise tables may contain millions of records.



Implement configurable historical data governance.



Suggested defaults:



\- Default history window: 6 months.

\- Maximum history window: 24 months.

\- Full history: disabled by default.

\- Default business timezone: Asia/Kolkata, configurable.

\- Configurable date field per dataset.

\- Custom date ranges within authorized limits.



Support natural language dates such as:



\- Last month.

\- Last six months.

\- Last year.

\- This financial year, with configured fiscal-year rules.

\- Between two specified dates.



Resolve relative dates at execution time using an explicit timezone and documented boundary semantics.



Use mandatory server-side date constraints for database queries.



Users must not bypass historical restrictions through query parameters, generated plans or frontend configuration.



Reject unauthorized date ranges before making an AI call whenever possible.



Do not silently truncate a requested date range and present it as complete.



For datasets without a valid date field, fail clearly when a date-restricted query cannot be enforced.



\## 11. Advanced query language



Implement a versioned, strictly validated query plan DSL.



Support:



\- get

\- select

\- filter

\- count

\- sum

\- avg

\- min

\- max

\- sort

\- groupBy

\- distinct

\- topK

\- bottomK

\- limit

\- offset



Support filter operators:



\- eq

\- neq

\- gt

\- gte

\- lt

\- lte

\- between

\- dateRange

\- contains

\- startsWith

\- endsWith

\- isNull

\- isNotNull

\- AND

\- OR

\- NOT



Preserve existing supported operators where compatible.



Support multi-stage pipelines.



Example plan:



{

&#x20; "version": 2,

&#x20; "dataset": "purchase\_orders",

&#x20; "pipeline": \[

&#x20;   {

&#x20;     "op": "filter",

&#x20;     "field": "order\_date",

&#x20;     "operator": "dateRange",

&#x20;     "parameter": "dateRange"

&#x20;   },

&#x20;   {

&#x20;     "op": "groupBy",

&#x20;     "field": "supplier",

&#x20;     "aggregations": \[

&#x20;       {

&#x20;         "op": "sum",

&#x20;         "field": "amount",

&#x20;         "as": "total"

&#x20;       }

&#x20;     ]

&#x20;   },

&#x20;   {

&#x20;     "op": "sort",

&#x20;     "field": "total",

&#x20;     "direction": "desc"

&#x20;   },

&#x20;   {

&#x20;     "op": "limit",

&#x20;     "value": 5

&#x20;   }

&#x20; ]

}



This is an illustrative DSL. Finalize a consistent specification and document it.



Validate every operation, field, type, parameter, alias and pipeline stage.



Reject unknown properties and unsupported operations.



Define null handling, empty dataset behavior, numeric coercion, ordering, aggregation semantics and error behavior.



Never execute arbitrary LLM-generated JavaScript or SQL.



\## 12. Deterministic execution



The LLM generates the query plan only.



Actual calculations must be performed by the local executor or authorized database.



Implement:



\- Single-pass aggregation where appropriate.

\- Bounded top-K algorithms.

\- Efficient filtering.

\- Memory-conscious grouping.

\- Result-size restrictions.

\- Intermediate-result restrictions.

\- Configurable execution budgets.

\- Cancellation.

\- Deterministic ordering where required.



Preserve financial decimal accuracy.



Use fixed-scale decimal arithmetic or another justified exact arithmetic approach for monetary values.



Do not silently introduce floating-point rounding errors.



Document precision, rounding and serialization behavior.



Return structured scalar, table and chart-ready results.



\## 13. Advanced caching



Implement three primary cache categories.



\### Dataset cache



Stores authorized data snapshots or pages.



Suggested default TTL: 60 seconds.



Optional and disabled for sensitive datasets unless explicitly enabled.



\### Schema cache



Stores inferred or registered schema information.



Suggested default TTL: 60 minutes.



Reuse across compatible pages and dataset snapshots.



Invalidate when schema or authorization changes.



\### Plan cache



Stores validated execution plans, not raw customer data or final answers.



Suggested default TTL: 60 minutes.



Suggested maximum entries: 500.



Implement:



\- Exact query plan caching.

\- Parameterized query plan caching.

\- LRU eviction.

\- TTL expiration.

\- SHA-256 cache identities.

\- Bounded memory.

\- Tenant isolation.

\- Authorization isolation.

\- Dataset and schema identity.

\- Policy-aware invalidation.

\- Cache clearing.

\- Safe cloning or immutability.



Cache only validated plans.



Revalidate cached plans before execution.



Example parameterized caching:



Question 1: What is the total credit amount for the last six months?



Question 2: What is the total credit amount for the last twelve months?



Reuse the same validated query structure when only a safely bound date parameter changes.



Do not reuse plans merely because two questions appear similar.



Parameterization must be deterministic, typed and semantically safe.



Semantic/vector caching is outside this release scope.



Aggregate result caching must remain disabled by default.



Redis integration is a future enhancement.



\## 14. Concurrent request deduplication



Implement a singleflight mechanism.



When multiple concurrent requests require the same authorized planning operation, share one in-flight planning promise.



Use an appropriate Map-based implementation.



Requirements:



\- Isolate tenants and authorization contexts.

\- Remove settled promises.

\- Remove failed promises.

\- Handle cancellation safely.

\- Do not allow one caller to improperly cancel all other callers.

\- Revalidate plans before execution.

\- Do not accidentally share final data results across users.



Demonstrate through tests that multiple equivalent concurrent requests can result in one planner call.



\## 15. AI provider integration



Support:



\- Google Gemini.

\- OpenAI.

\- Groq.

\- DeepSeek.

\- OpenAI-compatible endpoints.

\- Ollama for local LLMs and SLMs.

\- Custom provider adapters.



Allow explicit configuration of provider and model.



Do not hardcode model availability assumptions.



Support:



\- Primary provider.

\- Configurable fallback providers.

\- Transient-error retry.

\- Exponential backoff with jitter.

\- Request timeouts.

\- AbortSignal.

\- Structured response handling.

\- Provider usage reporting.

\- Configurable pricing.

\- Estimated cost calculation.



Keep provider configuration trusted and server-side.



Do not retry authentication failures unnecessarily.



Do not forward credentials to untrusted endpoints.



Validate endpoint configuration and address SSRF risks.



Automatic complexity-based SLM-to-LLM routing is a future enhancement. For this release, support explicit SLM selection and configured fallback.



Native Anthropic integration is optional and not a release requirement.



\## 16. AI call optimization



Implement the following decision flow:



1\. Authenticate and establish authorization context.

2\. Validate dataset, scope and resource policy.

3\. Resolve authorized schema.

4\. Check exact plan cache.

5\. Check predefined deterministic templates.

6\. Check safe parameterized plan cache.

7\. Join equivalent in-flight planning requests.

8\. Prune irrelevant schema safely.

9\. Call the configured AI provider only when necessary.

10\. Validate the generated plan.

11\. Bind typed parameters.

12\. Select execution strategy.

13\. Execute deterministically.

14\. Cache validated reusable plans.

15\. Return results and metrics.



Predefined templates should support common operations without requiring an AI call.



Schema pruning must preserve necessary fields and authorization restrictions.



If a schema cannot fit within the configured budget, return a clear error or use an explicitly bounded recovery strategy.



Never blindly truncate required schema information.



Do not silently produce inaccurate results to reduce AI cost.



\## 17. Resource Budget Manager



Implement configurable limits.



Suggested defaults:



\- maxAICalls: 2

\- maxInputTokensPerCall: 4000

\- maxOutputTokensPerCall: 1000

\- maxTotalInputTokens: 8000

\- maxTotalOutputTokens: 2000

\- maxPlanningTimeMs: 3000

\- maxExecutionTimeMs: 5000

\- maxTotalTimeMs: 8000

\- maxBrowserRows: 10000

\- maxDatasetBytes: 10485760

\- maxResultRows: 1000

\- maxPipelineStages: 10

\- maxCacheEntries: 500

\- maxCostUSD: optional configurable limit



These are initial configurable defaults, not guaranteed capacity or latency targets.



Trusted server-side limits must override or constrain client-provided options.



Count every actual AI request, including:



\- Initial request.

\- Retry.

\- Correction.

\- Fallback.



All attempts must share the same global request budget and deadline.



Map output token limits to provider-compatible request parameters.



Use reliable token counting where available. Clearly label approximate token estimation.



Do not describe UTF-8 byte length as exact token count.



Account for unknown provider usage and pricing.



Do not report unknown AI cost as zero.



Prevent additional requests when the configured budget is exhausted.



Document limitations of estimated cost enforcement.



\## 18. Execution routing



Implement execution strategies:



\### Browser executor



For small, authorized, fully loaded datasets.



\### Web Worker executor



For heavier browser computation without blocking the UI thread.



\### Node.js executor



For authorized server-side JSON datasets.



\### PostgreSQL executor



For large authorized database datasets.



Route based on:



\- Dataset source.

\- Query scope.

\- Dataset size.

\- Available execution capabilities.

\- Resource limits.

\- Supported operations.

\- Authorization policy.



Do not download an entire database table merely to execute an aggregation.



Push supported filters, grouping and aggregation into PostgreSQL.



Reject unsupported operations rather than silently changing query semantics.



\## 19. Cancellation and deadlines



Implement actual cancellation mechanisms.



Use:



\- AbortController for provider HTTP requests.

\- AbortSignal propagation.

\- Cooperative cancellation where applicable.

\- Worker termination for isolated computation.

\- PostgreSQL statement\_timeout.

\- Driver-supported cancellation where available.

\- Shared request deadlines.



Do not treat Promise.race alone as cancellation.



A timeout response must not be presented as proof that the underlying computation stopped.



Document that aborting an AI HTTP request does not guarantee that the provider stops processing or billing.



Prevent unbounded CPU and memory consumption.



\## 20. PostgreSQL adapter



Implement an optional, read-only, single-table PostgreSQL adapter.



Requirements:



\- Trusted database configuration.

\- Explicit table allowlist.

\- Explicit column allowlist.

\- Tenant restrictions.

\- Mandatory date restrictions where configured.

\- Parameterized SQL values.

\- Safe identifier handling.

\- Read-only transactions.

\- Statement timeout.

\- Connection pooling compatibility.

\- Result limits.

\- Safe error handling.

\- Resource cleanup.



Compile validated query plans into SQL.



Never execute SQL generated directly by an LLM.



SQL identifiers cannot be protected by ordinary value placeholders. Validate identifiers against trusted allowlists and quote them correctly.



Prevent:



\- SQL injection.

\- Unauthorized table access.

\- Unauthorized column access.

\- Unauthorized tenant access.

\- INSERT, UPDATE, DELETE and DDL.

\- Multiple-statement injection.

\- Unbounded historical queries.



Provide integration examples using a restricted read-only database role.



Explain indexing, partitioning and aggregation pushdown recommendations.



Do not claim that query limits alone prevent expensive database scans.



Provide optional live integration tests using DATABASE\_URL.



\## 21. Security requirements



Treat all user questions, uploaded data, generated plans and frontend requests as untrusted.



Implement defense in depth.



\### Application boundary



Provide integration hooks for:



\- Authentication.

\- Authorization.

\- Rate limiting.

\- HTTPS.

\- Request-size limits.



The host application remains responsible for authenticating users.



\### Data authorization



Enforce:



\- Tenant isolation.

\- Row-level restrictions.

\- Column-level restrictions.

\- Allowed and denied paths.

\- Historical restrictions.

\- Dataset-specific permissions.



Do not treat field filtering as a substitute for row authorization.



\### JavaScript security



Protect against:



\- Prototype pollution.

\- Inherited-property access.

\- Unsafe getters.

\- Malformed paths.

\- Excessive nesting.

\- Circular or invalid data.

\- Unbounded arrays.

\- Oversized schemas.

\- Resource exhaustion.



Block dangerous properties including:



\- \_\_proto\_\_

\- constructor

\- prototype



\### AI security



Protect against:



\- Prompt injection.

\- Malformed structured responses.

\- Unauthorized field requests.

\- Arbitrary code generation.

\- Arbitrary SQL generation.

\- Untrusted provider endpoints.

\- API key exposure.



Treat the LLM as an untrusted planner, not an authorization authority.



\### Cache security



Protect against:



\- Cross-tenant cache leakage.

\- Authorization changes.

\- Cache poisoning.

\- Stale schema reuse.

\- Unsafe mutable cache objects.



\### Frontend security



Prevent credential leakage.



Return structured data rather than unsafe executable HTML.



Document safe rendering and XSS precautions.



Protect CSV export against spreadsheet formula injection when export functionality is provided.



\### Logging security



Do not log:



\- API keys.

\- Database passwords.

\- Connection strings containing credentials.

\- PAN or Aadhaar values.

\- Bank account details.

\- Raw sensitive transaction data.



Field names, business metadata and user questions can also contain sensitive information. Document this risk and support appropriate redaction.



Use safe error messages and configurable observability.



\## 22. Observability and metrics



Return query results with metadata such as:



\- datasetId

\- datasetVersion

\- scope

\- completeness

\- executionLocation

\- cacheHit

\- cacheType

\- aiCalls

\- providerAttempts

\- inputTokens

\- outputTokens

\- tokenMeasurementType

\- estimatedAICostUSD

\- planningTimeMs

\- executionTimeMs

\- totalTimeMs



Track:



\- Cache hit rate.

\- Retry count.

\- Fallback count.

\- Deduplicated requests.

\- Budget violations.

\- Cancellation.

\- Query failures.

\- P50 and P95 latency.

\- Memory usage where measurable.



Keep telemetry optional.



Do not transmit telemetry externally without explicit host application configuration.



\## 23. Error handling



Implement a structured QueryError type with stable error codes.



Include errors such as:



\- DATASET\_NOT\_FOUND

\- INVALID\_SCHEMA

\- ACCESS\_DENIED

\- DATE\_RANGE\_EXCEEDED

\- DATASET\_LIMIT\_EXCEEDED

\- INVALID\_QUERY\_PLAN

\- UNSUPPORTED\_OPERATION

\- TOKEN\_BUDGET\_EXCEEDED

\- AI\_CALL\_BUDGET\_EXCEEDED

\- COST\_BUDGET\_EXCEEDED

\- PLANNING\_TIMEOUT

\- EXECUTION\_TIMEOUT

\- QUERY\_CANCELLED

\- PROVIDER\_UNAVAILABLE

\- QUERY\_TOO\_COMPLEX

\- RESULT\_LIMIT\_EXCEEDED

\- ADAPTER\_NOT\_AVAILABLE



Do not expose sensitive internal details through public error messages.



\## 24. Testing requirements



Preserve existing tests and add comprehensive new tests.



\### Unit tests



Test every major component.



\### Integration tests



Test:



\- Dataset lifecycle.

\- Browser and server entry points.

\- Secure planner endpoint.

\- Provider adapters using mocked responses.

\- PostgreSQL compilation and mocked execution.

\- Web Worker execution.

\- CSV integration.

\- Optional Excel integration.

\- Cache invalidation.

\- Parameter binding.

\- Query scopes.

\- Cancellation.



\### Security tests



Test:



\- Prototype pollution.

\- SQL injection.

\- Unauthorized fields.

\- Unauthorized rows.

\- Cross-tenant cache access.

\- Cache poisoning.

\- Historical date bypass.

\- Invalid generated plans.

\- Prompt injection attempts.

\- Oversized datasets.

\- Excessive pipeline complexity.

\- Resource budget bypass.

\- Untrusted provider endpoints.

\- Sensitive logging.



\### Accuracy tests



Compare deterministic execution against known expected results.



Test monetary precision, null values, empty datasets, dates, sorting, grouping and nested filters.



\### Browser tests



Verify actual browser bundling and execution, not merely Node.js imports of browser modules.



\### TypeScript tests



Compile representative consumer examples using the published declarations.



\### Live integration tests



Provide opt-in tests for Gemini, OpenAI, Ollama and PostgreSQL where feasible.



Skip live tests explicitly when credentials or infrastructure are unavailable.



Never fabricate test results.



\## 25. Benchmarking requirements



Measure:



\- Raw JSON prompt size versus schema-only prompt size.

\- Cold query latency.

\- Exact-cache-hit latency.

\- Parameterized-cache-hit latency.

\- Template execution latency.

\- Concurrent deduplication effectiveness.

\- Schema extraction time.

\- Query execution time.

\- Peak memory where measurable.

\- AI call count.

\- Input and output tokens when available.

\- Estimated AI cost.

\- Numerical accuracy.



Use representative datasets containing:



\- 100 records.

\- 1,000 records.

\- 10,000 records.

\- 100,000 records.

\- 1 million records.

\- 10 million database records where feasible.



These are benchmark workloads, not guaranteed supported capacity.



Compare against:



\- Direct JavaScript execution.

\- Direct PostgreSQL execution.

\- Raw JSON sent to an LLM.

\- LangChain JSON Agent.

\- LlamaIndex JSON Query Engine.



Implement optional reproducible competitor benchmark harnesses.



If competitor dependencies, live credentials or infrastructure are unavailable, document the missing measurements rather than inventing results.



Distinguish mocked benchmarks, local execution benchmarks and live end-to-end benchmarks.



Report P50 and P95 rather than relying only on averages.



Do not claim cache hits always reduce total latency, because local execution may dominate.



\## 26. Real-world examples



Provide three complete demonstration projects.



\### MSME Credit Analytics



Use synthetic banking data.



Example queries:



\- Total monthly credits.

\- Average monthly turnover.

\- Largest debit transactions.

\- Monthly cash-flow trends.

\- Transaction categories.

\- Six-month financial summary.



The package is a query engine, not a validated credit-risk prediction model or autonomous lending decision system.



\### Supply Chain Intelligence



Example queries:



\- Top suppliers by purchase value.

\- Delayed shipment count.

\- Average delivery duration.

\- Inventory totals.

\- Monthly procurement summary.

\- Supplier performance grouping.



\### Ask Your CSV



Provide a frontend example where users can:



\- Upload a CSV.

\- View paginated data.

\- Ask natural language questions.

\- Select current-page or loaded-data scope.

\- Receive scalar and tabular results.

\- Display execution metrics.



Also provide a PostgreSQL example demonstrating large-table queries without downloading the entire table.



\## 27. Suggested project structure



Organize the project approximately as follows:



src/

&#x20; core/

&#x20;   schema/

&#x20;   path/

&#x20;   validation/

&#x20;   operators/

&#x20;   executor/

&#x20;   decimal/

&#x20; dataset/

&#x20; cache/

&#x20; policy/

&#x20; budget/

&#x20; planner/

&#x20; templates/

&#x20; providers/

&#x20; routing/

&#x20; cancellation/

&#x20; browser/

&#x20; server/

&#x20; workers/

&#x20; platform/

&#x20; loaders/

&#x20; adapters/

&#x20;   postgresql/

&#x20; observability/

&#x20; errors/



tests/

&#x20; unit/

&#x20; integration/

&#x20; security/

&#x20; browser/

&#x20; accuracy/

&#x20; performance/



benchmarks/

&#x20; cache/

&#x20; latency/

&#x20; memory/

&#x20; providers/

&#x20; comparison/



examples/

&#x20; msme-credit/

&#x20; supply-chain/

&#x20; ask-your-csv/

&#x20; postgresql/



docs/

&#x20; REQUIREMENTS.md

&#x20; HLD.md

&#x20; LLD.md

&#x20; API.md

&#x20; SECURITY.md

&#x20; BENCHMARKS.md

&#x20; LEARNING-GUIDE.md

&#x20; RELEASE-CHECKLIST.md



The exact folder structure may change if a simpler maintainable design is justified.



\## 28. Public API



Provide a documented API equivalent to:



\- createJsonQueryClient()

\- createBrowserQueryClient()

\- createPostgresAdapter()

\- createProviderAdapter()

\- registerDataset()

\- updateDataset()

\- disposeDataset()

\- ask()

\- execute()

\- clearCache()

\- cancel()



Example server usage:



const client = createJsonQueryClient({

&#x20; provider: "gemini",

&#x20; model: process.env.GEMINI\_MODEL,

&#x20; apiKey: process.env.GEMINI\_API\_KEY,

&#x20; cache: {

&#x20;   maxEntries: 500,

&#x20;   planTTL: 3600000,

&#x20;   schemaTTL: 3600000,

&#x20;   datasetTTL: 60000

&#x20; },

&#x20; aiBudget: {

&#x20;   maxAICalls: 2,

&#x20;   maxInputTokensPerCall: 4000,

&#x20;   maxOutputTokensPerCall: 1000

&#x20; }

});



Register datasets with explicit authorization and historical policies.



Provide examples of natural language queries and direct execution of validated plans without AI.



Finalize a consistent API and update all examples, documentation and TypeScript declarations accordingly.



\## 29. Documentation requirements



Create complete documentation covering:



\- Business problem.

\- Installation.

\- Quick start.

\- API reference.

\- Supported data sources.

\- Query language.

\- Frontend integration.

\- Backend integration.

\- PostgreSQL integration.

\- Security model.

\- Threat model.

\- Cache architecture.

\- AI provider configuration.

\- Historical data restrictions.

\- Resource budgets.

\- Performance characteristics.

\- Known limitations.

\- Troubleshooting.

\- Migration from previous versions.

\- Publishing instructions.



Include architecture diagrams using Mermaid.



Explain high-level design and low-level design.



Document important architectural decisions and trade-offs.



\## 30. Learning and interview preparation



Create docs/LEARNING-GUIDE.md using the actual completed implementation.



For every major component, explain:



1\. What business problem it solves.

2\. Why the component exists.

3\. Why the chosen approach is appropriate.

4\. What would happen if it were removed.

5\. What each important function does.

6\. JavaScript concepts involved.

7\. Time and space complexity.

8\. Alternative approaches.

9\. Advantages and disadvantages.

10\. Security implications.

11\. Performance implications.

12\. Design patterns involved.

13\. Practical exercises.

14\. Interview questions and answers.



Cover concepts including:



\- Map versus Object.

\- Set.

\- WeakMap where relevant.

\- Closures.

\- Recursion.

\- Promises.

\- Async/await.

\- Event loop.

\- Concurrency.

\- ES modules.

\- BigInt.

\- Web Crypto.

\- SHA-256.

\- LRU.

\- TTL.

\- Cache-aside.

\- Parameterized caching.

\- Singleflight.

\- Adapter.

\- Strategy.

\- Factory.

\- Facade.

\- Chain of Responsibility.

\- Dependency Injection.

\- Web Workers.

\- AbortController.

\- SQL parameterization.

\- Database indexes.

\- Connection pooling.

\- Schema inference.

\- Deterministic execution.

\- LLM structured output.

\- Context engineering.

\- Token budgeting.



The learning guide should follow a logical sequence so that I can study one concept at a time after the package is complete.



Do not interrupt implementation to start teaching me.



\## 31. Credentials and environment configuration



Create .env.example containing placeholders for:



GEMINI\_API\_KEY=

GEMINI\_MODEL=

OPENAI\_API\_KEY=

OPENAI\_MODEL=

GROQ\_API\_KEY=

GROQ\_MODEL=

DEEPSEEK\_API\_KEY=

DEEPSEEK\_MODEL=

OLLAMA\_MODEL=

DATABASE\_URL=



Ensure .env files are excluded from Git, npm packages and ZIP archives.



Do not request real credentials during implementation.



I will configure credentials locally for live integration testing.



Use synthetic data for examples and automated tests.



\## 32. npm release preparation



Set the target version to 0.3.0-beta.1 only when the release implementation is ready.



Prepare:



\- package.json

\- Correct package exports.

\- TypeScript declarations.

\- README.md

\- LICENSE

\- CHANGELOG.md

\- .gitignore

\- Appropriate npm file allowlist.

\- Test scripts.

\- Benchmark scripts.

\- Build scripts where needed.

\- Prepublish verification.

\- Release checklist.



Verify package contents using npm pack --dry-run.



Generate the npm tarball using npm pack.



Install the generated tarball in a separate temporary consumer project and verify imports and representative functionality.



Do not publish to npm automatically.



Do not assume the npm package name is available. Document how to check availability.



\## 33. Required final deliverables



Generate:



1\. `enterprise-json-engine-v0.3.0-beta.1.zip`

2\. `enterprise-json-engine-0.3.0-beta.1.tgz`

3\. `test-results.txt`

4\. `benchmark-results.txt`

5\. `RELEASE-STATUS.md`

6\. `CHANGELOG.md`

7\. Complete architecture and API documentation.

8\. Security documentation.

9\. Learning and interview guide.

10\. Example applications.

11\. npm publishing instructions.



The ZIP must contain the complete source code and documentation.



Exclude:



\- node\_modules

\- .git

\- Real environment files.

\- Credentials.

\- Temporary files.

\- Sensitive data.

\- Unnecessary build artifacts.



Verify that the ZIP can be extracted and that its contents match the intended release.



\## 34. Release acceptance criteria



Before declaring completion:



\- Inspect the existing codebase.

\- Implement all required release features.

\- Run all available automated tests.

\- Fix discovered implementation errors.

\- Run browser compatibility checks.

\- Run TypeScript consumer checks.

\- Run security regression tests.

\- Run available benchmarks.

\- Verify npm package contents.

\- Verify installation from the generated tarball.

\- Verify example usage.

\- Document skipped live tests.

\- Document unresolved risks and limitations.



Do not label an incomplete implementation as a completed release.



If an essential feature cannot be implemented, explicitly identify the blocker and its impact.



Live provider credentials and live PostgreSQL availability are not prerequisites for completing source code, mocked tests or packaging.



\## 35. Execution instructions



Work directly in the existing project directory.



Create a concise implementation checklist and then execute it.



Do not stop after showing me the checklist.



Do not repeatedly ask for approval of already specified requirements.



Make reasonable engineering decisions when minor details are unspecified and document those decisions.



Run commands, inspect failures, modify files and rerun tests as needed.



Do not merely output suggested code snippets in the conversation. Create and modify the actual source files.



Preserve existing working functionality.



Do not perform destructive operations outside the project directory.



Do not publish to npm or use real credentials.



At completion, provide the exact paths of the generated ZIP and npm tarball, actual test results, benchmark results and any remaining limitations.



My priority is a complete, maintainable, secure and testable release candidate that I can test locally and publish myself.


# High-level design

```mermaid
flowchart LR
  Request --> Scope[Dataset scope and authorization]
  Scope --> Schema[Projected schema]
  Schema --> Plan[Plan cache, template or planner]
  Plan -->|Refusal or clarification| Stop[Return typed error]
  Plan -->|Executable candidate| Validation[DSL, field, binding and schema validation]
  Validation --> Intent[Check recognized query intent]
  Intent --> Local[Local execution]
  Local -. Explicit plan replay .-> Worker[Module worker]
  Intent --> Postgres[Read-only PostgreSQL]
```

The client facade keeps managed and legacy APIs close. Raw inputs and registered snapshots use the same bounded JSON admission walk. The registry applies scope and history before planning. The provider adapter isolates wire formats and credentials and checks reported output usage before passing a candidate to validation. The local, worker and database implementations act as execution strategies with different resource and cancellation properties. A bounded cache-aside model stores reusable plans after successful execution. A map of in-flight planning promises shares work for identical requests. Every waiter executes against its own authorized snapshot and limits.

The server planner handler injects authentication, rate limiting, authorization and planning functions. The ordered checks form a policy pipeline. A single universal core keeps browsers free of Node.js dependencies. The PostgreSQL export consumes a pool interface so applications choose their own driver and connection settings.

Browser endpoint planning sends a dataset ID, question and optional requirements to the host. The browser bounds the reply, validates it again and executes against local data already authorized by the host. The host configures authentication and authorization, selects the PostgreSQL catalog and supplies any database planner callback. Managed PostgreSQL queries use that callback for each ask. JSON plan-cache behavior therefore applies to JSON workloads. Intent checks cover a defined subset of requests. Validating a plan cannot establish that every natural-language request was interpreted correctly.

export type DatasetSchema = { type: 'null'|'number'|'boolean'|'string' } | { type: 'array'; items: DatasetSchema } | { type: 'object'; properties: Record<string, DatasetSchema> } | { anyOf: DatasetSchema[] };
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type Scalar = null | boolean | number | string;
export type AggregateName = 'count' | 'sum' | 'avg' | 'min' | 'max';
export interface Filter { field: string; op: 'eq'|'neq'|'gt'|'gte'|'lt'|'lte'|'includes'; value: Scalar }
export interface LegacyPlan { op: 'get'|'filter'|AggregateName; path: string; field?: string; filters?: Filter[] }
export interface Aggregate { op: AggregateName; field?: string }
export type Comparison =
  | { operator: 'AND'|'OR'|'NOT'; conditions: Comparison[] }
  | { operator: 'isNull'|'isNotNull'; field: string }
  | { operator: 'eq'|'neq'|'gt'|'gte'|'lt'|'lte'|'between'|'dateRange'|'includes'|'contains'|'startsWith'|'endsWith';
      field: string } & ({ value: Scalar | [number, number] | [string, string] } | { parameter: string });
export type Stage = Aggregate | ({ op: 'filter' } & Comparison)
  | { op: 'get'; path: string }
  | { op: 'select'; fields: string[] }
  | { op: 'groupBy'; field: string; aggregations: (Aggregate & { as: string })[] }
  | { op: 'sort'; field: string; direction: 'asc'|'desc' }
  | { op: 'topK'|'bottomK'; field: string; value: number }
  | { op: 'limit'|'offset'; value: number }
  | { op: 'distinct'; field?: string };
export interface PipelinePlan { version: 2; dataset?: string; pipeline: Stage[] }
export type Plan = LegacyPlan | PipelinePlan;
export type PlannerOutcome = Plan | { outcome: 'cannot_answer' | 'clarification_required' };
export interface QueryBinding {
  field: string; operator: 'eq'|'neq'|'gt'|'gte'|'lt'|'lte'|'between'|'dateRange'|'contains'|'includes'|'startsWith'|'endsWith';
  parameter: string;
}
export type QueryRequirements = (
  | { operation: 'select'; fields: string[] }
  | { operation: 'sum'|'avg'|'min'|'max'; fields: [string] }
  | { operation: 'count'; fields?: [] }
) & { bindings?: QueryBinding[] };
export interface PublicPlanSummary { redacted: true; operations: (Stage['op'] | LegacyPlan['op'])[] }

export interface ExecutionOptions {
  allowedPaths?: string[]; deniedPaths?: string[]; decimalScale?: number;
  maxResults?: number; maxResultBytes?: number; maxDataNodes?: number;
  maxDatasetRows?: number; maxDatasetBytes?: number; maxKeysPerObject?: number;
  maxTotalTimeMs?: number; maxPipelineStages?: number; maxIntermediateRows?: number; maxExecutionTimeMs?: number;
  signal?: AbortSignal; parameters?: Record<string, Json>; timeZone?: string;
}
export interface SchemaStatus { complete: boolean; reasons: string[]; mode: 'sample'|'exhaustive'|'declared'; visitedNodes?: number }
export interface SchemaOptions extends ExecutionOptions {
  schemaInference?: 'sample'|'exhaustive'|'auto'; requireCompleteSchema?: boolean;
  maxSchemaNodes?: number; maxDepth?: number; sampleSize?: number;
  maxSchemaTokens?: number; countTokens?: (text: string) => number;
}
export interface ProviderAttempt {
  provider: string; model: string; status?: number; ok: boolean; elapsedMs: number;
  failureCode?: 'QUERY_CANCELLED' | 'PROVIDER_TIMEOUT' | 'PROVIDER_RATE_LIMITED' | 'PROVIDER_NETWORK_ERROR' | 'PROVIDER_UNAVAILABLE' |
    'TOKEN_BUDGET_EXCEEDED' | 'COST_BUDGET_EXCEEDED' | 'PROVIDER_RESPONSE_LIMIT_EXCEEDED';
  inputTokens: number | null; outputTokens: number | null; estimatedCostUSD: number | null;
}
export interface ClientOptions extends SchemaOptions {
  llm?: (prompt: string, report: (attempt: ProviderAttempt) => void, context: {
    requirements?: QueryRequirements; schema: object; schemaStatus?: SchemaStatus; descriptions: Record<string, string>; question: string; signal?: AbortSignal; datasetId?: string; historicalScope?: HistoricalScope;
  }) => string | Promise<string>;
  fieldDescriptions?: Record<string, string>; cache?: boolean; cacheNamespace?: string;
  datasetCache?: boolean; datasetTTL?: number; schemaTTL?: number; maxCacheSize?: number; cacheTTL?: number; maxCorrections?: number; timeoutMs?: number;
  maxPromptTokens?: number; maxDatasets?: number; maxRegistryBytes?: number; maxActiveRequests?: number; maxProviderResponseBytes?: number;
  telemetry?: boolean; pruneSchema?: boolean; templates?: ReadonlyMap<string, Plan>;
  referenceClock?: () => number;
  planDatabaseQuery?(request: { requirements?: QueryRequirements; dataset: string; question: string; context?: Context; signal?: AbortSignal; historicalScope?: HistoricalScope }): PlannerOutcome | Promise<PlannerOutcome>;
  aiBudget?: { maxAICalls?: number; maxPlanningTimeMs?: number; maxInputBytes?: number; maxInputTokensPerCall?: number; maxOutputTokensPerCall?: number; maxTotalInputTokens?: number; maxTotalOutputTokens?: number; maxCostUSD?: number };
}
export interface Result {
  value: Json; plan: Plan | PublicPlanSummary; cached: boolean;
  metrics: {
    plannerCalls: number | null; estimatedInputTokens: number | null; executionLocation?: 'postgresql'|'node'|'browser'; schemaStatus?: SchemaStatus; inputTokens?: number|null; outputTokens?: number|null; tokenMeasurementType?: 'provider-reported'|'estimated'; planningTimeMs?: number; executionTimeMs?: number; elapsedMs: number; providerAttempts: ProviderAttempt[];
    httpAttempts: number | null; estimatedCostUSD: number | null; cacheType: 'exact'|'template'|'parameterized'|null;
    deduplicated: boolean;
  };
}
export type Scope = 'currentPage'|'loadedData'|'filteredData'|'dateRange'|'entireTable'|'fullHistory';
export interface HistoricalPolicy {
  timeZone?: string; fiscalYearStartMonth?: number; defaultWindowMonths?: number;
  maxWindowMonths?: number; allowFullHistory?: boolean;
}
export interface HistoricalScope {
  mode: 'rolling'|'dateRange'|'fullHistory'; timeZone: string; referenceDate: string; dateField?: string;
}
export interface DatabaseSelection {
  scope?: Scope; question?: string; dateRange?: [string, string]; lastMonths?: number;
}
export interface ValidationDiagnostic {
  reason: string; stageIndex?: number; operation?: string; operator?: string;
}
export interface Context { tenantId?: string; authorizationScope?: string; [key: string]: unknown }
export interface PlanningMetadata {
  allowedPaths?: string[];
  fieldDescriptions?: Record<string, string>;
}
export interface AuthorizationState {
  revision: string | number;
  signal?: AbortSignal;
}
export interface Dataset<Authorization extends Context = Context> {
  id: string; schema?: DatasetSchema; data?: Json; currentPage?: Json; filteredData?: Json; pagination?: Json; adapter?: { authorizeDataset?(request: { dataset: string; context: Authorization }): void | false; authorize(request: DatabaseSelection & { dataset: string; context: Authorization }): HistoricalScope | void | false; execute(request: DatabaseSelection & { dataset: string; plan: Plan; context: Authorization; parameters?: Record<string, Json>; signal?: AbortSignal; deadline?: number }): Promise<unknown> }; scope?: Scope; version?: string | number; complete?: boolean; source?: string;
  tenantId?: string; authorize?: (context: Authorization | undefined) => boolean;
  authorizationState?: (context: Authorization | undefined) => AuthorizationState;
  rowFilter?: (row: Json, context: Authorization | undefined) => boolean;
  metadataPolicy?: (context: Authorization | undefined) => PlanningMetadata | undefined;
  policy?: HistoricalPolicy & {
    dateField?: string;
    allowedPaths?: string[]; deniedPaths?: string[];
  };
}
export interface DatasetRequest<Authorization extends Context = Context> {
  dataset: string; scope?: Scope; parameters?: Record<string, Json>; context?: Authorization; signal?: AbortSignal; requestId?: string;
}
export interface QueryClient<Options extends ClientOptions = ClientOptions> {
  registerDataset<Authorization extends Context>(dataset: Dataset<Authorization>): void;
  getDataset(id: string, context?: Context): { id: string; version: string | number; scope: Scope; source: string; complete: boolean; pagination?: Json };
  updateDataset(id: string, data: Json): void;
  disposeDataset(id: string): void;
  clearDatasets(): void;
  ask(data: Json, question: string, options?: Options & { requirements?: QueryRequirements }): Promise<Result>;
  ask(request: DatasetRequest & { question: string; requirements?: QueryRequirements }): Promise<Result & {
    scope: Scope; completeness: 'complete'|'scope-only'; dataset: string; datasetVersion: string | number;
  }>;
  execute(request: DatasetRequest & { plan: Plan }): Json | Promise<Json>;
  clearCache(): void;
  cancel(requestId: string): boolean;
  getTelemetry(): { cacheHitRate: number|null; latencySamples: number; p50Ms: number|null; p95Ms: number|null; [counter: string]: number|null|undefined };
  resetTelemetry(): void;
  readonly cacheSize: number;
}
export class QueryError extends Error {
  readonly code: string;
  readonly validation?: ValidationDiagnostic;
  readonly planning?: {
    plannerCalls: number;
    estimatedInputTokens: number;
    httpAttempts: number | null;
    inputTokens: number | null;
    outputTokens: number | null;
    rejections: ('response' | 'json' | 'validation' | 'execution')[];
    validationDiagnostics: (ValidationDiagnostic & { phase: 'response' | 'json' | 'validation' | 'execution' })[];
    deduplicated: boolean;
    providerStatuses: (number | null)[];
    providerFailureCodes: (NonNullable<ProviderAttempt['failureCode']> | null)[];
    repeatedProviderAttempts: number;
    fallbackAttempts: number;
  };
  constructor(code: string, message?: string);
}
export function inspectSchema(data: Json, options?: SchemaOptions): SchemaStatus & { schema: object };
export function getSchema(data: Json, options?: SchemaOptions): object;
export function resolvePath(data: Json, path: string): Json | undefined;
export function validatePlan(plan: unknown, options?: ExecutionOptions): Plan;
export function executePlan(data: Json, plan: Plan, options?: ExecutionOptions): Json;
export function parseJson(text: string, options?: { maxBytes?: number }): Json;
export function parseCsv(text: string, options?: { maxBytes?: number; maxRows?: number; maxColumns?: number }): Record<string, string>[];
export function loadExcel<Input>(input: Input, options: {
  readRows(input: Input): Json[] | Promise<Json[]>; maxRows?: number; maxDataNodes?: number;
  maxDatasetBytes?: number; maxKeysPerObject?: number;
}): Promise<Json[]>;
export function validatePlanAgainstSchema(plan: unknown, schema: DatasetSchema, options?: ExecutionOptions): DatasetSchema;

import type { ClientOptions, HistoricalPolicy, HistoricalScope, Json, Plan, PlannerOutcome, QueryRequirements, ProviderAttempt, QueryClient, Result } from './core.js';
export * from './core.js';
export type Provider = 'gemini'|'openai'|'groq'|'deepseek'|'openai-compatible'|'ollama';
export interface ProviderConfig {
  provider?: Provider; model?: string; apiKey?: string; baseURL?: string;
  pricing?: { inputPerMillion: number; outputPerMillion: number };
  outputTokenParameter?: 'max_tokens'|'max_completion_tokens';
  jsonMode?: boolean;
}
export interface Options extends ClientOptions, ProviderConfig {
  fallbacks?: ProviderConfig[]; fallbackModel?: string; maxRetries?: number; retryDelayMs?: number;
  maxOutputTokens?: number; trustedProviderOrigins?: string[]; fetchImpl?: typeof fetch;
}
export function createJsonQueryClient(options?: Options): QueryClient<Options>;
export function askJson(data: Json, question: string, options?: Options): Promise<Result>;
export function createProviderAdapter(options?: Options): (prompt: string, report?: (attempt: ProviderAttempt) => void) => Promise<string>;
export const createGeminiAdapter: typeof createProviderAdapter;
export const createOpenAICompatibleAdapter: typeof createProviderAdapter;
export const createOllamaAdapter: typeof createProviderAdapter;
export function createPlannerHandler<Identity, Authorization>(options: {
  authenticate(request: Request): Identity | null | Promise<Identity | null>;
  authorize(identity: Identity, datasetId: string, request: Request): Authorization | false | Promise<Authorization | false>;
  plan(input: { requirements?: QueryRequirements; datasetId: string; question: string; context: Authorization; historicalScope?: HistoricalScope; signal: AbortSignal }): PlannerOutcome | string | Promise<PlannerOutcome | string>;
  authorizePublicPlan?(plan: Plan, context: Authorization): boolean | Promise<boolean>;
  historicalPolicy?(context: Authorization, datasetId: string): (HistoricalPolicy & { dateField?: string }) | undefined |
    Promise<(HistoricalPolicy & { dateField?: string }) | undefined>;
  referenceClock?: () => number;
  rateLimit?(identity: Identity, request: Request): boolean | Promise<boolean>;
  requireHttps?: boolean; maxRequestBytes?: number; maxPipelineStages?: number;
}): (request: Request) => Promise<Response>;

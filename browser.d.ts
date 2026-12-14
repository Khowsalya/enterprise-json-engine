import type { ClientOptions, ExecutionOptions, Json, Plan, QueryClient } from './core.js';
export * from './core.js';
export interface BrowserExecutionOptions extends ExecutionOptions {
  maxBrowserRows?: number;
}
export interface BrowserOptions extends ClientOptions {
  maxBrowserRows?: number;
  plannerEndpoint?: string; plannerDatasetId?: string;
}
export function createBrowserQueryClient(options: BrowserOptions): QueryClient<BrowserOptions>;
export const createJsonQueryClient: typeof createBrowserQueryClient;
export function executePlan(data: Json, plan: Plan, options?: BrowserExecutionOptions): Json;
export function executeInWorker(data: Json, plan: Plan, options?: BrowserExecutionOptions & {
  workerFactory?: () => Worker;
}): Promise<Json>;

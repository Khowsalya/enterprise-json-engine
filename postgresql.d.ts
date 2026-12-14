import type { DatabaseSelection, HistoricalPolicy, HistoricalScope, Json, Plan } from './core.js';
export interface PostgresContext { tenantId: string; [key: string]: unknown }
export interface PostgresRequest extends DatabaseSelection {
  dataset: string; plan: Plan; context: PostgresContext; parameters?: Record<string, Json>; signal?: AbortSignal; deadline?: number;
}
export interface PostgresTable {
  schema?: string; table: string; columns: string[]; tenantColumn: string; dateColumn?: string;
  dateColumnType?: 'date'|'timestamptz'; historicalPolicy?: HistoricalPolicy;
  authorize(context: PostgresContext): boolean;
  rowColumns?: string[];
  rowConstraints?(context: PostgresContext): { column: string; value: string | number | boolean | null }[];
  historyWindow?(context: PostgresContext, dateRange?: [string, string]): [string, string] | undefined;
}
export function createPostgresAdapter(options: {
  pool: { connect(): Promise<{
    query(request: string | { text: string; values: unknown[] }): Promise<{ rows: Record<string, unknown>[] }>;
    release(discard?: boolean): void;
  }> };
  referenceClock?: () => number;
  tables: Record<string, PostgresTable>; cancelQuery?: (connection: unknown) => void | Promise<void>; maxRows?: number; maxResultBytes?: number; statementTimeoutMs?: number;
}): {
  authorizeDataset(request: Pick<PostgresRequest, 'dataset' | 'context'>): void;
  authorize(request: Omit<PostgresRequest, 'plan'>): HistoricalScope | undefined;
  compile(request: PostgresRequest): { text: string; values: unknown[]; scalar: boolean };
  execute(request: PostgresRequest): Promise<unknown>;
};

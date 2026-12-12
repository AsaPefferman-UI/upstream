import type { Observable } from "rxjs";

export const ALL_TABLES = ["sync_meta", "labels", "project_fields", "project_views", "items", "item_links", "item_urls", "outbox", "media_assets"] as const;

export type TableName = (typeof ALL_TABLES)[number];

export type SqlParam = string | number | null | Uint8Array;

export interface SqlStatement {
  sql: string;
  params?: readonly SqlParam[];
}

export interface ExecResult {
  changes: number;
  lastInsertRowid: number;
}

export interface SqlTx {
  query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  exec(sql: string, params?: readonly SqlParam[]): Promise<ExecResult>;
}

export type StorageBackend = "opfs-sahpool" | "memory" | "node-memory";

export type DbLockState = "ready" | "initializing" | "locked-by-other-tab" | "schema-error" | "error";

export interface DatabasePort {
  readonly tableChanges$: Observable<readonly TableName[]>;
  readonly lockState$: Observable<DbLockState>;
  readonly storageBackend$: Observable<StorageBackend>;
  readonly schemaError$: Observable<string>;
  query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  transaction<T>(tables: readonly TableName[], fn: (tx: SqlTx) => Promise<T>): Promise<T>;
  execBatch(tables: readonly TableName[], statements: readonly SqlStatement[]): Promise<void>;
  exportBytes(): Promise<Uint8Array>;
  vacuum(): Promise<void>;
  resetDatabase(): Promise<void>;
  takeOverLock?(): Promise<void>;
  close(): Promise<void>;
}

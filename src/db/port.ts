import type { Observable } from "rxjs";

export type TableName = "sync_meta" | "labels" | "project_fields" | "project_views" | "items" | "item_labels" | "item_links" | "outbox" | "media_assets";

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

export type DbLockState = "ready" | "initializing" | "locked-by-other-tab" | "error";

export interface DatabasePort {
  readonly tableChanges$: Observable<readonly TableName[]>;
  readonly lockState$: Observable<DbLockState>;
  readonly storageBackend$: Observable<StorageBackend>;
  query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  transaction<T>(tables: readonly TableName[], fn: (tx: SqlTx) => Promise<T>): Promise<T>;
  execBatch(tables: readonly TableName[], statements: readonly SqlStatement[]): Promise<void>;
  takeOverLock?(): Promise<void>;
  close(): Promise<void>;
}

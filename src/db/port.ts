import { Subject, type BehaviorSubject, type Observable } from "rxjs";

export const ALL_TABLES = [
  "sync_meta",
  "labels",
  "project_fields",
  "project_views",
  "items",
  "item_comments",
  "item_links",
  "item_urls",
  "outbox",
  "media_assets",
] as const;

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
  importBytes?(bytes: Uint8Array): Promise<void>;
  vacuum(): Promise<void>;
  resetDatabase(): Promise<void>;
  takeOverLock?(): Promise<void>;
  close(): Promise<void>;
}

export interface SqlDriver {
  readonly lockState$: BehaviorSubject<DbLockState>;
  readonly storageBackend$: BehaviorSubject<StorageBackend>;
  readonly schemaError$: BehaviorSubject<string>;
  ensureReady?(): Promise<void>;
  rawQuery<T>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  rawExec(sql: string, params?: readonly SqlParam[]): Promise<ExecResult>;
  rawBatch?(statements: readonly SqlStatement[]): Promise<void>;
  exportBytes(): Promise<Uint8Array>;
  rawImport?(bytes: Uint8Array): Promise<void>;
  rawVacuum(): Promise<void>;
  rawReset(): Promise<void>;
  takeOverLock?(notifyAllTables: () => void): Promise<void>;
  rawClose(): Promise<void>;
}

export function createSerializedDb(driver: SqlDriver): DatabasePort {
  const tableChanges$ = new Subject<readonly TableName[]>();
  let writeTail = Promise.resolve();
  let writeDepth = 0;

  function serializeWrite<T>(work: () => Promise<T>): Promise<T> {
    writeDepth += 1;
    const next = writeTail.then(work, work);
    writeTail = next.then(
      () => {
        writeDepth -= 1;
      },
      () => {
        writeDepth -= 1;
      },
    );
    return next;
  }

  async function waitForWrites(): Promise<void> {
    await driver.ensureReady?.();
    while (writeDepth > 0) await writeTail;
  }

  const notifyAll = () => tableChanges$.next([...ALL_TABLES]);

  return {
    tableChanges$: tableChanges$.asObservable(),
    lockState$: driver.lockState$.asObservable(),
    storageBackend$: driver.storageBackend$.asObservable(),
    schemaError$: driver.schemaError$.asObservable(),

    // Reads wait until all queued write transactions finish (preventing dirty interleaving)
    // without serializing concurrent reads against each other.
    async query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]> {
      await waitForWrites();
      return driver.rawQuery<T>(sql, params);
    },

    transaction<T>(tables: readonly TableName[], fn: (tx: SqlTx) => Promise<T>): Promise<T> {
      return serializeWrite(async () => {
        await driver.ensureReady?.();
        await driver.rawExec("BEGIN IMMEDIATE");
        try {
          const tx: SqlTx = {
            query: <R = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) => driver.rawQuery<R>(sql, params),
            exec: (sql: string, params?: readonly SqlParam[]) => driver.rawExec(sql, params),
          };
          const result = await fn(tx);
          await driver.rawExec("COMMIT");
          if (tables.length > 0) tableChanges$.next([...tables]);
          return result;
        } catch (err) {
          await driver.rawExec("ROLLBACK").catch(() => undefined);
          throw err;
        }
      });
    },

    execBatch(tables: readonly TableName[], statements: readonly SqlStatement[]): Promise<void> {
      if (statements.length === 0) return Promise.resolve();
      return serializeWrite(async () => {
        await driver.ensureReady?.();
        if (driver.rawBatch) {
          await driver.rawBatch(statements);
        } else {
          await driver.rawExec("BEGIN IMMEDIATE");
          try {
            for (const st of statements) await driver.rawExec(st.sql, st.params);
            await driver.rawExec("COMMIT");
          } catch (err) {
            await driver.rawExec("ROLLBACK").catch(() => undefined);
            throw err;
          }
        }
        if (tables.length > 0) tableChanges$.next([...tables]);
      });
    },

    exportBytes: async () => {
      await waitForWrites();
      return driver.exportBytes();
    },

    ...(driver.rawImport
      ? {
          importBytes: (bytes: Uint8Array) =>
            serializeWrite(async () => {
              await driver.rawImport!(bytes);
              notifyAll();
            }),
        }
      : {}),

    vacuum: () =>
      serializeWrite(async () => {
        await driver.ensureReady?.();
        await driver.rawVacuum();
      }),

    resetDatabase: () =>
      serializeWrite(async () => {
        await driver.rawReset();
        notifyAll();
      }),

    ...(driver.takeOverLock ? { takeOverLock: () => driver.takeOverLock!(notifyAll) } : {}),

    async close(): Promise<void> {
      await driver.rawClose();
      tableChanges$.complete();
      driver.lockState$.complete();
      driver.storageBackend$.complete();
      driver.schemaError$.complete();
    },
  };
}

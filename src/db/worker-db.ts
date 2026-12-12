import { BehaviorSubject, Subject } from "rxjs";
import {
  ALL_TABLES,
  type DatabasePort,
  type DbLockState,
  type ExecResult,
  type SqlParam,
  type SqlStatement,
  type SqlTx,
  type StorageBackend,
  type TableName,
} from "./port";

interface WorkerResponse {
  id?: number;
  ok?: boolean;
  result?: unknown;
  error?: string;
  type?: "lock-lost";
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

export function createWorkerSqliteDb(): DatabasePort {
  const worker = new Worker(new URL("./sqlite.worker.ts", import.meta.url), { type: "module" });
  const tableChanges$ = new Subject<readonly TableName[]>();
  const lockState$ = new BehaviorSubject<DbLockState>("initializing");
  const storageBackend$ = new BehaviorSubject<StorageBackend>("opfs-sahpool");
  const schemaError$ = new BehaviorSubject<string>("");

  let nextId = 1;
  const pending = new Map<number, PendingRpc>();
  let writeChain = Promise.resolve();

  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const msg = event.data;
    if (msg.type === "lock-lost") {
      lockState$.next("locked-by-other-tab");
      return;
    }
    if (msg.id == null) return;
    const req = pending.get(msg.id);
    if (!req) return;
    pending.delete(msg.id);
    if (msg.ok) req.resolve(msg.result);
    else req.reject(new Error(msg.error || "SQLite worker error"));
  };

  worker.onerror = (event) => {
    schemaError$.next(event.message || "SQLite worker crashed");
    lockState$.next("error");
    const err = new Error(event.message || "SQLite worker crashed");
    for (const req of pending.values()) req.reject(err);
    pending.clear();
  };

  function rpc<T>(payload: Record<string, unknown>): Promise<T> {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ ...payload, id });
    });
  }

  let readyResolve!: () => void;
  let readyPromise = new Promise<void>((res) => {
    readyResolve = res;
  });

  function markReady(backend?: StorageBackend): void {
    if (backend) storageBackend$.next(backend);
    schemaError$.next("");
    lockState$.next("ready");
    readyResolve();
    readyPromise = Promise.resolve();
  }

  async function initWorker(): Promise<void> {
    try {
      const res = await rpc<{ locked: boolean; backend?: StorageBackend; schemaError?: string }>({ type: "init" });
      if (res.locked) {
        lockState$.next("locked-by-other-tab");
      } else if (res.schemaError) {
        if (res.backend) storageBackend$.next(res.backend);
        schemaError$.next(res.schemaError);
        lockState$.next("schema-error");
      } else {
        markReady(res.backend);
      }
    } catch (err) {
      schemaError$.next(err instanceof Error ? err.message : String(err));
      lockState$.next("schema-error");
    }
  }

  void initWorker();

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = writeChain.then(work, work);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function ensureReady(): Promise<void> {
    if (lockState$.value === "ready") return;
    if (lockState$.value === "schema-error" || lockState$.value === "error") {
      throw new Error(schemaError$.value || "Local SQLite database unavailable");
    }
    await readyPromise;
  }

  return {
    tableChanges$: tableChanges$.asObservable(),
    lockState$: lockState$.asObservable(),
    storageBackend$: storageBackend$.asObservable(),
    schemaError$: schemaError$.asObservable(),

    async query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]> {
      await ensureReady();
      return rpc<T[]>({ type: "query", sql, params });
    },

    transaction<T>(tables: readonly TableName[], fn: (tx: SqlTx) => Promise<T>): Promise<T> {
      return serialize(async () => {
        await ensureReady();
        await rpc<ExecResult>({ type: "exec", sql: "BEGIN IMMEDIATE" });
        try {
          const tx: SqlTx = {
            query: <R = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) => rpc<R[]>({ type: "query", sql, params }),
            exec: (sql: string, params?: readonly SqlParam[]) => rpc<ExecResult>({ type: "exec", sql, params }),
          };
          const result = await fn(tx);
          await rpc<ExecResult>({ type: "exec", sql: "COMMIT" });
          if (tables.length > 0) tableChanges$.next([...tables]);
          return result;
        } catch (err) {
          await rpc<ExecResult>({ type: "exec", sql: "ROLLBACK" }).catch(() => undefined);
          throw err;
        }
      });
    },

    execBatch(tables: readonly TableName[], statements: readonly SqlStatement[]): Promise<void> {
      return serialize(async () => {
        await ensureReady();
        await rpc<null>({ type: "batch", statements });
        if (tables.length > 0) tableChanges$.next([...tables]);
      });
    },

    // Export and Reset bypass ensureReady() so users can always recover from a broken schema!
    exportBytes(): Promise<Uint8Array> {
      return rpc<Uint8Array>({ type: "export" });
    },

    vacuum(): Promise<void> {
      return serialize(async () => {
        await ensureReady();
        await rpc<null>({ type: "vacuum" });
      });
    },

    resetDatabase(): Promise<void> {
      return serialize(async () => {
        const res = await rpc<{ backend: StorageBackend }>({ type: "reset" });
        markReady(res.backend);
        tableChanges$.next([...ALL_TABLES]);
      });
    },

    async takeOverLock(): Promise<void> {
      lockState$.next("initializing");
      const res = await rpc<{ locked: boolean; backend?: StorageBackend; schemaError?: string }>({ type: "takeover" });
      if (res.locked) {
        lockState$.next("locked-by-other-tab");
      } else if (res.schemaError) {
        schemaError$.next(res.schemaError);
        lockState$.next("schema-error");
      } else {
        markReady(res.backend);
        tableChanges$.next([...ALL_TABLES]);
      }
    },

    async close(): Promise<void> {
      await rpc<null>({ type: "close" });
      worker.terminate();
      tableChanges$.complete();
      lockState$.complete();
      storageBackend$.complete();
      schemaError$.complete();
    },
  };
}

import { BehaviorSubject, Subject } from "rxjs";
import type { DatabasePort, DbLockState, ExecResult, SqlParam, SqlStatement, SqlTx, StorageBackend, TableName } from "./port";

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
    if (msg.ok) {
      req.resolve(msg.result);
    } else {
      req.reject(new Error(msg.error || "SQLite worker error"));
    }
  };

  worker.onerror = (event) => {
    lockState$.next("error");
    const err = new Error(event.message || "SQLite worker crashed");
    for (const req of pending.values()) {
      req.reject(err);
    }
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

  async function initWorker(): Promise<void> {
    try {
      const res = await rpc<{ locked: boolean; backend?: StorageBackend }>({ type: "init" });
      if (res.locked) {
        lockState$.next("locked-by-other-tab");
      } else {
        if (res.backend) storageBackend$.next(res.backend);
        lockState$.next("ready");
        readyResolve();
      }
    } catch {
      lockState$.next("error");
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
    await readyPromise;
  }

  return {
    tableChanges$: tableChanges$.asObservable(),
    lockState$: lockState$.asObservable(),
    storageBackend$: storageBackend$.asObservable(),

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
          if (tables.length > 0) {
            tableChanges$.next([...tables]);
          }
          return result;
        } catch (err) {
          try {
            await rpc<ExecResult>({ type: "exec", sql: "ROLLBACK" });
          } catch {
            // Ignore rollback failure
          }
          throw err;
        }
      });
    },

    execBatch(tables: readonly TableName[], statements: readonly SqlStatement[]): Promise<void> {
      return serialize(async () => {
        await ensureReady();
        await rpc<null>({ type: "batch", statements });
        if (tables.length > 0) {
          tableChanges$.next([...tables]);
        }
      });
    },

    async takeOverLock(): Promise<void> {
      lockState$.next("initializing");
      const res = await rpc<{ locked: boolean; backend?: StorageBackend }>({ type: "takeover" });
      if (!res.locked) {
        if (res.backend) storageBackend$.next(res.backend);
        lockState$.next("ready");
        readyResolve();
        readyPromise = Promise.resolve();
        tableChanges$.next(["items", "labels", "project_fields", "project_views", "outbox", "sync_meta", "media_assets"]);
      }
    },

    async close(): Promise<void> {
      await rpc<null>({ type: "close" });
      worker.terminate();
      tableChanges$.complete();
      lockState$.complete();
      storageBackend$.complete();
    },
  };
}

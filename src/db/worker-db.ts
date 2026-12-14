import { BehaviorSubject } from "rxjs";
import { createSerializedDb, type DatabasePort, type DbLockState, type ExecResult, type SqlParam, type SqlStatement, type StorageBackend } from "./port";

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

export function createWorkerSqliteDb(opts?: { demoUrl?: string }): DatabasePort {
  const worker = new Worker(new URL("./sqlite.worker.ts", import.meta.url), { type: "module" });
  const lockState$ = new BehaviorSubject<DbLockState>("initializing");
  const storageBackend$ = new BehaviorSubject<StorageBackend>("opfs-sahpool");
  const schemaError$ = new BehaviorSubject<string>("");

  let nextId = 1;
  const pending = new Map<number, PendingRpc>();

  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const msg = event.data;
    if (msg.type === "lock-lost") {
      resetReady();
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
    const msg = event.message || "SQLite worker crashed";
    schemaError$.next(msg);
    lockState$.next("error");
    const err = new Error(msg);
    for (const req of pending.values()) req.reject(err);
    pending.clear();
  };

  function rpc<T>(payload: Record<string, unknown>, transfer?: Transferable[]): Promise<T> {
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      worker.postMessage({ ...payload, id }, transfer ?? []);
    });
  }

  let readyResolve!: () => void;
  let readyPromise!: Promise<void>;
  let isReadyResolved = false;

  function resetReady(): void {
    if (!readyPromise || isReadyResolved) {
      isReadyResolved = false;
      readyPromise = new Promise<void>((res) => {
        readyResolve = res;
      });
    }
  }
  resetReady();

  function markReady(backend?: StorageBackend): void {
    if (backend) storageBackend$.next(backend);
    schemaError$.next("");
    lockState$.next("ready");
    isReadyResolved = true;
    readyResolve();
    readyPromise = Promise.resolve();
  }

  function applyOpenResult(res: { locked: boolean; backend?: StorageBackend; schemaError?: string }): boolean {
    if (res.locked) {
      resetReady();
      lockState$.next("locked-by-other-tab");
      return false;
    }
    if (res.schemaError) {
      if (res.backend) storageBackend$.next(res.backend);
      schemaError$.next(res.schemaError);
      lockState$.next("schema-error");
      return false;
    }
    markReady(res.backend);
    return true;
  }

  void rpc<{ locked: boolean; backend?: StorageBackend; schemaError?: string }>({ type: "init", demoUrl: opts?.demoUrl })
    .then(applyOpenResult)
    .catch((err) => {
      schemaError$.next(err instanceof Error ? err.message : String(err));
      lockState$.next("schema-error");
    });

  return createSerializedDb({
    lockState$,
    storageBackend$,
    schemaError$,

    async ensureReady(): Promise<void> {
      if (lockState$.value === "ready") return;
      if (lockState$.value === "schema-error" || lockState$.value === "error") {
        throw new Error(schemaError$.value || "Local SQLite database unavailable");
      }
      await readyPromise;
    },

    rawQuery: <T>(sql: string, params?: readonly SqlParam[]) => rpc<T[]>({ type: "query", sql, params }),
    rawExec: (sql: string, params?: readonly SqlParam[]) => rpc<ExecResult>({ type: "exec", sql, params }),
    rawBatch: (statements: readonly SqlStatement[]) => rpc<null>({ type: "batch", statements }).then(() => undefined),
    exportBytes: () => rpc<Uint8Array>({ type: "export" }),
    async rawImport(bytes: Uint8Array): Promise<void> {
      const copy = new Uint8Array(bytes);
      const res = await rpc<{ backend: StorageBackend }>({ type: "import", bytes: copy }, [copy.buffer]);
      markReady(res.backend);
    },
    rawVacuum: () => rpc<null>({ type: "vacuum" }).then(() => undefined),

    async rawReset(): Promise<void> {
      const res = await rpc<{ backend: StorageBackend }>({ type: "reset" });
      markReady(res.backend);
    },

    async takeOverLock(notifyAllTables): Promise<void> {
      lockState$.next("initializing");
      const res = await rpc<{ locked: boolean; backend?: StorageBackend; schemaError?: string }>({ type: "takeover" });
      if (applyOpenResult(res)) notifyAllTables();
    },

    async rawClose(): Promise<void> {
      await rpc<null>({ type: "close" });
      worker.terminate();
    },
  });
}

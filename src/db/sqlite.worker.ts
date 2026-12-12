/// <reference lib="webworker" />
import sqlite3InitModule, { type Database, type SAHPoolUtil, type SqlValue } from "@sqlite.org/sqlite-wasm";
import type { SqlParam, SqlStatement, StorageBackend } from "./port";
import { PRAGMAS_SQL, SCHEMA_SQL } from "./schema";

const LOCK_NAME = "catch-sqlite-opfs-lock";
const CHANNEL_NAME = "catch-sqlite-lock-control";
const DB_FILE = "/catch.sqlite3";

type WorkerRequest =
  | { id: number; type: "init" }
  | { id: number; type: "takeover" }
  | { id: number; type: "query"; sql: string; params?: readonly SqlParam[] }
  | { id: number; type: "exec"; sql: string; params?: readonly SqlParam[] }
  | { id: number; type: "batch"; statements: readonly SqlStatement[] }
  | { id: number; type: "close" };

let db: Database | null = null;
let poolUtil: SAHPoolUtil | null = null;
let releaseLock: (() => void) | null = null;
let storageBackend: StorageBackend = "memory";
const tabId = crypto.randomUUID();
const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL_NAME) : null;

channel?.addEventListener("message", (event) => {
  const msg = event.data as { type?: string; from?: string };
  if (msg?.type === "release-lock" && msg.from !== tabId && releaseLock) {
    closeDatabase();
    releaseLock();
    releaseLock = null;
    self.postMessage({ type: "lock-lost" });
  }
});

function closeDatabase(): void {
  if (db) {
    try {
      db.close();
    } catch {
      // Ignore close error
    }
    db = null;
  }
  if (poolUtil) {
    try {
      poolUtil.pauseVfs();
    } catch {
      // Ignore VFS pause error
    }
    poolUtil = null;
  }
}

async function openDatabase(): Promise<StorageBackend> {
  const sqlite3 = await sqlite3InitModule();
  try {
    poolUtil = await sqlite3.installOpfsSAHPoolVfs({
      directory: "/catch-db",
      initialCapacity: 6,
      preserveOnInitFailure: true,
    });
    db = new poolUtil.OpfsSAHPoolDb(DB_FILE);
    storageBackend = "opfs-sahpool";
  } catch {
    db = new sqlite3.oo1.DB(":memory:", "ct");
    storageBackend = "memory";
  }
  db.exec(PRAGMAS_SQL);
  db.exec(SCHEMA_SQL);
  return storageBackend;
}

function acquireAndOpen(waitForLock: boolean): Promise<{ ok: boolean; backend?: StorageBackend }> {
  if (!navigator.locks) {
    return openDatabase().then((backend) => ({ ok: true, backend }));
  }

  return new Promise((resolve, reject) => {
    navigator.locks
      .request(LOCK_NAME, { ifAvailable: !waitForLock }, async (lock) => {
        if (!lock) {
          resolve({ ok: false });
          return;
        }
        try {
          const backend = await openDatabase();
          const holdPromise = new Promise<void>((res) => {
            releaseLock = res;
          });
          resolve({ ok: true, backend });
          await holdPromise;
        } catch (err) {
          reject(err);
        }
      })
      .catch(reject);
  });
}

function bindParams(params?: readonly SqlParam[]): SqlValue[] | undefined {
  if (!params || params.length === 0) return undefined;
  return params.map((p) => (p === undefined ? null : p));
}

function runQuery(sql: string, params?: readonly SqlParam[]): Record<string, SqlValue>[] {
  if (!db) throw new Error("SQLite database is not open");
  const rows: Record<string, SqlValue>[] = [];
  db.exec({
    sql,
    bind: bindParams(params),
    rowMode: "object",
    resultRows: rows,
  });
  return rows;
}

function runExec(sql: string, params?: readonly SqlParam[]): { changes: number; lastInsertRowid: number } {
  if (!db) throw new Error("SQLite database is not open");
  db.exec({
    sql,
    bind: bindParams(params),
  });
  const lastRow = db.selectValue("SELECT last_insert_rowid()");
  return {
    changes: db.changes(),
    lastInsertRowid: Number(lastRow ?? 0),
  };
}

self.onmessage = async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    switch (msg.type) {
      case "init": {
        const res = await acquireAndOpen(false);
        if (!res.ok) {
          self.postMessage({ id: msg.id, ok: true, result: { locked: true } });
        } else {
          self.postMessage({ id: msg.id, ok: true, result: { locked: false, backend: res.backend } });
        }
        return;
      }
      case "takeover": {
        channel?.postMessage({ type: "release-lock", from: tabId });
        const res = await acquireAndOpen(true);
        self.postMessage({ id: msg.id, ok: true, result: { locked: !res.ok, backend: res.backend } });
        return;
      }
      case "query": {
        const rows = runQuery(msg.sql, msg.params);
        self.postMessage({ id: msg.id, ok: true, result: rows });
        return;
      }
      case "exec": {
        const result = runExec(msg.sql, msg.params);
        self.postMessage({ id: msg.id, ok: true, result });
        return;
      }
      case "batch": {
        if (!db) throw new Error("SQLite database is not open");
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const st of msg.statements) {
            runExec(st.sql, st.params);
          }
          db.exec("COMMIT");
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error
          }
          throw err;
        }
        self.postMessage({ id: msg.id, ok: true, result: null });
        return;
      }
      case "close": {
        closeDatabase();
        releaseLock?.();
        releaseLock = null;
        self.postMessage({ id: msg.id, ok: true, result: null });
        return;
      }
    }
  } catch (err) {
    self.postMessage({
      id: msg.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};

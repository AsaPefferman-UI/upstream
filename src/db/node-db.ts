import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { BehaviorSubject, Subject } from "rxjs";
import type { DatabasePort, DbLockState, ExecResult, SqlParam, SqlStatement, SqlTx, StorageBackend, TableName } from "./port";
import { PRAGMAS_SQL, SCHEMA_SQL } from "./schema";

export function createNodeSqliteDb(filename = ":memory:"): DatabasePort {
  const db = new DatabaseSync(filename);
  db.exec(PRAGMAS_SQL);
  db.exec(SCHEMA_SQL);

  const tableChanges$ = new Subject<readonly TableName[]>();
  const lockState$ = new BehaviorSubject<DbLockState>("ready");
  const storageBackend$ = new BehaviorSubject<StorageBackend>("node-memory");
  let writeChain = Promise.resolve();

  function toInputs(params?: readonly SqlParam[]): SQLInputValue[] {
    if (!params) return [];
    return params.map((p) => (p === undefined ? null : p));
  }

  function runQuery<T>(sql: string, params?: readonly SqlParam[]): T[] {
    const stmt = db.prepare(sql);
    const rows = stmt.all(...toInputs(params));
    return rows.map((row) => ({ ...row }) as T);
  }

  function runExec(sql: string, params?: readonly SqlParam[]): ExecResult {
    const stmt = db.prepare(sql);
    const info = stmt.run(...toInputs(params));
    return {
      changes: Number(info.changes),
      lastInsertRowid: Number(info.lastInsertRowid),
    };
  }

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = writeChain.then(work, work);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  return {
    tableChanges$: tableChanges$.asObservable(),
    lockState$: lockState$.asObservable(),
    storageBackend$: storageBackend$.asObservable(),

    async query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]> {
      return runQuery<T>(sql, params);
    },

    transaction<T>(tables: readonly TableName[], fn: (tx: SqlTx) => Promise<T>): Promise<T> {
      return serialize(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const tx: SqlTx = {
            async query<R = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) {
              return runQuery<R>(sql, params);
            },
            async exec(sql: string, params?: readonly SqlParam[]) {
              return runExec(sql, params);
            },
          };
          const result = await fn(tx);
          db.exec("COMMIT");
          if (tables.length > 0) {
            tableChanges$.next([...tables]);
          }
          return result;
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error if transaction already aborted
          }
          throw err;
        }
      });
    },

    execBatch(tables: readonly TableName[], statements: readonly SqlStatement[]): Promise<void> {
      return serialize(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          for (const st of statements) {
            runExec(st.sql, st.params);
          }
          db.exec("COMMIT");
          if (tables.length > 0) {
            tableChanges$.next([...tables]);
          }
        } catch (err) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // Ignore rollback error
          }
          throw err;
        }
      });
    },

    async close(): Promise<void> {
      db.close();
      tableChanges$.complete();
      lockState$.complete();
      storageBackend$.complete();
    },
  };
}

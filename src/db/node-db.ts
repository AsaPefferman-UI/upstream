import { DatabaseSync, type SQLInputValue } from "node:sqlite";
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
import { PRAGMAS_SQL, SCHEMA_SQL, SCHEMA_VERSION } from "./schema";

export function createNodeSqliteDb(filename = ":memory:"): DatabasePort {
  const db = new DatabaseSync(filename);
  db.exec(PRAGMAS_SQL);
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);

  const tableChanges$ = new Subject<readonly TableName[]>();
  const lockState$ = new BehaviorSubject<DbLockState>("ready");
  const storageBackend$ = new BehaviorSubject<StorageBackend>("node-memory");
  const schemaError$ = new BehaviorSubject<string>("");
  let writeChain = Promise.resolve();

  const toInputs = (params?: readonly SqlParam[]): SQLInputValue[] => (params ? params.map((p) => (p === undefined ? null : p)) : []);
  const runQuery = <T>(sql: string, params?: readonly SqlParam[]): T[] =>
    db
      .prepare(sql)
      .all(...toInputs(params))
      .map((r) => ({ ...r }) as T);
  const runExec = (sql: string, params?: readonly SqlParam[]): ExecResult => {
    const info = db.prepare(sql).run(...toInputs(params));
    return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
  };

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = writeChain.then(work, work);
    writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function transaction<T>(tables: readonly TableName[], fn: (tx: SqlTx) => Promise<T>): Promise<T> {
    return serialize(async () => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn({
          query: async <R = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) => runQuery<R>(sql, params),
          exec: async (sql: string, params?: readonly SqlParam[]) => runExec(sql, params),
        });
        db.exec("COMMIT");
        if (tables.length > 0) tableChanges$.next([...tables]);
        return result;
      } catch (err) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    });
  }

  return {
    tableChanges$: tableChanges$.asObservable(),
    lockState$: lockState$.asObservable(),
    storageBackend$: storageBackend$.asObservable(),
    schemaError$: schemaError$.asObservable(),

    query: async <T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]) => runQuery<T>(sql, params),
    transaction,
    execBatch: (tables: readonly TableName[], statements: readonly SqlStatement[]) =>
      transaction(tables, async (tx) => {
        for (const st of statements) await tx.exec(st.sql, st.params);
      }),
    exportBytes: async () => new Uint8Array(),
    vacuum: () =>
      serialize(async () => {
        db.exec("INSERT INTO items_fts(items_fts) VALUES('optimize'); VACUUM;");
      }),
    resetDatabase: () =>
      serialize(async () => {
        db.exec("PRAGMA foreign_keys = OFF;");
        for (const t of ALL_TABLES) db.exec(`DELETE FROM ${t};`);
        db.exec("PRAGMA foreign_keys = ON; VACUUM;");
        tableChanges$.next([...ALL_TABLES]);
      }),
    async close(): Promise<void> {
      db.close();
      tableChanges$.complete();
      lockState$.complete();
      storageBackend$.complete();
      schemaError$.complete();
    },
  };
}

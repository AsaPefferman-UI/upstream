import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { BehaviorSubject } from "rxjs";
import { ALL_TABLES, createSerializedDb, type DatabasePort, type DbLockState, type ExecResult, type SqlParam, type StorageBackend } from "./port";
import { PRAGMAS_SQL, SCHEMA_SQL, SCHEMA_VERSION } from "./schema";

export function createNodeSqliteDb(filename = ":memory:"): DatabasePort {
  const db = new DatabaseSync(filename);
  db.exec(PRAGMAS_SQL);
  db.exec(SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);

  const toInputs = (params?: readonly SqlParam[]): SQLInputValue[] => (params ? params.map((p) => (p === undefined ? null : p)) : []);

  return createSerializedDb({
    lockState$: new BehaviorSubject<DbLockState>("ready"),
    storageBackend$: new BehaviorSubject<StorageBackend>("node-memory"),
    schemaError$: new BehaviorSubject<string>(""),

    rawQuery: async <T>(sql: string, params?: readonly SqlParam[]) =>
      db
        .prepare(sql)
        .all(...toInputs(params))
        .map((r) => ({ ...r }) as T),

    rawExec: async (sql: string, params?: readonly SqlParam[]): Promise<ExecResult> => {
      const info = db.prepare(sql).run(...toInputs(params));
      return { changes: Number(info.changes), lastInsertRowid: Number(info.lastInsertRowid) };
    },

    exportBytes: async () => new Uint8Array(),

    rawVacuum: async () => {
      db.exec("INSERT INTO items_fts(items_fts) VALUES('optimize'); VACUUM;");
    },

    rawReset: async () => {
      db.exec("PRAGMA foreign_keys = OFF;");
      for (const t of ALL_TABLES) db.exec(`DELETE FROM ${t};`);
      try {
        db.exec("DELETE FROM sqlite_sequence;");
      } catch {
        // Ignore if sqlite_sequence does not exist yet
      }
      db.exec("PRAGMA foreign_keys = ON; VACUUM;");
    },

    rawClose: async () => {
      db.close();
    },
  });
}

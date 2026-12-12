import { combineLatest, filter, from, type Observable, of, shareReplay, startWith, switchMap } from "rxjs";
import type { DatabasePort, SqlParam, TableName } from "./port";

export function liveQuery$<T>(db: DatabasePort, tables: readonly TableName[], sql: string, params$: Observable<readonly SqlParam[]> = of([])): Observable<T[]> {
  const watched = new Set<TableName>(tables);
  const tick$ = db.tableChanges$.pipe(
    filter((changed) => changed.some((t) => watched.has(t))),
    startWith(null),
  );

  return combineLatest([params$, tick$]).pipe(
    switchMap(([params]) => from(db.query<T>(sql, params))),
    shareReplay({ bufferSize: 1, refCount: true }),
  );
}

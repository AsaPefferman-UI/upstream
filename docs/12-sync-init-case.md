# Local-First Initialization & Remote Switching (`Upstream`)

> **Principles:** No silent data loss. Prompt the user _only_ when a choice is genuinely necessary. Keep the state machine minimal and robust — reuse existing primitives instead of adding layers.

---

## 1. Critique of Over-Engineering Risks

When designing local-first init and remote switching, it is easy to over-engineer. Four traps to explicitly avoid:

1. **Don't build a multi-mode transition engine (`ConfigTransitionMode`, structured decision return unions, 5-field summary structs).**
   There is only **one** destructive action (`resetLocal: boolean`) and **two** facts to inspect from SQLite:
   - `bound`: what remote `sync_meta` is currently bound to (`null` if never synced).
   - `dirty`: whether unsynced local work exists (`items.sync_status != 'synced'` or `outbox` non-empty).
2. **Don't build cross-remote draft migration (`Remote A → Remote B`).**
   Remote A's dirty rows carry Remote A's global GraphQL `issue_id`, Project A's `field.id`s (`PVTSSF_*`), Repo A's `#N` issue links, and potentially Repo A's uploaded image URLs. Auto-porting them across remotes is fragile and dangerous; blocking silent switch + letting the user sync A, export `.sqlite3`, or discard is far simpler and safer.
3. **Don't build per-remote isolated OPFS databases yet.**
   A single `/app.sqlite3` with guarded switching fixes 100% of data-loss and cross-remote hazards with zero worker/VFS/GC complexity. If daily switching between multiple dirty workspaces ever becomes a core workflow later, per-remote DB files are a clean future upgrade.
4. **Don't plumb `AbortController` through the whole GitHub client or cache `bootstrap()` across layers.**
   Clearing retry timers and awaiting `inFlightSync` before resetting SQLite stops races in ~5 lines. Letting `testPermissions()` validate before reset and `syncNow()` pull normally costs 1 extra GraphQL read on a rare settings change and keeps modules decoupled.

---

## 2. Core Invariants (First Principles)

1. **SQLite `sync_meta` is the sole source of truth for remote binding — never `localStorage`.**
   `localStorage` can be edited, cleared, or hold credentials that were never synced. The DB is bound iff `sync_meta.project_id` is non-empty, keyed by case-insensitive `(owner, repo, project_number)`.
2. **Validate before any destructive reset.**
   Never wipe SQLite/OPFS until `testPermissions(next)` succeeds. A mistyped repo, bad PAT, or offline state must leave local data untouched.
3. **Serialize reset against active sync.**
   Never call `db.resetDatabase()` while an in-flight sync for the old remote can still write rows.
4. **Never replay Remote A's outbox against Remote B.**
   GitHub GraphQL `updateIssue(id)` accepts globally unique node IDs, so replaying A's outbox while configured for B can mutate Repo A or corrupt Project B.

---

## 3. Complete Behavior Matrix (5 Cases, Only 2 Prompts)

| Current DB (`sync_meta`)         | Dirty? (`unsynced > 0`) | Target in Settings                     | Prompt? | Behavior                                                                                                                                                                   |
| -------------------------------- | ----------------------- | -------------------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any                              | Any                     | Incomplete config (e.g. cleared token) | **No**  | Save config only. Keep DB intact; stay offline/local.                                                                                                                      |
| **Unbound** (`project_id` empty) | **No**                  | Any Remote A                           | **No**  | Save config → cold-pull A.                                                                                                                                                 |
| **Bound to A**                   | **No** or **Yes**       | **Same Remote A** (case-insensitive)   | **No**  | Save config → warm-sync A (preserves offline edits).                                                                                                                       |
| **Bound to A**                   | **No**                  | **Different Remote B**                 | **No**  | Validate B → wait idle → reset DB + OPFS → save config → cold-pull B.                                                                                                      |
| **Unbound**                      | **Yes**                 | Any Remote A                           | **Yes** | Validate A first, then ask: **Push `N` local items & Sync** \| **Discard local & Pull** \| **Cancel**.                                                                     |
| **Bound to A**                   | **Yes**                 | **Different Remote B**                 | **Yes** | Validate B first, then warn (`N` unsynced on A): **Cancel** _(default)_ \| **Discard & Switch**. _(Existing `Export .sqlite3` button is already right above in Settings.)_ |

### Why Only Those 2 Cases Prompt

- **Unbound + dirty → Remote A:** Two opposite, equally valid user intents exist — carrying over real offline notes vs. discarding exploratory scratch notes before connecting a real production project (e.g. `paper-db #7`). Auto-wiping loses local work; auto-pushing creates irreversible GitHub issues and git media commits in a real repo. One choice resolves both safely.
- **Bound A (dirty) → Remote B:** Auto-pushing is invalid (foreign IDs/schema), and auto-wiping loses unsynced work. Blocking silent loss with Cancel / Discard (plus the existing Export button in Settings) is the minimum safe guardrail.
- **Every other transition is unambiguous and silent** (0 prompts).

---

## 4. Current Bugs This Eliminates

Audited in the existing codebase:

1. **`src/state/runtime.ts:226-238` (`updateConfig`):** Currently checks `prev !== next` in `localStorage` and unconditionally runs `db.resetDatabase()` + `mediaStore.clear()` — which **silently wipes local-first items on first connect**, **wipes DB on bad PAT/typo before validation**, **wipes on `Owner/Repo` casing changes**, **wipes unsynced Remote A edits on switch**, and **races with `inFlightSync`**.
2. **`src/sync/pull.ts:49-57` (`syncMetadata`):** Deletes `local:label:*` rows when Remote A already has a same-named label, but leaves the redundant `CREATE_LABEL` outbox job queued (causing an avoidable failed GraphQL call before fallback recovery).
3. **`src/sync/outbox.ts:70-87` (`propagateResolvedLocalRef`):** When local item A was created first and later edited to link `#local:<B>`, pushing B resolves `#local:<B> → #N` in A's local SQLite body, **but does not enqueue an `UPDATE_ITEM`** to update A on GitHub.

---

## 5. Minimal Implementation Design (~50–65 LOC Total)

Everything reduces to four tiny, decoupled edits reusing existing code:

### 5.1 Normalize Remote Identity (`src/state/config.ts`)

```ts
export function isSameRemote(a: Pick<GitHubConfig, "owner" | "repo" | "projectNumber">, b: Pick<GitHubConfig, "owner" | "repo" | "projectNumber">): boolean {
  return (
    a.owner.trim().toLowerCase() === b.owner.trim().toLowerCase() &&
    a.repo.trim().toLowerCase() === b.repo.trim().toLowerCase() &&
    a.projectNumber === b.projectNumber
  );
}
```

### 5.2 Inspect Binding & Dirty Count (`src/db/queries.ts`)

One small query reading `sync_meta` + unsynced counts:

```ts
export interface SyncBindingState {
  bound: { owner: string; repo: string; projectNumber: number } | null;
  unsyncedItems: number;
  outboxCount: number;
}
```

- `bound` is non-null iff `sync_meta.project_id` is non-empty.
- `dirty` is simply `unsyncedItems > 0 || outboxCount > 0`.

### 5.3 Safe Idle Wait + Simple `saveConfig` (`src/sync/engine.ts`, `src/state/runtime.ts`)

- On `SyncEngine`, add `waitForIdle(): Promise<void>`: clears `pushTimer` / `retryTimer` and awaits `inFlightSync` (plus stops `streamPages` between pages if a reset is pending).
- Replace `runtime.updateConfig(next)` with:
  ```ts
  async saveConfig(next: GitHubConfig, opts?: { resetLocal?: boolean }): Promise<void> {
    if (opts?.resetLocal) {
      await syncEngine.waitForIdle();
      await db.resetDatabase();
      await mediaStore.clear();
      mediaResolver.revokeAll();
      await syncEngine.refreshCounts();
    }
    saveGitHubConfig(next);
    cachedGateway = null;
    config$.next(next);
    if (isConfigReady(next)) {
      await syncEngine.syncNow({ forceFullCold: Boolean(opts?.resetLocal) });
    }
  }
  ```
- In `SettingsDialogComponent.handleSave`:
  1. If `!isConfigReady(next)` → `saveConfig(next)` and close.
  2. Read `{ bound, unsyncedItems, outboxCount } = await props.getSyncBinding()`.
  3. If `(bound && isSameRemote(bound, next)) || (!bound && !dirty)` → `saveConfig(next)` and close.
  4. Validate remote first via existing `props.onTestPermissions(next)`. If `!res.ok` → render error, stop (zero local change).
  5. If `bound && !dirty` → `saveConfig(next, { resetLocal: true })` and close.
  6. Otherwise (`dirty === true`): show inline confirmation inside Settings (reusing the same pattern as `confirmReset$`):
     - If `!bound`: **Push `N` local items & Sync** (`resetLocal: false`) | **Discard local & Pull** (`resetLocal: true`) | **Cancel**.
     - If `bound`: **Discard `N` unsynced & Switch** (`resetLocal: true`) | **Cancel**.

### 5.4 Two Small Outbox Fixes (`src/sync/pull.ts`, `src/sync/outbox.ts`)

- In `syncMetadata()` (`pull.ts`): when deleting a matched `local:label:*` row, also delete its queued `CREATE_LABEL` outbox job (`DELETE FROM outbox WHERE op_type = 'CREATE_LABEL' AND entity_local_id IN (...)`).
- In `propagateResolvedLocalRef()` (`outbox.ts`): if a referencing item already has `issue_id IS NOT NULL` (pushed before its target), merge `"body"` into `dirty_fields_json`, set `sync_status = 'pending_update'`, and enqueue an `UPDATE_ITEM` job so forward `#local:` links resolve on GitHub too.

---

## 6. Verification Cases

1. **Unbound (empty) → Remote A:** Zero prompt; binds & cold-pulls.
2. **Unbound (local items + local label + `opfs://` image + forward/backward `#local:` refs) → Remote A:**
   - Bad PAT/typo → stays local, 0 data lost.
   - **Push & Sync** → pulls A, deduplicates matching labels, uploads media, pushes local items, resolves both forward & backward `#local:` refs.
   - **Discard & Pull** → resets cleanly, 0 writes to Remote A.
3. **Bound A → Same A (PAT rotation, `Clear Token` + offline edit + reconnect, or `Owner/Repo` casing change):** Zero prompt, zero reset, warm-syncs cleanly.
4. **Bound A (clean) → Remote B:** Validates B, awaits idle, resets DB + OPFS, cold-pulls B.
5. **Bound A (dirty) → Remote B:** Validates B, warns with unsynced count; **Cancel** preserves A; **Discard & Switch** wipes A and pulls B without ever replaying A's outbox on B.

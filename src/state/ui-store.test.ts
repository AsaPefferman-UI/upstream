import { firstValueFrom } from "rxjs";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalItem } from "../db/mutations";
import { createNodeSqliteDb } from "../db/node-db";
import type { DatabasePort } from "../db/port";
import { createMemoryMediaStore } from "../media/opfs-store";
import { createUiStore } from "./ui-store";
import { createWorkspaceStore } from "./workspace-store";

describe("UiStore discriminated state machine", () => {
  let db: DatabasePort;

  afterEach(async () => {
    if (db) await db.close();
  });

  it("manages detailPane$ transitions, userClosed persistence, j/k stepping, and lazy dialog state", async () => {
    db = createNodeSqliteDb();
    const first = await createLocalItem(db, { title: "First", body: "", state: "OPEN", labels: [], fields: {} });
    const second = await createLocalItem(db, { title: "Second", body: "", state: "OPEN", labels: [], fields: {} });

    const ws = createWorkspaceStore({ db, mediaStore: createMemoryMediaStore() });
    const ui = createUiStore(ws);
    const sub = ui.lifecycleEffect$.subscribe();

    try {
      // Wait for reactive allItems$ -> auto-select first item
      await new Promise((r) => setTimeout(r, 20));
      const pane1 = await firstValueFrom(ui.detailPane$);
      expect(pane1.mode).toBe("read");
      const initialId = pane1.mode === "read" ? pane1.localId : "";
      expect([first.localId, second.localId]).toContain(initialId);

      // Step selection moves to the other item
      ui.stepSelection(1);
      const pane2 = await firstValueFrom(ui.detailPane$);
      expect(pane2.mode).toBe("read");
      expect(pane2.mode === "read" && pane2.localId).not.toBe(initialId);

      // Edit -> Cancel returns to reading the same item
      const item = await firstValueFrom(ui.selectedItem$);
      ui.startEdit(item!);
      expect((await firstValueFrom(ui.detailPane$)).mode).toBe("edit");
      ui.cancelForm();
      expect((await firstValueFrom(ui.detailPane$)).mode).toBe("read");

      // Closing detail sets userClosed so subsequent list updates do not auto-reopen
      ui.closeDetail();
      expect(await firstValueFrom(ui.detailPane$)).toEqual({ mode: "closed", userClosed: true });
      await createLocalItem(db, { title: "Third", body: "", state: "OPEN", labels: [], fields: {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(await firstValueFrom(ui.detailPane$)).toEqual({ mode: "closed", userClosed: true });

      // Dialog visibility is purely declarative
      expect(await firstValueFrom(ui.activeDialog$)).toBeNull();
      ui.openDialog("settings");
      expect(await firstValueFrom(ui.activeDialog$)).toBe("settings");
      ui.closeDialog();
      expect(await firstValueFrom(ui.activeDialog$)).toBeNull();
    } finally {
      sub.unsubscribe();
    }
  });

  it("supports multi-select primary field filtering and clear/reset", async () => {
    db = createNodeSqliteDb();
    await db.execBatch(
      ["project_fields"],
      [
        {
          sql: "INSERT INTO project_fields (id, name, data_type, options_json) VALUES (?, ?, ?, ?)",
          params: [
            "F_STATUS",
            "Status",
            "SINGLE_SELECT",
            JSON.stringify([
              { id: "O_1", name: "Todo", color: "GREEN" },
              { id: "O_2", name: "In Progress", color: "BLUE" },
              { id: "O_3", name: "Done", color: "PURPLE" },
            ]),
          ],
        },
      ],
    );

    const todo = await createLocalItem(db, { title: "Todo Item", body: "", state: "OPEN", labels: [], fields: { F_STATUS: "Todo" } });
    const prog = await createLocalItem(db, { title: "Progress Item", body: "", state: "OPEN", labels: [], fields: { F_STATUS: "In Progress" } });
    const done = await createLocalItem(db, { title: "Done Item", body: "", state: "OPEN", labels: [], fields: { F_STATUS: "Done" } });

    const ws = createWorkspaceStore({ db, mediaStore: createMemoryMediaStore() });
    const ui = createUiStore(ws);
    const sub = ui.lifecycleEffect$.subscribe();

    try {
      await new Promise((r) => setTimeout(r, 20));
      expect((await firstValueFrom(ui.list$)).totalCount).toBe(3);

      // Single selection
      ui.togglePrimaryFilter("Todo");
      expect((await firstValueFrom(ui.list$)).items.map((i) => i.localId)).toEqual([todo.localId]);

      // Multi-selection (OR across selected statuses)
      ui.togglePrimaryFilter("In Progress");
      const twoIds = (await firstValueFrom(ui.list$)).items.map((i) => i.localId);
      expect(twoIds).toHaveLength(2);
      expect(twoIds).toEqual(expect.arrayContaining([todo.localId, prog.localId]));

      // Toggle one off
      ui.togglePrimaryFilter("Todo");
      expect((await firstValueFrom(ui.list$)).items.map((i) => i.localId)).toEqual([prog.localId]);

      // Clear resets to All
      ui.clearPrimaryFilter();
      expect((await firstValueFrom(ui.list$)).totalCount).toBe(3);

      // Selecting an item with resetFilters=true also clears multi-select filter
      ui.togglePrimaryFilter("Done");
      expect((await firstValueFrom(ui.list$)).items.map((i) => i.localId)).toEqual([done.localId]);
      ui.selectItem(todo.localId, true);
      expect((await firstValueFrom(ui.primaryFilterValues$)).size).toBe(0);
      expect((await firstValueFrom(ui.list$)).totalCount).toBe(3);
    } finally {
      sub.unsubscribe();
    }
  });
});

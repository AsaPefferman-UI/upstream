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
});

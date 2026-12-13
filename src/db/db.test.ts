import { firstValueFrom } from "rxjs";
import { afterEach, describe, expect, it } from "vitest";
import { fieldKey, type ItemDraft } from "../domain/item";
import { normalizeUrlForDedup, rewriteLocalRef, rewriteOpfsMediaUrl } from "../domain/text";
import { createLocalItem, revertItemToServerState, updateLocalItem } from "./mutations";
import { createNodeSqliteDb } from "./node-db";
import type { DatabasePort } from "./port";
import { findPotentialDuplicates, getBacklinks, getOutboxJobs, queryAllItems, searchItemsFts } from "./queries";

function makeDraft(overrides: Partial<ItemDraft> = {}): ItemDraft {
  return {
    title: "",
    body: "",
    state: "OPEN",
    labels: [],
    fields: {},
    ...overrides,
  };
}

describe("Domain & SQLite Local Layer", () => {
  let db: DatabasePort;

  afterEach(async () => {
    if (db) await db.close();
  });

  it("normalizes URLs/DOIs and rewrites local refs and opfs media links safely", () => {
    expect(normalizeUrlForDedup("https://dx.doi.org/10.1145/3706598.3713924")).toBe("doi:10.1145/3706598.3713924");
    expect(normalizeUrlForDedup("https://dl.acm.org/doi/10.1145/3706598.3713924")).toBe("doi:10.1145/3706598.3713924");
    expect(normalizeUrlForDedup("https://www.Example.com/path/?utm_source=x&a=1")).toBe("example.com/path?a=1");

    expect(rewriteLocalRef("Extends #local:abc-123 and #local:other.", "abc-123", 419)).toBe("Extends #419 and #local:other.");
    expect(rewriteOpfsMediaUrl("![shot](opfs://a1b2c3.png)", "a1b2c3.png", "https://github.com/o/r/blob/main/assets/2026/12/a1b2c3.png?raw=true")).toBe(
      "![shot](https://github.com/o/r/blob/main/assets/2026/12/a1b2c3.png?raw=true)",
    );
  });

  it("supports FTS5 multi-word prefix search across generic fields, indexed URL/DOI dedup, and bidirectional backlinks", async () => {
    db = createNodeSqliteDb();

    const paper = await createLocalItem(
      db,
      makeDraft({
        title: "AI-Instruments: Embodying Prompts as Instruments",
        body: "CHI 2025 paper about embodied prompt instruments.",
        labels: ["Paper"],
        fields: {
          F_DOI: "https://doi.org/10.1145/3706598.3713924",
          F_PUB: "2025-04-25",
        },
      }),
    );

    const urop = await createLocalItem(
      db,
      makeDraft({
        title: "A fictional device to steer AI models in realtime",
        body: `Tactile controller extending #local:${paper.localId} with https://cactuscompute.com/`,
        labels: ["UROP", "Idea"],
        fields: { F_DOMAINS: ["Art", "GenAI"], F_CUSTOM_NOTE: "haptic-rig" },
      }),
    );

    // Multi-word prefix search via FTS5 matches title AND custom field text
    expect((await searchItemsFts(db, "fict dev", 10)).map((h) => h.localId)).toEqual([urop.localId]);
    expect((await searchItemsFts(db, "haptic", 10)).map((h) => h.localId)).toEqual([urop.localId]);

    // Indexed item_urls dedup detects canonical DOI variants AND body URLs across any text field
    const doiDup = await findPotentialDuplicates(db, { texts: ["https://dl.acm.org/doi/10.1145/3706598.3713924"] });
    expect(doiDup.exact.map((i) => i.localId)).toEqual([paper.localId]);

    const bodyUrlDup = await findPotentialDuplicates(db, { texts: ["https://www.cactuscompute.com?utm_medium=share"] });
    expect(bodyUrlDup.exact.map((i) => i.localId)).toEqual([urop.localId]);

    // Bidirectional backlinks across offline local IDs
    expect((await getBacklinks(db, paper)).incoming.map((i) => i.localId)).toEqual([urop.localId]);
    expect((await getBacklinks(db, urop)).outgoing.map((i) => i.localId)).toEqual([paper.localId]);

    // Summary query includes link counts
    const all = await queryAllItems(db);
    expect(all).toHaveLength(2);
    expect(all.find((i) => i.localId === urop.localId)?.outgoingCount).toBe(1);
    expect(all.find((i) => i.localId === paper.localId)?.incomingCount).toBe(1);
  });

  it("coalesces outbox edits on generic field keys, chains in-flight updates, wires offline dependencies, and supports revert", async () => {
    db = createNodeSqliteDb();

    await db.execBatch(
      ["labels"],
      [
        { sql: "INSERT INTO labels (id, name, color, description) VALUES ('LA_1', 'Idea', 'aaaaaa', '')" },
        { sql: "INSERT INTO labels (id, name, color, description) VALUES ('LA_2', 'Tech', 'bbbbbb', '')" },
      ],
    );

    // 1. Editing a pending_create coalesces into the single CREATE_ITEM job
    const itemA = await createLocalItem(db, makeDraft({ title: "Draft A", labels: ["Idea"] }));
    await updateLocalItem(db, itemA.localId, { title: "Draft A v2", body: "Updated body" });

    let jobs = await getOutboxJobs(db);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].opType).toBe("CREATE_ITEM");
    expect(jobs[0].payload.title).toBe("Draft A v2");

    // 2. Offline Item B referencing #local:<A> depends on Item A's CREATE_ITEM job
    const itemB = await createLocalItem(db, makeDraft({ title: "Draft B", body: `See #local:${itemA.localId}`, labels: ["Tech"] }));

    jobs = await getOutboxJobs(db);
    const jobA = jobs.find((j) => j.entityLocalId === itemA.localId)!;
    const jobB = jobs.find((j) => j.entityLocalId === itemB.localId)!;
    expect(jobB.dependsOnId).toBe(jobA.id);

    // 3. Simulate a synced item receiving multiple edits -> coalesced into 1 UPDATE_ITEM with field:<id> dirty key
    const baseSnap = {
      title: "Original",
      body: "Body 0",
      state: "OPEN",
      labels: ["Idea"],
      fields: { F_STATUS: "Todo" },
    };
    await db.execBatch(
      ["items"],
      [
        {
          sql: `INSERT INTO items (
            local_id, project_item_id, issue_id, issue_number, title, body,
            labels_json, labels_text, fields_json, fields_text,
            remote_updated_at, local_updated_at, base_snapshot_json, dirty_fields_json, sync_status
          ) VALUES (
            'PVTI_1', 'PVTI_1', 'I_1', 10, 'Original', 'Body 0',
            '["Idea"]', 'Idea', '{"F_STATUS":"Todo"}', 'Todo',
            '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', ?, '[]', 'synced'
          )`,
          params: [JSON.stringify(baseSnap)],
        },
      ],
    );

    await updateLocalItem(db, "PVTI_1", { title: "Edited 1" });
    await updateLocalItem(db, "PVTI_1", { body: "Edited Body", fields: { F_STATUS: "Done" } });
    const updateJobs = (await getOutboxJobs(db)).filter((j) => j.entityLocalId === "PVTI_1");
    expect(updateJobs).toHaveLength(1);
    expect(updateJobs[0].opType).toBe("UPDATE_ITEM");
    expect(updateJobs[0].payload.dirtyFields).toEqual(expect.arrayContaining(["title", "body", fieldKey("F_STATUS")]));

    // 4. Editing while UPDATE_ITEM is in_flight queues a second dependent job
    await db.execBatch(["outbox"], [{ sql: "UPDATE outbox SET status = 'in_flight' WHERE id = ?", params: [updateJobs[0].id] }]);
    await updateLocalItem(db, "PVTI_1", { title: "Edited 2 while pushing" });

    const chainedJobs = (await getOutboxJobs(db)).filter((j) => j.entityLocalId === "PVTI_1");
    expect(chainedJobs).toHaveLength(2);
    expect(chainedJobs[1].status).toBe("queued");
    expect(chainedJobs[1].dependsOnId).toBe(updateJobs[0].id);

    // 5. Reverting restores base_snapshot and clears outbox rows
    const reverted = await revertItemToServerState(db, "PVTI_1");
    expect(reverted?.title).toBe("Original");
    expect(reverted?.fields.F_STATUS).toBe("Todo");
    expect(reverted?.syncStatus).toBe("synced");
    expect((await getOutboxJobs(db)).filter((j) => j.entityLocalId === "PVTI_1")).toHaveLength(0);
  });

  it("notifies tableChanges$, vacuums, and resets cleanly", async () => {
    db = createNodeSqliteDb();
    const changePromise = firstValueFrom(db.tableChanges$);
    await createLocalItem(db, makeDraft({ title: "Reactive Item", labels: ["Idea"] }));
    expect(await changePromise).toContain("items");

    await db.vacuum();
    await db.resetDatabase();
    const afterReset = await db.query<{ c: number }>("SELECT COUNT(*) AS c FROM items");
    expect(afterReset[0].c).toBe(0);
  });

  it("gates standalone reads behind active write transactions so uncommitted rows never leak", async () => {
    db = createNodeSqliteDb();
    let releaseTx!: () => void;
    const txGate = new Promise<void>((r) => {
      releaseTx = r;
    });

    const txPromise = db.transaction(["sync_meta"], async (tx) => {
      await tx.exec("INSERT INTO sync_meta (key, value) VALUES ('k', 'uncommitted')");
      await txGate;
      throw new Error("force rollback");
    });

    const readPromise = db.query<{ value: string }>("SELECT value FROM sync_meta WHERE key = 'k'");
    releaseTx();
    await expect(txPromise).rejects.toThrow("force rollback");
    expect(await readPromise).toEqual([]);
  });
});

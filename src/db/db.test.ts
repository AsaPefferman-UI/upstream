import { firstValueFrom, skip } from "rxjs";
import { afterEach, describe, expect, it } from "vitest";
import { classifyInputToDraft, createEmptyDraft } from "../domain/categories";
import { normalizeUrlForDedup, rewriteLocalRef, rewriteOpfsMediaUrl } from "../domain/text";
import { liveQuery$ } from "./live-query";
import { createLocalItem, revertItemToServerState, updateLocalItem } from "./mutations";
import { createNodeSqliteDb } from "./node-db";
import type { DatabasePort } from "./port";
import { findPotentialDuplicates, getBacklinks, getOutboxJobs, queryItemList, queryViewCounts, searchItemsFts } from "./queries";

describe("Domain & SQLite Local Layer", () => {
  let db: DatabasePort;

  afterEach(async () => {
    if (db) await db.close();
  });

  it("classifies URL, DOI, UROP, and plain note inputs into category drafts", () => {
    const paper = classifyInputToDraft("https://doi.org/10.1145/3706598.3713924");
    expect(paper.category).toBe("Paper");
    expect(paper.labels).toEqual(["Paper"]);
    expect(paper.doi).toBe("https://doi.org/10.1145/3706598.3713924");

    const tech = classifyInputToDraft("https://cactuscompute.com/");
    expect(tech.category).toBe("Tech");
    expect(tech.link).toBe("https://cactuscompute.com/");

    const urop = classifyInputToDraft("UROP tactile controller prototype");
    expect(urop.category).toBe("UROP");
    expect(urop.labels).toEqual(["UROP", "Idea"]);
    expect(urop.size).toBe("M");

    const idea = classifyInputToDraft("Sketch-driven shader compiler");
    expect(idea.category).toBe("Idea");
    expect(idea.title).toBe("Sketch-driven shader compiler");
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

  it("supports FTS5 multi-word prefix search, dedup matching, facets, and bidirectional backlinks", async () => {
    db = createNodeSqliteDb();

    const draft1 = createEmptyDraft("Paper");
    draft1.title = "AI-Instruments: Embodying Prompts as Instruments";
    draft1.body = "CHI 2025 paper about embodied prompt instruments.";
    draft1.doi = "https://doi.org/10.1145/3706598.3713924";
    draft1.published_on = "2025-04-25";
    const paper = await createLocalItem(db, draft1);

    const draft2 = createEmptyDraft("UROP");
    draft2.title = "A fictional device to steer AI models in realtime";
    draft2.body = `Tactile controller extending #local:${paper.localId} with https://cactuscompute.com/`;
    draft2.domains = ["Art", "GenAI"];
    const urop = await createLocalItem(db, draft2);

    // Multi-word prefix search via FTS5
    const hits = await searchItemsFts(db, "fict dev", 10);
    expect(hits.map((h) => h.localId)).toEqual([urop.localId]);

    // Dedup detects canonical DOI variants AND body URLs
    const doiDup = await findPotentialDuplicates(db, { doi: "https://dl.acm.org/doi/10.1145/3706598.3713924" });
    expect(doiDup.exact.map((i) => i.localId)).toEqual([paper.localId]);

    const bodyUrlDup = await findPotentialDuplicates(db, { url: "https://www.cactuscompute.com?utm_medium=share" });
    expect(bodyUrlDup.exact.map((i) => i.localId)).toEqual([urop.localId]);

    // Bidirectional backlinks across offline local IDs
    const paperLinks = await getBacklinks(db, paper);
    expect(paperLinks.incoming.map((i) => i.localId)).toEqual([urop.localId]);
    const uropLinks = await getBacklinks(db, urop);
    expect(uropLinks.outgoing.map((i) => i.localId)).toEqual([paper.localId]);

    // Facet view counts & filtered list
    const counts = await queryViewCounts(db, ["ALL", "Paper", "UROP", "Idea"]);
    expect(counts).toEqual({ ALL: 2, Paper: 1, UROP: 1, Idea: 1 });

    const list = await queryItemList(db, { viewLabel: "UROP", statusFilter: "ALL", limit: 60 });
    expect(list.totalCount).toBe(1);
    expect(list.items[0].outgoingCount).toBe(1);
  });

  it("coalesces outbox edits, chains in-flight updates, wires offline dependencies, and supports revert", async () => {
    db = createNodeSqliteDb();

    // Pre-seed labels so only CREATE_ITEM jobs are generated for known labels
    await db.execBatch(
      ["labels"],
      [
        { sql: "INSERT INTO labels (id, name, color, description) VALUES ('LA_1', 'Idea', 'aaaaaa', '')" },
        { sql: "INSERT INTO labels (id, name, color, description) VALUES ('LA_2', 'Tech', 'bbbbbb', '')" },
      ],
    );

    // 1. Editing a pending_create coalesces into the single CREATE_ITEM job
    const draftA = createEmptyDraft("Idea");
    draftA.title = "Draft A";
    const itemA = await createLocalItem(db, draftA);
    await updateLocalItem(db, itemA.localId, { title: "Draft A v2", body: "Updated body" });

    let jobs = await getOutboxJobs(db);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].opType).toBe("CREATE_ITEM");
    expect(jobs[0].payload.title).toBe("Draft A v2");

    // 2. Offline Item B referencing #local:<A> depends on Item A's CREATE_ITEM job
    const draftB = createEmptyDraft("Tech");
    draftB.title = "Draft B";
    draftB.body = `See #local:${itemA.localId}`;
    const itemB = await createLocalItem(db, draftB);

    jobs = await getOutboxJobs(db);
    const jobA = jobs.find((j) => j.entityLocalId === itemA.localId)!;
    const jobB = jobs.find((j) => j.entityLocalId === itemB.localId)!;
    expect(jobB.dependsOnId).toBe(jobA.id);

    // 3. Simulate a synced item receiving multiple edits -> coalesced into 1 UPDATE_ITEM
    await db.execBatch(
      ["items"],
      [
        {
          sql: `INSERT INTO items (
            local_id, project_item_id, issue_id, issue_number, title, body, status,
            labels_json, labels_text, domains_json, domains_text,
            remote_updated_at, local_updated_at, base_snapshot_json, dirty_fields_json, sync_status
          ) VALUES (
            'PVTI_1', 'PVTI_1', 'I_1', 10, 'Original', 'Body 0', 'Reference',
            '["Idea"]', 'Idea', '[]', '',
            '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', ?, '[]', 'synced'
          )`,
          params: [
            JSON.stringify({
              title: "Original",
              body: "Body 0",
              state: "OPEN",
              labels: ["Idea"],
              status: "Reference",
              size: "",
              domains: [],
              mission: null,
              creative: null,
              doi: "",
              published_on: "",
              link: "",
            }),
          ],
        },
      ],
    );

    await updateLocalItem(db, "PVTI_1", { title: "Edited 1" });
    await updateLocalItem(db, "PVTI_1", { body: "Edited Body", status: "Done" });
    const updateJobs = (await getOutboxJobs(db)).filter((j) => j.entityLocalId === "PVTI_1");
    expect(updateJobs).toHaveLength(1);
    expect(updateJobs[0].opType).toBe("UPDATE_ITEM");
    expect(updateJobs[0].payload.dirtyFields).toEqual(expect.arrayContaining(["title", "body", "status"]));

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
    expect(reverted?.syncStatus).toBe("synced");
    expect((await getOutboxJobs(db)).filter((j) => j.entityLocalId === "PVTI_1")).toHaveLength(0);
  });

  it("streams table updates through RxJS liveQuery$", async () => {
    db = createNodeSqliteDb();
    const count$ = liveQuery$<{ c: number }>(db, ["items"], "SELECT COUNT(*) AS c FROM items");
    const initial = await firstValueFrom(count$);
    expect(initial[0].c).toBe(0);

    const nextPromise = firstValueFrom(count$.pipe(skip(1)));
    await createLocalItem(db, { ...createEmptyDraft("Idea"), title: "Reactive Item" });
    const updated = await nextPromise;
    expect(updated[0].c).toBe(1);
  });
});

import { describe, expect, it } from "vitest";
import { createLocalComment, getCommentsForItem } from "../db/comments";
import { createLocalItem, updateLocalItem } from "../db/mutations";
import { createNodeSqliteDb } from "../db/node-db";
import { getItemByLocalId, getLabels, getProjectFields, getProjectViews } from "../db/queries";
import { createGitHubClient } from "../github/client";
import { validateBootstrapPermissions } from "../github/mapper";
import { createMemoryMediaStore } from "../media/opfs-store";
import { createSyncEngine } from "./engine";

const RUN_LIVE = process.env.RUN_LIVE_DEV === "1";

describe.skipIf(!RUN_LIVE)("Live Integration against paper-db-dev Project #9 (opt-in)", () => {
  it("verifies dynamic bootstrap, visible view fields, cold sync, offline cross-ref create, update/clear, warm delta, and cleanup", async () => {
    const token = process.env.GITHUB_API_KEY || "";
    const owner = process.env.GITHUB_OWNER || "";
    const repo = process.env.GITHUB_REPO || "";
    const projectNumber = Number(process.env.GITHUB_PROJECT_ID || 0);

    // Hard guardrail: NEVER touch production paper-db / Project #7!
    expect(repo).toBe("paper-db-dev");
    expect(projectNumber).toBe(9);
    expect(token.length).toBeGreaterThan(10);

    const db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const client = createGitHubClient({ token, owner, repo, projectNumber });
    let online = true;
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => client, isNavigatorOnline: () => online });

    const createdIssueIds: string[] = [];
    const createdProjectItemIds: string[] = [];
    let projectId = "";

    try {
      const boot = await client.bootstrap();
      const perms = validateBootstrapPermissions(boot);
      expect(perms.ok).toBe(true);
      expect(boot.project).not.toBeNull();
      projectId = boot.project!.id;

      await engine.start();
      const labels = await getLabels(db);
      const fields = await getProjectFields(db);
      const views = await getProjectViews(db);
      expect(labels.length).toBeGreaterThanOrEqual(14);
      expect(fields.length).toBeGreaterThan(5);
      expect(views.length).toBeGreaterThan(3);
      expect(views.some((v) => v.visibleFieldIds.length > 0)).toBe(true);

      const fieldId = (name: string) => {
        const f = fields.find((x) => x.name.trim().toLowerCase() === name.toLowerCase());
        if (!f) throw new Error(`Missing field on dev project: ${name}`);
        return f.id;
      };

      const statusId = fieldId("Status");
      const sizeId = fieldId("Size");
      const domainsId = fieldId("Domains");
      const missionId = fieldId("Mission");
      const creativeId = fieldId("Creative");
      const doiId = fieldId("DOI");
      const pubId = fieldId("Published on");

      // Queue two linked items offline using purely dynamic field IDs
      online = false;
      engine.handleOffline();

      const local1 = await createLocalItem(db, {
        title: "[Live Test] Tactile AI Controller",
        body: "Testing dynamic generic CREATE_ITEM with multi-select and numeric fields.",
        state: "OPEN",
        labels: ["UROP", "Idea"],
        fields: {
          [statusId]: "Todo",
          [sizeId]: "M",
          [domainsId]: ["Art", "GenAI"],
          [missionId]: 4,
          [creativeId]: 5,
        },
      });

      const local2 = await createLocalItem(db, {
        title: "[Live Test] Follow-up Paper",
        body: `References offline parent #local:${local1.localId} cleanly.`,
        state: "OPEN",
        labels: ["Paper"],
        fields: {
          [statusId]: "Reference",
          [doiId]: "https://doi.org/10.1145/3706598.3713924",
          [pubId]: "2025-04-25",
        },
      });

      // Go online -> drains both in topological order
      online = true;
      await engine.handleReconnect();

      const synced1 = await getItemByLocalId(db, local1.localId);
      const synced2 = await getItemByLocalId(db, local2.localId);
      expect(synced1?.syncStatus).toBe("synced");
      expect(synced1?.issueId).toBeTruthy();
      expect(synced1?.projectItemId).toBeTruthy();
      expect(synced1?.fullDatabaseId).toBeTruthy();

      expect(synced2?.syncStatus).toBe("synced");
      expect(synced2?.issueId).toBeTruthy();
      expect(synced2?.projectItemId).toBeTruthy();
      expect(synced2?.body).toContain(`#${synced1!.issueNumber}`);

      createdIssueIds.push(synced1!.issueId!, synced2!.issueId!);
      createdProjectItemIds.push(synced1!.projectItemId!, synced2!.projectItemId!);

      // Update item 1 (edit title + status + clear Size field dynamically)
      await updateLocalItem(db, local1.localId, {
        title: "[Live Test] Updated Controller",
        fields: {
          [statusId]: "Done",
          [domainsId]: ["Art", "GenAI"],
          [missionId]: 4,
          [creativeId]: 5,
        },
      });
      await engine.syncNow();

      const fresh = await client.fetchSingleProjectItem(synced1!.projectItemId!);
      expect(fresh.item?.snapshot.title).toBe("[Live Test] Updated Controller");
      expect(fresh.item?.snapshot.fields[statusId]).toBe("Done");
      expect(fresh.item?.snapshot.fields[sizeId]).toBeUndefined();
      expect((fresh.item?.snapshot.fields[domainsId] as string[]).sort()).toEqual(["Art", "GenAI"]);
      expect(fresh.item?.snapshot.fields[missionId]).toBe(4);
      expect(fresh.item?.snapshot.fields[creativeId]).toBe(5);

      // Post an offline comment on item 1, reconnect, and verify lazy SWR comment sync roundtrip
      expect((await getItemByLocalId(db, local2.localId))?.issueNumber).toBe(synced2!.issueNumber);
      online = false;
      engine.handleOffline();
      const pendingReply = await createLocalComment(db, local1.localId, "Live dev test comment referencing #local:" + local2.localId);
      expect(pendingReply.syncStatus).toBe("pending_create");

      online = true;
      await engine.handleReconnect();
      const afterPushComments = await getCommentsForItem(db, local1.localId);
      expect(afterPushComments).toHaveLength(1);
      expect(afterPushComments[0].syncStatus).toBe("synced");
      expect(afterPushComments[0].body).toContain(`#${synced2!.issueNumber}`);

      const swrRes = await engine.ensureCommentsFresh(local1.localId, { force: true });
      expect(swrRes?.fetched).toBe(true);
      expect(swrRes?.totalCount).toBe(1);

      // Warm delta sync succeeds with zero pending outgoing
      await engine.syncNow();
      expect(engine.getStatus().outgoing.total).toBe(0);
      expect(engine.getStatus().phase).toBe("idle");
    } finally {
      for (const itemId of createdProjectItemIds) {
        await client.deleteProjectItem?.(projectId, itemId).catch(() => undefined);
      }
      for (const issueId of createdIssueIds) {
        await client.deleteIssue?.(issueId).catch(() => undefined);
      }
      engine.dispose();
      await db.close();
    }
  }, 45_000);
});

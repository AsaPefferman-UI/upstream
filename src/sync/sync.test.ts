import { afterEach, describe, expect, it } from "vitest";
import { createLocalItem, resolveItemConflict, retryFailedItem, revertItemToServerState, updateLocalItem } from "../db/mutations";
import { createNodeSqliteDb } from "../db/node-db";
import type { DatabasePort } from "../db/port";
import { getItemByLocalId, getOutboxJobs } from "../db/queries";
import { createEmptyDraft } from "../domain/categories";
import type { ItemSnapshot, LabelRecord, ProjectFieldRecord, ProjectViewRecord } from "../domain/item";
import { GitHubApiError, type BootstrapData, type GitHubGateway, type RemoteMappedItem } from "../github/types";
import { createMemoryMediaStore } from "../media/opfs-store";
import { saveLocalMedia } from "../media/resolver";
import { createSyncEngine } from "./engine";
import { threeWayMerge } from "./merge";
import { drainOutbox } from "./outbox";
import { formatWarmDeltaQuery } from "./pull";

interface FakeGitHubState {
  items: RemoteMappedItem[];
  labels: LabelRecord[];
  fields: ProjectFieldRecord[];
  views: ProjectViewRecord[];
  uploadedMedia: Map<string, string>;
  nextIssueNumber: number;
  calls: string[];
  failOnceOn?: string;
  permanentFailOn?: string;
}

function createFakeGitHub(initialItems: RemoteMappedItem[] = []): { gateway: GitHubGateway; state: FakeGitHubState } {
  const state: FakeGitHubState = {
    items: structuredClone(initialItems),
    labels: [
      { id: "LA_Idea", name: "Idea", color: "ffffff", description: "" },
      { id: "LA_UROP", name: "UROP", color: "ffffff", description: "" },
      { id: "LA_Tech", name: "Tech", color: "ffffff", description: "" },
      { id: "LA_Paper", name: "Paper", color: "ffffff", description: "" },
      { id: "LA_Research", name: "Research", color: "ffffff", description: "" },
    ],
    fields: [
      {
        id: "F_STATUS",
        name: "Status",
        dataType: "SINGLE_SELECT",
        options: [
          { id: "OPT_TODO", name: "Todo" },
          { id: "OPT_REF", name: "Reference" },
          { id: "OPT_DONE", name: "Done" },
        ],
      },
      {
        id: "F_SIZE",
        name: "Size",
        dataType: "SINGLE_SELECT",
        options: [
          { id: "OPT_S", name: "S" },
          { id: "OPT_M", name: "M" },
          { id: "OPT_L", name: "L" },
        ],
      },
      {
        id: "F_DOMAINS",
        name: "Domains",
        dataType: "MULTI_SELECT",
        options: [
          { id: "DOM_ART", name: "Art" },
          { id: "DOM_AI", name: "GenAI" },
          { id: "DOM_FAB", name: "Fab" },
        ],
      },
      { id: "F_MISSION", name: "Mission", dataType: "NUMBER", options: [] },
      { id: "F_CREATIVE", name: "Creative", dataType: "NUMBER", options: [] },
      { id: "F_LINK", name: "Link", dataType: "TEXT", options: [] },
      { id: "F_DOI", name: "DOI", dataType: "TEXT", options: [] },
      { id: "F_PUB", name: "Published on", dataType: "TEXT", options: [] },
    ],
    views: [
      { id: "V_1", number: 1, name: "Kanban", layout: "BOARD_LAYOUT", filter: "" },
      { id: "V_2", number: 2, name: " Research", layout: "TABLE_LAYOUT", filter: "label:Research" },
      { id: "V_3", number: 3, name: "UROP", layout: "TABLE_LAYOUT", filter: "label:UROP" },
    ],
    uploadedMedia: new Map(),
    nextIssueNumber: 500,
    calls: [],
  };

  function maybeFail(op: string): void {
    if (state.failOnceOn === op) {
      state.failOnceOn = undefined;
      throw new GitHubApiError(`Simulated transient failure on ${op}`, { status: 503, transient: true });
    }
    if (state.permanentFailOn === op) {
      throw new GitHubApiError(`Simulated permanent 422 on ${op}`, { status: 422, transient: false });
    }
  }

  const gateway: GitHubGateway = {
    config: { token: "test-token", owner: "chuanqisun", repo: "paper-db-dev", projectNumber: 9 },

    async bootstrap(): Promise<BootstrapData> {
      state.calls.push("bootstrap");
      maybeFail("bootstrap");
      return {
        viewer: { id: "U_1", login: "chuanqisun", name: "Sun" },
        rateLimit: { cost: 1, remaining: 4999, resetAt: "2026-12-12T04:00:00Z" },
        oauthScopes: "project, repo",
        repository: {
          id: "REPO_DEV",
          name: "paper-db-dev",
          nameWithOwner: "chuanqisun/paper-db-dev",
          url: "https://github.com/chuanqisun/paper-db-dev",
          isPrivate: true,
          isArchived: false,
          hasIssuesEnabled: true,
          viewerPermission: "ADMIN",
          defaultBranch: "main",
          labels: [...state.labels],
        },
        project: {
          id: "PROJ_9",
          number: 9,
          title: "Kanban [DEV]",
          url: "https://github.com/users/chuanqisun/projects/9",
          public: false,
          closed: false,
          viewerCanUpdate: true,
          totalItems: state.items.length,
          fields: [...state.fields],
          views: [...state.views],
        },
      };
    },

    async fetchColdItemsPage(after) {
      state.calls.push(`cold:${after ?? "0"}`);
      const pageSize = 2;
      const start = after ? Number(after) : 0;
      const slice = state.items.slice(start, start + pageSize);
      const next = start + pageSize;
      return {
        items: structuredClone(slice),
        totalCount: state.items.length,
        hasNextPage: next < state.items.length,
        endCursor: next < state.items.length ? String(next) : null,
        rateLimit: { cost: 2, remaining: 4990, resetAt: "2026-12-12T04:00:00Z" },
      };
    },

    async fetchWarmDeltaPage(deltaQuery, _after) {
      state.calls.push(`warm:${deltaQuery}`);
      return {
        allTotalCount: state.items.length,
        items: structuredClone(state.items),
        hasNextPage: false,
        endCursor: null,
        rateLimit: { cost: 1, remaining: 4989, resetAt: "2026-12-12T04:00:00Z" },
      };
    },

    async fetchProjectItemIdsPage() {
      state.calls.push("ids");
      return {
        ids: state.items.map((i) => i.projectItemId),
        hasNextPage: false,
        endCursor: null,
        rateLimit: { cost: 1, remaining: 4988, resetAt: "2026-12-12T04:00:00Z" },
      };
    },

    async fetchSingleProjectItem(projectItemId) {
      state.calls.push(`single:${projectItemId}`);
      maybeFail("fetchSingleProjectItem");
      const found = state.items.find((i) => i.projectItemId === projectItemId) ?? null;
      return {
        item: found ? structuredClone(found) : null,
        rateLimit: { cost: 1, remaining: 4987, resetAt: "2026-12-12T04:00:00Z" },
      };
    },

    async fetchRecentRepoIssues() {
      state.calls.push("recentIssues");
      return [];
    },

    async createLabel(input) {
      state.calls.push(`createLabel:${input.name}`);
      maybeFail("createLabel");
      const created: LabelRecord = { id: `LA_${input.name}`, name: input.name, color: input.color, description: input.description ?? "" };
      state.labels.push(created);
      return created;
    },

    async createIssue(input) {
      state.calls.push(`createIssue:${input.title}`);
      maybeFail("createIssue");
      const num = state.nextIssueNumber++;
      const issueId = `I_${num}`;
      const labelNames = input.labelIds.map((id) => state.labels.find((l) => l.id === id)?.name).filter((n): n is string => Boolean(n));
      const now = new Date().toISOString();
      state.items.unshift({
        projectItemId: `UNATTACHED_${num}`,
        fullDatabaseId: null,
        issueId,
        issueNumber: num,
        itemType: "ISSUE",
        isArchived: false,
        url: `https://github.com/chuanqisun/paper-db-dev/issues/${num}`,
        remoteUpdatedAt: now,
        snapshot: {
          title: input.title,
          body: input.body,
          state: "OPEN",
          labels: labelNames,
          status: "Reference",
          size: "",
          domains: [],
          mission: null,
          creative: null,
          doi: "",
          published_on: "",
          link: "",
        },
      });
      return { issueId, issueNumber: num, url: `https://github.com/chuanqisun/paper-db-dev/issues/${num}`, updatedAt: now };
    },

    async addProjectItem(input) {
      state.calls.push(`addProjectItem:${input.contentId}`);
      maybeFail("addProjectItem");
      const item = state.items.find((i) => i.issueId === input.contentId)!;
      item.projectItemId = `PVTI_${item.issueNumber}`;
      item.fullDatabaseId = String(10000 + (item.issueNumber ?? 0));
      item.remoteUpdatedAt = new Date().toISOString();
      return { projectItemId: item.projectItemId, fullDatabaseId: item.fullDatabaseId, updatedAt: item.remoteUpdatedAt };
    },

    async updateIssue(input) {
      state.calls.push(`updateIssue:${input.id}`);
      maybeFail("updateIssue");
      const item = state.items.find((i) => i.issueId === input.id)!;
      if (input.title !== undefined) item.snapshot.title = input.title;
      if (input.body !== undefined) item.snapshot.body = input.body;
      if (input.state !== undefined) item.snapshot.state = input.state;
      if (input.labelIds !== undefined) {
        item.snapshot.labels = input.labelIds.map((id) => state.labels.find((l) => l.id === id)?.name).filter((n): n is string => Boolean(n));
      }
      item.remoteUpdatedAt = new Date().toISOString();
      return { updatedAt: item.remoteUpdatedAt };
    },

    async batchUpdateItemFields(_projectId, itemId, ops) {
      state.calls.push(`batchUpdate:${itemId}:${ops.length}`);
      maybeFail("batchUpdateItemFields");
      const item = state.items.find((i) => i.projectItemId === itemId)!;
      for (const op of ops) {
        const field = state.fields.find((f) => f.id === op.fieldId);
        if (!field) continue;
        if (op.kind === "clear") {
          if (field.name === "Status") item.snapshot.status = "";
          if (field.name === "Size") item.snapshot.size = "";
          if (field.name === "Domains") item.snapshot.domains = [];
          if (field.name === "Mission") item.snapshot.mission = null;
          if (field.name === "Creative") item.snapshot.creative = null;
          if (field.name === "Link") item.snapshot.link = "";
          if (field.name === "DOI") item.snapshot.doi = "";
          if (field.name === "Published on") item.snapshot.published_on = "";
        } else {
          if (field.name === "Status" && "singleSelectOptionId" in op.value) {
            item.snapshot.status = field.options.find((o) => o.id === (op.value as { singleSelectOptionId: string }).singleSelectOptionId)?.name || "";
          }
          if (field.name === "Size" && "singleSelectOptionId" in op.value) {
            item.snapshot.size = field.options.find((o) => o.id === (op.value as { singleSelectOptionId: string }).singleSelectOptionId)?.name || "";
          }
          if (field.name === "Domains" && "multiSelectOptionIds" in op.value) {
            const ids = (op.value as { multiSelectOptionIds: string[] }).multiSelectOptionIds;
            item.snapshot.domains = ids.map((id) => field.options.find((o) => o.id === id)?.name || "").filter(Boolean);
          }
          if (field.name === "Mission" && "number" in op.value) item.snapshot.mission = op.value.number;
          if (field.name === "Creative" && "number" in op.value) item.snapshot.creative = op.value.number;
          if (field.name === "Link" && "text" in op.value) item.snapshot.link = op.value.text;
          if (field.name === "DOI" && "text" in op.value) item.snapshot.doi = op.value.text;
          if (field.name === "Published on" && "text" in op.value) item.snapshot.published_on = op.value.text;
        }
      }
      item.remoteUpdatedAt = new Date().toISOString();
      return { updatedAt: item.remoteUpdatedAt };
    },

    async uploadMediaAsset(input) {
      state.calls.push(`uploadMedia:${input.repoPath}`);
      maybeFail("uploadMediaAsset");
      state.uploadedMedia.set(input.repoPath, input.base64Content);
      return { remoteUrl: `https://github.com/chuanqisun/paper-db-dev/blob/${input.branch}/${input.repoPath}?raw=true` };
    },

    async downloadRawMediaAsset() {
      return new Uint8Array([1, 2, 3]);
    },
  };

  return { gateway, state };
}

function makeRemoteItem(id: number, overrides: Partial<ItemSnapshot> = {}): RemoteMappedItem {
  return {
    projectItemId: `PVTI_${id}`,
    fullDatabaseId: String(9000 + id),
    issueId: `I_${id}`,
    issueNumber: id,
    itemType: "ISSUE",
    isArchived: false,
    url: `https://github.com/chuanqisun/paper-db-dev/issues/${id}`,
    remoteUpdatedAt: "2026-12-10T12:00:00Z",
    snapshot: {
      title: `Item ${id}`,
      body: `Body for item ${id}`,
      state: "OPEN",
      labels: ["Idea"],
      status: "Reference",
      size: "",
      domains: ["Art"],
      mission: null,
      creative: null,
      doi: "",
      published_on: "",
      link: "",
      ...overrides,
    },
  };
}

describe("3-Way Field Merge", () => {
  const base: ItemSnapshot = {
    title: "Base Title",
    body: "Base Body",
    state: "OPEN",
    labels: ["Idea", "UROP"],
    status: "Reference",
    size: "M",
    domains: ["Art"],
    mission: 3,
    creative: 4,
    doi: "",
    published_on: "",
    link: "",
  };

  it("silently auto-merges disjoint scalar edits and 3-way set-unions labels and domains", () => {
    const local: ItemSnapshot = {
      ...base,
      body: "Local richer notes",
      labels: ["Idea", "UROP", "MAS.S61"],
      domains: ["Art", "Fab"],
    };
    const remote: ItemSnapshot = {
      ...base,
      status: "Done",
      labels: ["Idea", "UROP", "Research"],
      domains: ["Art", "GenAI"],
    };

    const res = threeWayMerge(base, local, remote, ["body", "labels", "domains"]);
    expect(res.conflicts).toHaveLength(0);
    expect(res.merged.status).toBe("Done");
    expect(res.merged.body).toBe("Local richer notes");
    expect(res.merged.labels.sort()).toEqual(["Idea", "MAS.S61", "Research", "UROP"]);
    expect(res.merged.domains.sort()).toEqual(["Art", "Fab", "GenAI"]);
    expect(res.fieldsToPush).toEqual(["body", "labels", "domains"]);
  });

  it("flags conflict only on colliding scalar/text fields while auto-applying non-conflicting fields", () => {
    const local: ItemSnapshot = { ...base, title: "Local Title" };
    const remote: ItemSnapshot = { ...base, title: "Remote Title", status: "Done" };

    const res = threeWayMerge(base, local, remote, ["title"]);
    expect(res.conflicts).toHaveLength(1);
    expect(res.conflicts[0].field).toBe("title");
    expect(res.merged.title).toBe("Local Title");
    expect(res.merged.status).toBe("Done");
  });

  it("formats warm delta queries strictly as YYYY-MM-DD with 24h overlap", () => {
    expect(formatWarmDeltaQuery("2026-12-12T03:00:00Z")).toBe("updated:>=2026-12-11");
  });
});

describe("Sync Engine (Pull, Outbox Checkpoints, Cross-Refs, Media, Conflicts & Offline)", () => {
  let db: DatabasePort;

  afterEach(async () => {
    if (db) await db.close();
  });

  it("streams cold sync pages, uses warm delta on subsequent sync, and prunes deletions only when count shrinks", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([makeRemoteItem(418), makeRemoteItem(417), makeRemoteItem(416)]);
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });

    await engine.start();
    // Cold sync paginated 2 items + 1 item
    expect(state.calls).toContain("cold:0");
    expect(state.calls).toContain("cold:2");
    expect(await getItemByLocalId(db, "PVTI_417")).not.toBeNull();

    // Subsequent sync uses warm delta and skips ID sweep when count unchanged
    state.calls.length = 0;
    await engine.syncNow();
    expect(state.calls.some((c) => c.startsWith("warm:updated:>="))).toBe(true);
    expect(state.calls).not.toContain("ids");

    // Delete item #416 remotely -> warm delta sees totalCount 2 < 3 -> triggers ID sweep and prunes locally!
    state.items = state.items.filter((i) => i.issueNumber !== 416);
    state.calls.length = 0;
    await engine.syncNow();
    expect(state.calls).toContain("ids");
    expect(await getItemByLocalId(db, "PVTI_416")).toBeNull();
    engine.dispose();
  });

  it("checkpoints CREATE_ITEM across mid-pipeline failure without creating duplicate issues", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([]);
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });
    await engine.start();

    const draft = createEmptyDraft("UROP");
    draft.title = "Checkpointed Item";
    draft.domains = ["Art", "GenAI"];
    draft.mission = 5;
    const local = await createLocalItem(db, draft);

    // Fail right after createIssue succeeds, during addProjectItem!
    state.failOnceOn = "addProjectItem";
    const firstDrain = await drainOutbox(db, gateway, media);
    expect(firstDrain.pushed).toBe(0);

    // Outbox must hold checkpoint at ISSUE_CREATED with the created issueNumber
    const midJobs = await getOutboxJobs(db);
    expect(midJobs).toHaveLength(1);
    expect(midJobs[0].step).toBe("ISSUE_CREATED");
    expect(midJobs[0].checkpoint.issueNumber).toBe(500);

    // Clear retry delay and drain again -> must resume at ISSUE_CREATED without a second createIssue!
    await db.execBatch(["outbox"], [{ sql: "UPDATE outbox SET next_retry_at = NULL" }]);
    const secondDrain = await drainOutbox(db, gateway, media);
    expect(secondDrain.pushed).toBe(1);

    const createCalls = state.calls.filter((c) => c.startsWith("createIssue:"));
    expect(createCalls).toHaveLength(1);

    const finalItem = await getItemByLocalId(db, local.localId);
    expect(finalItem?.syncStatus).toBe("synced");
    expect(finalItem?.issueNumber).toBe(500);
    expect(finalItem?.projectItemId).toBe("PVTI_500");
    engine.dispose();
  });

  it("rewrites offline #local:<uuid> cross-refs and uploads opfs:// media before creating GitHub issues", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([]);
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });
    await engine.start();

    await engine.setOfflineSimulation(true);

    // Save a binary screenshot in OPFS (zero base64 in markdown!)
    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const asset = await saveLocalMedia(db, media, bytes, "image/png", new Date("2026-12-12T00:00:00Z"));

    const draftA = createEmptyDraft("Idea");
    draftA.title = "Offline Parent";
    draftA.body = `Screenshot:\n![shot](opfs://${asset.filename})`;
    const itemA = await createLocalItem(db, draftA);

    const draftB = createEmptyDraft("Tech");
    draftB.title = "Offline Child";
    draftB.body = `Extends #local:${itemA.localId}`;
    const itemB = await createLocalItem(db, draftB);

    // Go online -> pulls then pushes in dependency order!
    await engine.setOfflineSimulation(false);

    expect(state.uploadedMedia.size).toBe(1);
    const remoteA = state.items.find((i) => i.snapshot.title === "Offline Parent")!;
    const remoteB = state.items.find((i) => i.snapshot.title === "Offline Child")!;

    expect(remoteA.snapshot.body).toContain("https://github.com/chuanqisun/paper-db-dev/blob/main/assets/2026/12/");
    expect(remoteA.snapshot.body).not.toContain("opfs://");
    expect(remoteA.snapshot.body).not.toContain("data:image");

    expect(remoteB.snapshot.body).toBe(`Extends #${remoteA.issueNumber}`);

    const localB = await getItemByLocalId(db, itemB.localId);
    expect(localB?.body).toBe(`Extends #${remoteA.issueNumber}`);
    expect(localB?.syncStatus).toBe("synced");
    engine.dispose();
  });

  it("isolates conflicts per item, allows other items to drain, and resolves via Keep Mine / Take GitHub's / Manual Merge", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([makeRemoteItem(10, { title: "Alpha" }), makeRemoteItem(11, { title: "Beta" })]);
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });
    await engine.start();

    // Pause offline so we create local edits on BOTH items
    await engine.setOfflineSimulation(true);
    await updateLocalItem(db, "PVTI_10", { title: "Alpha Local Edit" });
    await updateLocalItem(db, "PVTI_11", { title: "Beta Local Edit" });

    // Meanwhile on GitHub, someone also edited Item 10's title (collision!) AND status (non-conflicting!)
    const remote10 = state.items.find((i) => i.projectItemId === "PVTI_10")!;
    remote10.snapshot.title = "Alpha Remote Edit";
    remote10.snapshot.status = "Done";
    remote10.remoteUpdatedAt = "2026-12-12T12:00:00Z";

    // Reconnect: Pull detects conflict on #10, pauses ONLY #10, and STILL pushes #11!
    await engine.setOfflineSimulation(false);

    const local10 = await getItemByLocalId(db, "PVTI_10");
    const local11 = await getItemByLocalId(db, "PVTI_11");
    expect(local10?.syncStatus).toBe("conflict");
    expect(local10?.status).toBe("Done"); // Non-conflicting remote field auto-applied!
    expect(local10?.conflictRemote?.title).toBe("Alpha Remote Edit");
    expect(local11?.syncStatus).toBe("synced");
    expect(state.items.find((i) => i.projectItemId === "PVTI_11")?.snapshot.title).toBe("Beta Local Edit");

    // Resolve #10 via Manual Merge -> pushes merged title cleanly!
    await resolveItemConflict(db, "PVTI_10", {
      kind: "manual_merge",
      merged: { ...local10!.conflictRemote!, title: "Alpha Merged Title" },
    });
    await engine.syncNow();

    const resolved10 = await getItemByLocalId(db, "PVTI_10");
    expect(resolved10?.syncStatus).toBe("synced");
    expect(resolved10?.title).toBe("Alpha Merged Title");
    expect(state.items.find((i) => i.projectItemId === "PVTI_10")?.snapshot.title).toBe("Alpha Merged Title");
    engine.dispose();
  });

  it("surfaces permanent errors cleanly and supports both Retry and Revert to Server State", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([makeRemoteItem(20, { title: "Stable Title" })]);
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });
    await engine.start();

    state.permanentFailOn = "updateIssue";
    await updateLocalItem(db, "PVTI_20", { title: "Failing Title" });
    await engine.syncNow();

    let item = await getItemByLocalId(db, "PVTI_20");
    expect(item?.syncStatus).toBe("error");
    expect(item?.syncError).toContain("422");

    // Option A: Retry succeeds once issue is fixed
    state.permanentFailOn = undefined;
    await retryFailedItem(db, "PVTI_20");
    await engine.syncNow();
    item = await getItemByLocalId(db, "PVTI_20");
    expect(item?.syncStatus).toBe("synced");
    expect(item?.title).toBe("Failing Title");

    // Option B: Another failure -> Revert restores confirmed server state
    state.permanentFailOn = "updateIssue";
    await updateLocalItem(db, "PVTI_20", { title: "Bad Local Edit" });
    await engine.syncNow();
    expect((await getItemByLocalId(db, "PVTI_20"))?.syncStatus).toBe("error");

    const reverted = await revertItemToServerState(db, "PVTI_20");
    expect(reverted?.title).toBe("Failing Title");
    expect(reverted?.syncStatus).toBe("synced");
    engine.dispose();
  });

  it("creates ad-hoc labels before dependent items, clears unset fields on update, and handles Keep Mine & Take GitHub's", async () => {
    db = createNodeSqliteDb();
    const media = createMemoryMediaStore();
    const { gateway, state } = createFakeGitHub([makeRemoteItem(30, { title: "Conflict Base", size: "M", mission: 4 })]);
    const engine = createSyncEngine({ db, mediaStore: media, getGateway: () => gateway, isNavigatorOnline: () => true });
    await engine.start();

    // 1. Create item with an ad-hoc label not yet in repo
    const draft = createEmptyDraft("Idea");
    draft.title = "With New Label";
    draft.labels = ["Idea", "Quantum"];
    const created = await createLocalItem(db, draft);
    await engine.syncNow();

    expect(state.calls.indexOf("createLabel:Quantum")).toBeGreaterThan(-1);
    expect(state.calls.indexOf("createLabel:Quantum")).toBeLessThan(state.calls.indexOf("createIssue:With New Label"));
    const remoteCreated = state.items.find((i) => i.snapshot.title === "With New Label")!;
    expect(remoteCreated.snapshot.labels).toContain("Quantum");
    expect((await getItemByLocalId(db, created.localId))?.syncStatus).toBe("synced");

    // 2. Clearing previously set custom fields emits clear ops
    await updateLocalItem(db, "PVTI_30", { size: "", mission: null });
    await engine.syncNow();
    const remote30 = state.items.find((i) => i.projectItemId === "PVTI_30")!;
    expect(remote30.snapshot.size).toBe("");
    expect(remote30.snapshot.mission).toBeNull();

    // 3. Conflict resolved with Keep Mine
    await engine.setOfflineSimulation(true);
    await updateLocalItem(db, "PVTI_30", { title: "Local Winner" });
    remote30.snapshot.title = "Remote Loser";
    remote30.remoteUpdatedAt = "2026-12-12T15:00:00Z";
    await engine.setOfflineSimulation(false);
    expect((await getItemByLocalId(db, "PVTI_30"))?.syncStatus).toBe("conflict");

    await resolveItemConflict(db, "PVTI_30", { kind: "keep_mine" });
    await engine.syncNow();
    expect(remote30.snapshot.title).toBe("Local Winner");
    expect((await getItemByLocalId(db, "PVTI_30"))?.syncStatus).toBe("synced");

    // 4. Conflict resolved with Take GitHub's
    await engine.setOfflineSimulation(true);
    await updateLocalItem(db, "PVTI_30", { title: "Local Discarded" });
    remote30.snapshot.title = "Remote Winner";
    remote30.remoteUpdatedAt = "2026-12-12T16:00:00Z";
    await engine.setOfflineSimulation(false);
    expect((await getItemByLocalId(db, "PVTI_30"))?.syncStatus).toBe("conflict");

    await resolveItemConflict(db, "PVTI_30", { kind: "take_remote" });
    const afterTake = await getItemByLocalId(db, "PVTI_30");
    expect(afterTake?.title).toBe("Remote Winner");
    expect(afterTake?.syncStatus).toBe("synced");
    engine.dispose();
  });
});

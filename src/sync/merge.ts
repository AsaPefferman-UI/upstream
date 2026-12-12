import { extractSnapshot, isSnapshotFieldEqual, MERGEABLE_FIELDS, type ItemSnapshot, type MergeableField } from "../domain/item";

export interface FieldConflict {
  field: MergeableField;
  base: unknown;
  local: unknown;
  remote: unknown;
}

export interface ThreeWayMergeResult {
  merged: ItemSnapshot;
  fieldsToPush: MergeableField[];
  autoMergedFields: MergeableField[];
  conflicts: FieldConflict[];
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((v, i) => v === sb[i]);
}

function mergeStringSet(base: readonly string[], local: readonly string[], remote: readonly string[]): string[] {
  const baseSet = new Set(base);
  const localSet = new Set(local);
  const removedLocally = new Set(base.filter((v) => !localSet.has(v)));
  const addedLocally = local.filter((v) => !baseSet.has(v));

  const result = new Set<string>();
  for (const r of remote) {
    if (!removedLocally.has(r)) {
      result.add(r);
    }
  }
  for (const a of addedLocally) {
    result.add(a);
  }
  return [...result];
}

function assignField(target: ItemSnapshot, field: MergeableField, value: unknown): void {
  switch (field) {
    case "title":
    case "body":
    case "status":
    case "size":
    case "doi":
    case "published_on":
    case "link":
      target[field] = String(value ?? "");
      return;
    case "state":
      target.state = value === "CLOSED" ? "CLOSED" : "OPEN";
      return;
    case "mission":
    case "creative":
      target[field] = typeof value === "number" ? value : null;
      return;
    case "labels":
    case "domains":
      target[field] = Array.isArray(value) ? [...(value as string[])] : [];
      return;
  }
}

export function threeWayMerge(base: ItemSnapshot, local: ItemSnapshot, remote: ItemSnapshot, dirtyFields: readonly MergeableField[]): ThreeWayMergeResult {
  const dirty = new Set<MergeableField>(dirtyFields);
  const merged = extractSnapshot(local);
  const fieldsToPush: MergeableField[] = [];
  const autoMergedFields: MergeableField[] = [];
  const conflicts: FieldConflict[] = [];

  for (const field of MERGEABLE_FIELDS) {
    const localDirty = dirty.has(field) && !isSnapshotFieldEqual(field, local, base);
    const remoteChanged = !isSnapshotFieldEqual(field, remote, base);

    if (!localDirty) {
      if (remoteChanged) {
        assignField(merged, field, remote[field]);
        autoMergedFields.push(field);
      }
      continue;
    }

    if (!remoteChanged) {
      fieldsToPush.push(field);
      continue;
    }

    if (isSnapshotFieldEqual(field, local, remote)) {
      // Both converged to the exact same value -> resolved with zero push
      assignField(merged, field, remote[field]);
      autoMergedFields.push(field);
      continue;
    }

    // Both modified differently: set-valued fields merge cleanly via 3-way set union
    if (field === "labels" || field === "domains") {
      const combined = mergeStringSet(base[field], local[field], remote[field]);
      assignField(merged, field, combined);
      autoMergedFields.push(field);
      if (!sameStringSet(combined, remote[field])) {
        fieldsToPush.push(field);
      }
      continue;
    }

    // True scalar/text collision -> keep local value in merged and surface conflict
    conflicts.push({
      field,
      base: base[field],
      local: local[field],
      remote: remote[field],
    });
  }

  return { merged, fieldsToPush, autoMergedFields, conflicts };
}

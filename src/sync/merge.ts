import { allMergeKeys, extractSnapshot, getSnapshotValue, isSameValue, setSnapshotValue, type ItemSnapshot, type MergeableField } from "../domain/item";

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

function asStringArray(val: unknown): string[] {
  return Array.isArray(val) ? (val as string[]) : [];
}

function mergeStringSet(base: readonly string[], local: readonly string[], remote: readonly string[]): string[] {
  const baseSet = new Set(base);
  const localSet = new Set(local);
  const removedLocally = new Set(base.filter((v) => !localSet.has(v)));
  const addedLocally = local.filter((v) => !baseSet.has(v));

  const result = new Set<string>();
  for (const r of remote) {
    if (!removedLocally.has(r)) result.add(r);
  }
  for (const a of addedLocally) result.add(a);
  return [...result];
}

export function threeWayMerge(base: ItemSnapshot, local: ItemSnapshot, remote: ItemSnapshot, dirtyFields: readonly MergeableField[]): ThreeWayMergeResult {
  const dirty = new Set<MergeableField>(dirtyFields);
  const merged = extractSnapshot(local);
  const fieldsToPush: MergeableField[] = [];
  const autoMergedFields: MergeableField[] = [];
  const conflicts: FieldConflict[] = [];

  for (const key of allMergeKeys(base, local, remote)) {
    const baseVal = getSnapshotValue(base, key);
    const localVal = getSnapshotValue(local, key);
    const remoteVal = getSnapshotValue(remote, key);

    const localDirty = dirty.has(key) && !isSameValue(localVal, baseVal);
    const remoteChanged = !isSameValue(remoteVal, baseVal);

    if (!localDirty) {
      if (remoteChanged) {
        setSnapshotValue(merged, key, remoteVal);
        autoMergedFields.push(key);
      }
      continue;
    }

    if (!remoteChanged) {
      fieldsToPush.push(key);
      continue;
    }

    if (isSameValue(localVal, remoteVal)) {
      setSnapshotValue(merged, key, remoteVal);
      autoMergedFields.push(key);
      continue;
    }

    // Set-valued fields (labels or any MULTI_SELECT custom field) merge cleanly via 3-way set union
    if (key === "labels" || Array.isArray(baseVal) || Array.isArray(localVal) || Array.isArray(remoteVal)) {
      const combined = mergeStringSet(asStringArray(baseVal), asStringArray(localVal), asStringArray(remoteVal));
      setSnapshotValue(merged, key, combined);
      autoMergedFields.push(key);
      if (!isSameValue(combined, asStringArray(remoteVal))) {
        fieldsToPush.push(key);
      }
      continue;
    }

    conflicts.push({ field: key, base: baseVal, local: localVal, remote: remoteVal });
  }

  return { merged, fieldsToPush, autoMergedFields, conflicts };
}

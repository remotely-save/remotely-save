import type { Entity, SyncDirectionType, SyncTriggerSourceType } from "./baseTypes";

/**
 * Safety-net helpers that run before the sync engine is invoked.
 *
 * These functions only look at local entities, remote entities and the
 * previous-sync records, and decide whether this device is about to push back
 * files that no longer exist on the remote side. They never execute any
 * write/delete operation themselves.
 */

export const MIN_DANGER_COUNT = 10;
export const MIN_DANGER_RATIO = 0.01;
export const QUARANTINE_DIR = "_remotely-save-quarantine";

export interface PushBackDangerEntry {
  key: string;
  reason: "no_prev_sync_record" | "prev_sync_record_does_not_match";
}

export interface RemoteDeletionDangerEntry {
  key: string;
}

export interface SafetyNetInput {
  prevSyncRecords: Entity[];
  localEntities: Entity[];
  remoteEntities: Entity[];
}

export const countRegularFiles = (entities: Entity[]): number => {
  let count = 0;
  for (const entity of entities) {
    const key = entity.key ?? "";
    if (key !== "" && !key.endsWith("/")) {
      count += 1;
    }
  }
  return count;
};

const buildPrevSyncIndex = (records: Entity[]): Map<string, Entity> => {
  const index = new Map<string, Entity>();
  for (const record of records) {
    if (record.key !== undefined && record.key !== "") {
      index.set(record.key, record);
    }
  }
  return index;
};

/**
 * A local entity counts as unchanged when its previous-sync record has the
 * same mtime and size. If that is the case the sync engine would treat the
 * remote absence as a remote-side deletion; otherwise it would treat the local
 * file as new or modified and push it back.
 */
export const isEntityUnchangedComparedToPrevSync = (
  entity: Entity,
  prevSync: Entity | undefined
): boolean => {
  if (prevSync === undefined) {
    return false;
  }
  const mtimeMatches =
    prevSync.mtimeSvr === entity.mtimeCli ||
    prevSync.mtimeCli === entity.mtimeCli;
  const sizeMatches = prevSync.sizeEnc === entity.sizeEnc;
  return mtimeMatches && sizeMatches;
};

/**
 * For a remote entity the server-side mtime is the one that matters, so this
 * variant compares against `mtimeSvr` as well as `mtimeCli`.
 */
export const isRemoteEntityUnchangedComparedToPrevSync = (
  entity: Entity,
  prevSync: Entity | undefined
): boolean => {
  if (prevSync === undefined) {
    return false;
  }
  const mtimeMatches =
    prevSync.mtimeSvr === entity.mtimeSvr ||
    prevSync.mtimeSvr === entity.mtimeCli;
  const sizeMatches = prevSync.sizeEnc === entity.sizeEnc;
  return mtimeMatches && sizeMatches;
};

export const findPushBackDangerKeys = (
  input: SafetyNetInput
): PushBackDangerEntry[] => {
  const remoteKeys = new Set(
    input.remoteEntities
      .map((entity) => entity.key)
      .filter(
        (key): key is string =>
          key !== undefined && key !== "" && !key.endsWith("/")
      )
  );
  const prevSyncIndex = buildPrevSyncIndex(input.prevSyncRecords);
  const result: PushBackDangerEntry[] = [];

  for (const local of input.localEntities) {
    const key = local.key;
    if (key === undefined || key === "" || key.endsWith("/")) {
      continue;
    }
    if (remoteKeys.has(key)) {
      continue;
    }
    const prevSync = prevSyncIndex.get(key);
    if (prevSync === undefined) {
      result.push({ key, reason: "no_prev_sync_record" });
    } else if (!isEntityUnchangedComparedToPrevSync(local, prevSync)) {
      result.push({ key, reason: "prev_sync_record_does_not_match" });
    }
  }

  return result;
};

export const findRemoteDeletionDangerKeys = (
  input: SafetyNetInput
): RemoteDeletionDangerEntry[] => {
  const localKeys = new Set(
    input.localEntities
      .map((entity) => entity.key)
      .filter(
        (key): key is string =>
          key !== undefined && key !== "" && !key.endsWith("/")
      )
  );
  const prevSyncIndex = buildPrevSyncIndex(input.prevSyncRecords);
  const result: RemoteDeletionDangerEntry[] = [];

  for (const remote of input.remoteEntities) {
    const key = remote.key;
    if (key === undefined || key === "" || key.endsWith("/")) {
      continue;
    }
    if (localKeys.has(key)) {
      continue;
    }
    const prevSync = prevSyncIndex.get(key);
    if (
      prevSync !== undefined &&
      isRemoteEntityUnchangedComparedToPrevSync(remote, prevSync)
    ) {
      result.push({ key });
    }
  }

  return result;
};

export const shouldCheckRemoteDeletion = (
  syncDirection: SyncDirectionType
): boolean => {
  return (
    syncDirection === "bidirectional" ||
    syncDirection === "incremental_push_and_delete_only"
  );
};

export const isAutoTrigger = (
  triggerSource: SyncTriggerSourceType
): boolean => {
  return (
    triggerSource === "auto" ||
    triggerSource === "auto_once_init" ||
    triggerSource === "auto_sync_on_save"
  );
};

/**
 * When an auto sync was paused for safety, further auto runs should return
 * without walking the remote again or showing another notice. Manual sync
 * re-evaluates and clears the flag.
 */
export const shouldSkipAutoSyncDueToPause = (
  triggerSource: SyncTriggerSourceType,
  pausedForManualReview: boolean | undefined
): boolean => {
  return isAutoTrigger(triggerSource) && pausedForManualReview === true;
};

export const shouldCheckPushBack = (
  syncDirection: SyncDirectionType
): boolean => {
  return (
    syncDirection === "bidirectional" ||
    syncDirection === "incremental_push_only" ||
    syncDirection === "incremental_push_and_delete_only"
  );
};

export const shouldBlockBecauseDanger = (
  dangerCount: number,
  totalFileCount: number
): boolean => {
  if (dangerCount === 0) {
    return false;
  }
  const ratioThreshold = Math.max(
    1,
    Math.ceil(totalFileCount * MIN_DANGER_RATIO)
  );
  const threshold = Math.max(MIN_DANGER_COUNT, ratioThreshold);
  return dangerCount >= threshold;
};

export interface SafetyCheckGateInput {
  prevSyncCount: number;
  baselinePrevSyncCount: number | undefined;
  lastSuccessSyncMillis: number | undefined;
  lastFailedSyncMillis: number | undefined;
  nowMillis: number;
}

/**
 * Cheap checks that decide whether it is worth listing local and remote files
 * again before the sync engine runs. Normal, frequent syncs with a healthy
 * previous-sync table stay on the fast path and avoid the extra remote walk.
 */
export const shouldRunSafetyCheck = (input: SafetyCheckGateInput): boolean => {
  if (input.prevSyncCount === 0) {
    return true;
  }

  if (
    input.baselinePrevSyncCount !== undefined &&
    input.baselinePrevSyncCount > 0 &&
    input.prevSyncCount < input.baselinePrevSyncCount * 0.95
  ) {
    return true;
  }

  if (input.lastSuccessSyncMillis === undefined) {
    return true;
  }

  const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
  if (input.nowMillis - input.lastSuccessSyncMillis > THREE_DAYS_MS) {
    return true;
  }

  if (
    input.lastFailedSyncMillis !== undefined &&
    input.lastFailedSyncMillis > input.lastSuccessSyncMillis
  ) {
    return true;
  }

  return false;
};

/**
 * A tiny, deterministic summary of a danger set. It is stored in data.json so
 * that the same set is not shown to the user over and over again.
 */
export const computeDangerSummaryHash = (keys: string[]): string => {
  const sorted = [...keys].sort();
  let hash = 0;
  for (const key of sorted) {
    for (let i = 0; i < key.length; i += 1) {
      hash = (hash * 31 + key.charCodeAt(i)) | 0;
    }
  }
  return `${sorted.length}:${hash.toString(36)}`;
};

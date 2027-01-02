import localforage from "localforage";
import { extendPrototype as ep1 } from "localforage-getitems";
import { extendPrototype as ep2 } from "localforage-removeitems";
ep1(localforage);
ep2(localforage);
export type LocalForage = typeof localforage;
import { nanoid } from "nanoid";

import type { SyncPlanType } from "../pro/src/sync";
import type { Entity, SUPPORTED_SERVICES_TYPE } from "./baseTypes";
import { unixTimeToStr } from "./misc";

const DB_VERSION_NUMBER_IN_HISTORY = [20211114, 20220108, 20220326, 20240220];
export const DEFAULT_DB_VERSION_NUMBER: number = 20240220;
export const DEFAULT_DB_NAME = "remotelysavedb";
export const DEFAULT_TBL_VERSION = "schemaversion";
export const DEFAULT_SYNC_PLANS_HISTORY = "syncplanshistory";
export const DEFAULT_TBL_VAULT_RANDOM_ID_MAPPING = "vaultrandomidmapping";
export const DEFAULT_TBL_LOGGER_OUTPUT = "loggeroutput";
export const DEFAULT_TBL_SIMPLE_KV_FOR_MISC = "simplekvformisc";
export const DEFAULT_TBL_PREV_SYNC_RECORDS = "prevsyncrecords";
export const DEFAULT_TBL_PROFILER_RESULTS = "profilerresults";
export const DEFAULT_TBL_FILE_CONTENT_HISTORY = "filecontenthistory";

/**
 * @deprecated
 */
export const DEFAULT_TBL_FILE_HISTORY = "filefolderoperationhistory";
/**
 * @deprecated
 */
export const DEFAULT_TBL_SYNC_MAPPING = "syncmetadatahistory";

/**
 * @deprecated
 * But we cannot remove it. Because we want to migrate the old data.
 */
interface SyncMetaMappingRecord {
  localKey: string;
  remoteKey: string;
  localSize: number;
  remoteSize: number;
  localMtime: number;
  remoteMtime: number;
  remoteExtraKey: string;
  remoteType: SUPPORTED_SERVICES_TYPE;
  keyType: "folder" | "file";
  vaultRandomID: string;
}

interface SyncPlanRecord {
  ts: number;
  remoteType: string;
  syncPlan: string;
  vaultRandomID: string;
}

export interface InternalDBs {
  versionTbl: LocalForage;
  syncPlansTbl: LocalForage;
  vaultRandomIDMappingTbl: LocalForage;
  loggerOutputTbl: LocalForage;
  simpleKVForMiscTbl: LocalForage;
  prevSyncRecordsTbl: LocalForage;
  profilerResultsTbl: LocalForage;
  fileContentHistoryTbl: LocalForage;

  /**
   * @deprecated
   * But we cannot remove it. Because we want to migrate the old data.
   */
  fileHistoryTbl: LocalForage;

  /**
   * @deprecated
   * But we cannot remove it. Because we want to migrate the old data.
   */
  syncMappingTbl: LocalForage;
}

/**
 * TODO
 * @param syncMappings
 * @returns
 */
const fromSyncMappingsToPrevSyncRecords = (
  oldSyncMappings: SyncMetaMappingRecord[]
): Entity[] => {
  const res: Entity[] = [];
  for (const oldMapping of oldSyncMappings) {
    const newEntity: Entity = {
      key: oldMapping.localKey,
      keyEnc: oldMapping.remoteKey,
      keyRaw:
        oldMapping.remoteKey !== undefined && oldMapping.remoteKey !== ""
          ? oldMapping.remoteKey
          : oldMapping.localKey,
      mtimeCli: oldMapping.localMtime,
      mtimeSvr: oldMapping.remoteMtime,
      size: oldMapping.localSize,
      sizeEnc: oldMapping.remoteSize,
      sizeRaw:
        oldMapping.remoteKey !== undefined && oldMapping.remoteKey !== ""
          ? oldMapping.remoteSize
          : oldMapping.localSize,
      etag: oldMapping.remoteExtraKey,
    };

    res.push(newEntity);
  }
  return res;
};

/**
 *
 * @param db
 * @param vaultRandomID
 * Migrate the sync mapping record to sync Entity.
 */
const migrateDBsFrom20220326To20240220 = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string
) => {
  const oldVer = 20220326;
  const newVer = 20240220;
  console.debug(`start upgrading internal db from ${oldVer} to ${newVer}`);

  // from sync mapping to prev sync
  const syncMappings = await getAllSyncMetaMappingByVault(db, vaultRandomID);
  const prevSyncRecords = fromSyncMappingsToPrevSyncRecords(syncMappings);
  for (const prevSyncRecord of prevSyncRecords) {
    await upsertPrevSyncRecordByVaultAndProfile(
      db,
      vaultRandomID,
      profileID,
      prevSyncRecord
    );
  }

  // // clear not used data
  // // as of 20240220, we don't call them,
  // // for the opportunity for users to downgrade
  // await clearFileHistoryOfEverythingByVault(db, vaultRandomID);
  // await clearAllSyncMetaMappingByVault(db, vaultRandomID);

  await db.versionTbl.setItem(`${vaultRandomID}\tversion`, newVer);
  console.debug(`finish upgrading internal db from ${oldVer} to ${newVer}`);
};

const migrateDBs = async (
  db: InternalDBs,
  oldVer: number,
  newVer: number,
  vaultRandomID: string,
  profileID: string
) => {
  if (oldVer === newVer) {
    return;
  }

  // as of 20240220, we assume everyone is using 20220326 already
  // drop any old code to reduce the verbose
  if (oldVer < 20220326) {
    throw Error(
      "You are using a very old version of Remotely Save. No way to auto update internal DB. Please install and enable 0.3.40 firstly, then install a later version."
    );
  }

  if (oldVer === 20220326 && newVer === 20240220) {
    return await migrateDBsFrom20220326To20240220(db, vaultRandomID, profileID);
  }

  if (newVer < oldVer) {
    throw Error(
      "You've installed a new version, but then downgrade to an old version. Stop working!"
    );
  }
  // not implemented
  throw Error(`not supported internal db changes from ${oldVer} to ${newVer}`);
};

export const VAULT_RANDOM_ID_LOCAL_STORAGE_KEY =
  "remotely-save-vault-random-id";

const APPLE_CONTAINER_UUID_PLACEHOLDER = "<APPLE_CONTAINER_UUID>";

const IOS_CONTAINER_UUID_REGEX =
  /(\/Containers\/(?:Data|Shared)\/(?:Application|AppGroup|PluginKitPlugin)\/)[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?=\/|$)/g;

const MACOS_IOS_APP_CONTAINER_UUID_REGEX =
  /(\/Library\/Containers\/)[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?=\/Data(?:\/|$))/g;

const OBSIDIAN_RANDOM_APP_HOST_REGEX = /^app:\/\/[0-9a-fA-F-]{32,40}\//;

/**
 * Canonicalize a vault base path / mobile Capacitor resource URI so that
 * volatile Apple iOS/iPadOS sandbox container UUIDs, `/private/var/mobile`
 * symlink aliases, random `app://<hex>/` hosts, query strings, and trailing
 * slashes do not rotate `vaultRandomID` across App Store / TestFlight updates.
 */
export const normalizeVaultBasePath = (rawVaultBasePath: string): string => {
  if (!rawVaultBasePath) {
    return "";
  }
  let p = rawVaultBasePath.split("?")[0];
  p = p.replace(OBSIDIAN_RANDOM_APP_HOST_REGEX, "app://obsidian.md/");
  p = p.replace(/\/private\/var\/mobile\//g, "/var/mobile/");
  p = p.replace(
    IOS_CONTAINER_UUID_REGEX,
    `$1${APPLE_CONTAINER_UUID_PLACEHOLDER}`
  );
  p = p.replace(
    MACOS_IOS_APP_CONTAINER_UUID_REGEX,
    `$1${APPLE_CONTAINER_UUID_PLACEHOLDER}`
  );
  if (p.length > 1 && !/^[A-Za-z]:\/$/.test(p)) {
    p = p.replace(/\/+$/, "");
  }
  return p;
};

export interface LocalFileFingerprintEntry {
  key: string;
  size: number;
}

export interface PrepareDBsOptions {
  rawVaultBasePath?: string;
  vaultRandomIDFromLocalStorage?: string;
  vaultRandomIDFromMarkerFile?: string;
  localFilesFingerprint?: readonly LocalFileFingerprintEntry[];
}

interface HistoricalVaultIdCandidate {
  vaultRandomID: string;
  isRawMatch: boolean;
  lastSuccessMillis: number | null;
  lastFailedMillis: number | null;
  hasCompletedSync: boolean;
  hasValidCompletedSync: boolean;
  prevSyncCount: number;
  fileContentHistoryCount: number;
  maxActivityMillis: number;
}

const cleanupAbortedVaultRandomID = async (
  db: InternalDBs,
  orphanVaultId: string
): Promise<void> => {
  const removePrefixFromTbl = async (tbl: LocalForage, prefix: string) => {
    const keys = ((await tbl.keys()) ?? []).filter((k) => k.startsWith(prefix));
    if (keys.length > 0) {
      await tbl.removeItems(keys);
    }
  };
  await removePrefixFromTbl(db.prevSyncRecordsTbl, `${orphanVaultId}\t`);
  await removePrefixFromTbl(db.fileContentHistoryTbl, `${orphanVaultId}\t`);
  await removePrefixFromTbl(db.syncPlansTbl, `${orphanVaultId}\t`);
  await removePrefixFromTbl(db.profilerResultsTbl, `${orphanVaultId}\t`);
  await removePrefixFromTbl(db.simpleKVForMiscTbl, `${orphanVaultId}-`);
  await db.versionTbl.removeItem(`${orphanVaultId}\tversion`);
  await db.vaultRandomIDMappingTbl.removeItem(`id2path\t${orphanVaultId}`);
};

const pickBestHistoricalVaultRandomID = async (
  db: InternalDBs,
  candidatesMap: Map<string, { isRawMatch: boolean }>
): Promise<{
  winnerId: string;
  abortedLoserIds: string[];
}> => {
  const candidates: HistoricalVaultIdCandidate[] = [];
  const byId = new Map<string, HistoricalVaultIdCandidate>();

  for (const [candId, info] of candidatesMap.entries()) {
    const rawLastSuccess = (await db.simpleKVForMiscTbl.getItem(
      `${candId}-lastSuccessSyncMillis`
    )) as number | null | undefined;
    const rawLastFailed = (await db.simpleKVForMiscTbl.getItem(
      `${candId}-lastFailedSyncMillis`
    )) as number | null | undefined;
    const lastSuccessMillis =
      typeof rawLastSuccess === "number" ? rawLastSuccess : null;
    const lastFailedMillis =
      typeof rawLastFailed === "number" ? rawLastFailed : null;
    const hasCompletedSync =
      lastSuccessMillis !== null &&
      (lastSuccessMillis > 0 || lastSuccessMillis === -1);
    const cand: HistoricalVaultIdCandidate = {
      vaultRandomID: candId,
      isRawMatch: info.isRawMatch,
      lastSuccessMillis,
      lastFailedMillis,
      hasCompletedSync,
      hasValidCompletedSync: hasCompletedSync,
      prevSyncCount: 0,
      fileContentHistoryCount: 0,
      maxActivityMillis:
        lastSuccessMillis !== null && lastSuccessMillis > 0
          ? lastSuccessMillis
          : 0,
    };
    candidates.push(cand);
    byId.set(candId, cand);
  }

  await db.prevSyncRecordsTbl.iterate((value, key) => {
    const tabIdx = key.indexOf("\t");
    if (tabIdx <= 0) {
      return;
    }
    const cand = byId.get(key.slice(0, tabIdx));
    if (!cand || value === null || value === undefined) {
      return;
    }
    cand.prevSyncCount += 1;
    const entity = value as Entity;
    const entityTs = Math.max(entity.mtimeSvr ?? 0, entity.mtimeCli ?? 0);
    if (entityTs > cand.maxActivityMillis) {
      cand.maxActivityMillis = entityTs;
    }
  });

  const historyKeys = (await db.fileContentHistoryTbl.keys()) ?? [];
  for (const hk of historyKeys) {
    const tabIdx = hk.indexOf("\t");
    if (tabIdx <= 0) {
      continue;
    }
    const cand = byId.get(hk.slice(0, tabIdx));
    if (cand) {
      cand.fileContentHistoryCount += 1;
    }
  }

  const planKeys = (await db.syncPlansTbl.keys()) ?? [];
  for (const pk of planKeys) {
    const tabIdx = pk.indexOf("\t");
    if (tabIdx <= 0) {
      continue;
    }
    const cand = byId.get(pk.slice(0, tabIdx));
    if (!cand) {
      continue;
    }
    const planTs = Number.parseInt(pk.slice(tabIdx + 1), 10);
    if (Number.isFinite(planTs) && planTs > cand.maxActivityMillis) {
      cand.maxActivityMillis = planTs;
    }
  }

  const maxPrevSyncAcrossAll = Math.max(
    0,
    ...candidates.map((c) => c.prevSyncCount)
  );
  const maxFileHistoryAcrossAll = Math.max(
    0,
    ...candidates.map((c) => c.fileContentHistoryCount)
  );

  for (const c of candidates) {
    if (!c.hasCompletedSync) {
      c.hasValidCompletedSync = false;
      continue;
    }
    // Guard against pre-fix Dry Run stamping lastSuccessSyncMillis on an unsynced or Step-1-crashed ID
    const isZeroRecordDryRunPhantom =
      c.prevSyncCount === 0 &&
      maxPrevSyncAcrossAll > 0 &&
      c.lastFailedMillis !== null;
    const isStep1CrashedDryRunPhantom =
      c.fileContentHistoryCount === 0 &&
      maxFileHistoryAcrossAll > 0 &&
      c.lastFailedMillis !== null &&
      c.prevSyncCount <= maxPrevSyncAcrossAll;
    c.hasValidCompletedSync =
      !isZeroRecordDryRunPhantom && !isStep1CrashedDryRunPhantom;
  }

  candidates.sort((a, b) => {
    const tierA = a.hasValidCompletedSync ? 2 : a.prevSyncCount > 0 ? 1 : 0;
    const tierB = b.hasValidCompletedSync ? 2 : b.prevSyncCount > 0 ? 1 : 0;
    if (tierA !== tierB) {
      return tierB - tierA;
    }
    if (a.maxActivityMillis !== b.maxActivityMillis) {
      return b.maxActivityMillis - a.maxActivityMillis;
    }
    if (a.prevSyncCount !== b.prevSyncCount) {
      return b.prevSyncCount - a.prevSyncCount;
    }
    if (a.isRawMatch !== b.isRawMatch) {
      return (b.isRawMatch ? 1 : 0) - (a.isRawMatch ? 1 : 0);
    }
    return 0;
  });

  const winnerId = candidates[0].vaultRandomID;
  const abortedLoserIds = candidates
    .slice(1)
    .filter((c) => !c.hasValidCompletedSync)
    .map((c) => c.vaultRandomID);

  return { winnerId, abortedLoserIds };
};

export const resolveAndPersistVaultRandomID = async (
  db: InternalDBs,
  vaultBasePath: string,
  vaultRandomIDFromOldConfigFile: string,
  options?: PrepareDBsOptions
): Promise<string> => {
  const rawBasePath = (options?.rawVaultBasePath ?? vaultBasePath).split(
    "?"
  )[0];
  const normalizedBasePath = normalizeVaultBasePath(
    rawBasePath || vaultBasePath
  );
  const localStorageId =
    typeof options?.vaultRandomIDFromLocalStorage === "string"
      ? options.vaultRandomIDFromLocalStorage.trim()
      : "";

  // 1. O(1) lookup by canonicalized vault base path
  const directCanonicalId: string | null =
    await db.vaultRandomIDMappingTbl.getItem(`path2id\t${normalizedBasePath}`);
  if (directCanonicalId !== null && directCanonicalId !== "") {
    return directCanonicalId;
  }

  let vaultRandomID = "";

  // 2. Self-healing migration for historical un-normalized paths (e.g. rotated iOS container UUIDs)
  const mappingKeys = (await db.vaultRandomIDMappingTbl.keys()) ?? [];
  const candidatesMap = new Map<string, { isRawMatch: boolean }>();
  const matchedMappingKeys: string[] = [];
  for (const k of mappingKeys) {
    if (!k.startsWith("path2id\t")) {
      continue;
    }
    const storedPath = k.slice("path2id\t".length);
    if (normalizeVaultBasePath(storedPath) === normalizedBasePath) {
      matchedMappingKeys.push(k);
      const candId: string | null =
        await db.vaultRandomIDMappingTbl.getItem(k);
      if (typeof candId === "string" && candId !== "") {
        const existing = candidatesMap.get(candId);
        candidatesMap.set(candId, {
          isRawMatch:
            (existing?.isRawMatch ?? false) || storedPath === rawBasePath,
        });
      }
    }
  }

  if (candidatesMap.size === 1) {
    vaultRandomID = [...candidatesMap.keys()][0];
  } else if (candidatesMap.size > 1) {
    const { winnerId, abortedLoserIds } =
      await pickBestHistoricalVaultRandomID(db, candidatesMap);
    vaultRandomID = winnerId;
    for (const loserId of abortedLoserIds) {
      await cleanupAbortedVaultRandomID(db, loserId);
    }
    for (const mk of matchedMappingKeys) {
      await db.vaultRandomIDMappingTbl.setItem(mk, winnerId);
    }
  }

  // 3. Fallback to Obsidian's vault-scoped localStorage (survives vault rename/move inside Obsidian)
  if (vaultRandomID === "" && localStorageId !== "") {
    vaultRandomID = localStorageId;
    const prevMappedPath: string | null =
      await db.vaultRandomIDMappingTbl.getItem(`id2path\t${vaultRandomID}`);
    if (prevMappedPath !== null && prevMappedPath !== normalizedBasePath) {
      await db.vaultRandomIDMappingTbl.removeItem(`path2id\t${prevMappedPath}`);
    }
  }

  // 3b. Fallback to non-synced local plugin marker file (.vault-id) if known in this device's DB (#945)
  const markerId =
    typeof options?.vaultRandomIDFromMarkerFile === "string"
      ? options.vaultRandomIDFromMarkerFile.trim()
      : "";
  if (vaultRandomID === "" && markerId !== "") {
    const knownMappedPath = await db.vaultRandomIDMappingTbl.getItem(
      `id2path\t${markerId}`
    );
    const hasRecordsForMarker =
      knownMappedPath !== null ||
      ((await db.prevSyncRecordsTbl.keys()) ?? []).some((k) =>
        k.startsWith(`${markerId}\t`)
      );
    if (hasRecordsForMarker) {
      vaultRandomID = nanoid();
      await clonePrevSyncStateToNewVaultID(db, markerId, vaultRandomID);
    }
  }

  // 3c. Heuristic prevSync fingerprint recovery for external desktop folder rename/move (#945):
  // When a vault with >= 3 files is renamed outside Obsidian (resetting path & Obsidian localStorage),
  // match its (NFC key, byte size) fingerprint against historical prevSync records on THIS machine
  // and clone the matched baseline into a fresh vaultRandomID (safe even if the user copied the folder).
  if (
    vaultRandomID === "" &&
    vaultRandomIDFromOldConfigFile === "" &&
    Array.isArray(options?.localFilesFingerprint) &&
    options.localFilesFingerprint.length >= 3
  ) {
    const matchedDonorId = await findMatchingHistoricalVaultByFingerprint(
      db,
      options.localFilesFingerprint
    );
    if (matchedDonorId !== null) {
      vaultRandomID = nanoid();
      await clonePrevSyncStateToNewVaultID(db, matchedDonorId, vaultRandomID);
    }
  }

  // 4. Legacy data.json migration or brand-new nanoid()
  if (vaultRandomID === "") {
    if (vaultRandomIDFromOldConfigFile !== "") {
      vaultRandomID = vaultRandomIDFromOldConfigFile;
    } else {
      vaultRandomID = nanoid();
    }
  }

  if (vaultRandomID === "") {
    throw Error("no vaultRandomID found or generated");
  }

  // 5. Persist canonical mapping
  await db.vaultRandomIDMappingTbl.setItem(
    `path2id\t${normalizedBasePath}`,
    vaultRandomID
  );
  await db.vaultRandomIDMappingTbl.setItem(
    `id2path\t${vaultRandomID}`,
    normalizedBasePath
  );

  return vaultRandomID;
};

const clonePrevSyncStateToNewVaultID = async (
  db: InternalDBs,
  sourceVaultId: string,
  targetVaultId: string
): Promise<void> => {
  if (sourceVaultId === targetVaultId) {
    return;
  }
  const srcPrefix = `${sourceVaultId}\t`;
  const prevEntries: Array<{ suffix: string; val: unknown }> = [];
  await db.prevSyncRecordsTbl.iterate((value, key) => {
    if (key.startsWith(srcPrefix) && value !== null && value !== undefined) {
      prevEntries.push({ suffix: key.slice(srcPrefix.length), val: value });
    }
  });
  for (const item of prevEntries) {
    await db.prevSyncRecordsTbl.setItem(
      `${targetVaultId}\t${item.suffix}`,
      item.val
    );
  }

  const histEntries: Array<{ suffix: string; val: unknown }> = [];
  await db.fileContentHistoryTbl.iterate((value, key) => {
    if (key.startsWith(srcPrefix) && value !== null && value !== undefined) {
      histEntries.push({ suffix: key.slice(srcPrefix.length), val: value });
    }
  });
  for (const item of histEntries) {
    await db.fileContentHistoryTbl.setItem(
      `${targetVaultId}\t${item.suffix}`,
      item.val
    );
  }
};

const findMatchingHistoricalVaultByFingerprint = async (
  db: InternalDBs,
  fingerprint: readonly LocalFileFingerprintEntry[]
): Promise<string | null> => {
  const localFileSizes = new Map<string, number>();
  for (const entry of fingerprint) {
    if (!entry.key || entry.key.endsWith("/")) {
      continue;
    }
    localFileSizes.set(entry.key.normalize("NFC"), entry.size);
  }
  if (localFileSizes.size < 3) {
    return null;
  }

  const statsByVaultAndProfile = new Map<
    string,
    { vaultId: string; totalFiles: number; matchedFiles: number }
  >();

  await db.prevSyncRecordsTbl.iterate((value, rawKey) => {
    if (value === null || value === undefined) {
      return;
    }
    const firstTab = rawKey.indexOf("\t");
    if (firstTab <= 0) {
      return;
    }
    const secondTab = rawKey.indexOf("\t", firstTab + 1);
    if (secondTab <= firstTab + 1) {
      return;
    }
    const candVaultId = rawKey.slice(0, firstTab);
    const candProfileId = rawKey.slice(firstTab + 1, secondTab);
    const entity = value as Entity;
    const entityKey = (
      entity.key ?? rawKey.slice(secondTab + 1)
    ).normalize("NFC");
    if (entityKey.endsWith("/")) {
      return;
    }

    const bucketKey = `${candVaultId}\t${candProfileId}`;
    let st = statsByVaultAndProfile.get(bucketKey);
    if (!st) {
      st = { vaultId: candVaultId, totalFiles: 0, matchedFiles: 0 };
      statsByVaultAndProfile.set(bucketKey, st);
    }
    st.totalFiles += 1;
    const localSize = localFileSizes.get(entityKey);
    const prevPlainSize = entity.size ?? entity.sizeRaw;
    if (localSize !== undefined && localSize === prevPlainSize) {
      st.matchedFiles += 1;
    }
  });

  let bestVaultId: string | null = null;
  let bestMatchedCount = 0;
  for (const st of statsByVaultAndProfile.values()) {
    if (st.totalFiles < 3 || st.matchedFiles < 3) {
      continue;
    }
    const prevCoverage = st.matchedFiles / st.totalFiles;
    const localCoverage = st.matchedFiles / localFileSizes.size;
    if (
      prevCoverage >= 0.8 &&
      localCoverage >= 0.5 &&
      st.matchedFiles > bestMatchedCount
    ) {
      bestMatchedCount = st.matchedFiles;
      bestVaultId = st.vaultId;
    }
  }

  return bestVaultId;
};

export const prepareDBs = async (
  vaultBasePath: string,
  vaultRandomIDFromOldConfigFile: string,
  profileID: string,
  options?: PrepareDBsOptions
) => {
  const db = {
    versionTbl: localforage.createInstance({
      name: DEFAULT_DB_NAME,
      storeName: DEFAULT_TBL_VERSION,
    }),
    syncPlansTbl: localforage.createInstance({
      name: DEFAULT_DB_NAME,
      storeName: DEFAULT_SYNC_PLANS_HISTORY,
    }),
    vaultRandomIDMappingTbl: localforage.createInstance({
      name: DEFAULT_DB_NAME,
      storeName: DEFAULT_TBL_VAULT_RANDOM_ID_MAPPING,
    }),
    loggerOutputTbl: localforage.createInstance({
      name: DEFAULT_DB_NAME,
      storeName: DEFAULT_TBL_LOGGER_OUTPUT,
    }),
    simpleKVForMiscTbl: localforage.createInstance({
      name: DEFAULT_DB_NAME,
      storeName: DEFAULT_TBL_SIMPLE_KV_FOR_MISC,
    }),
    prevSyncRecordsTbl: localforage.createInstance({
      name: DEFAULT_DB_NAME,
      storeName: DEFAULT_TBL_PREV_SYNC_RECORDS,
    }),
    profilerResultsTbl: localforage.createInstance({
      name: DEFAULT_DB_NAME,
      storeName: DEFAULT_TBL_PROFILER_RESULTS,
    }),

    fileHistoryTbl: localforage.createInstance({
      name: DEFAULT_DB_NAME,
      storeName: DEFAULT_TBL_FILE_HISTORY,
    }),
    syncMappingTbl: localforage.createInstance({
      name: DEFAULT_DB_NAME,
      storeName: DEFAULT_TBL_SYNC_MAPPING,
    }),

    fileContentHistoryTbl: localforage.createInstance({
      name: DEFAULT_DB_NAME,
      storeName: DEFAULT_TBL_FILE_CONTENT_HISTORY,
    }),
  } as InternalDBs;

  const vaultRandomID = await resolveAndPersistVaultRandomID(
    db,
    vaultBasePath,
    vaultRandomIDFromOldConfigFile,
    options
  );

  // as of 20240220, we set the version per vault, instead of global "version"
  const originalVersion: number | null =
    (await db.versionTbl.getItem(`${vaultRandomID}\tversion`)) ??
    (await db.versionTbl.getItem("version"));
  if (originalVersion === null) {
    console.debug(
      `no internal db version, setting it to ${DEFAULT_DB_VERSION_NUMBER}`
    );
    // as of 20240220, we set the version per vault, instead of global "version"
    await db.versionTbl.setItem(
      `${vaultRandomID}\tversion`,
      DEFAULT_DB_VERSION_NUMBER
    );
  } else if (originalVersion === DEFAULT_DB_VERSION_NUMBER) {
    // do nothing
  } else {
    console.debug(
      `trying to upgrade db version from ${originalVersion} to ${DEFAULT_DB_VERSION_NUMBER}`
    );
    await migrateDBs(
      db,
      originalVersion,
      DEFAULT_DB_VERSION_NUMBER,
      vaultRandomID,
      profileID
    );
  }

  console.info("db connected");
  return {
    db: db,
    vaultRandomID: vaultRandomID,
  };
};

export const destroyDBs = async () => {
  // await localforage.dropInstance({
  //   name: DEFAULT_DB_NAME,
  // });
  // console.info("db deleted");
  const req = indexedDB.deleteDatabase(DEFAULT_DB_NAME);
  req.onsuccess = (event) => {
    console.info("db deleted");
  };
  req.onblocked = (event) => {
    console.warn("trying to delete db but it was blocked");
  };
  req.onerror = (event) => {
    console.error("tried to delete db but something goes wrong!");
    console.error(event);
  };
};

export const clearFileHistoryOfEverythingByVault = async (
  db: InternalDBs,
  vaultRandomID: string
) => {
  const keys = (await db.fileHistoryTbl.keys()).filter((x) =>
    x.startsWith(`${vaultRandomID}\t`)
  );
  await db.fileHistoryTbl.removeItems(keys);
  // for (const key of keys) {
  //   if (key.startsWith(`${vaultRandomID}\t`)) {
  //     await db.fileHistoryTbl.removeItem(key);
  //   }
  // }
};

/**
 * @deprecated But we cannot remove it. Because we want to migrate the old data.
 * @param db
 * @param vaultRandomID
 * @returns
 */
export const getAllSyncMetaMappingByVault = async (
  db: InternalDBs,
  vaultRandomID: string
) => {
  return await Promise.all(
    ((await db.syncMappingTbl.keys()) ?? [])
      .filter((key) => key.startsWith(`${vaultRandomID}\t`))
      .map(
        async (key) =>
          (await db.syncMappingTbl.getItem(key)) as SyncMetaMappingRecord
      )
  );
};

export const clearAllSyncMetaMappingByVault = async (
  db: InternalDBs,
  vaultRandomID: string
) => {
  const keys = (await db.syncMappingTbl.keys()).filter((x) =>
    x.startsWith(`${vaultRandomID}\t`)
  );
  await db.syncMappingTbl.removeItems(keys);
  // for (const key of keys) {
  //   if (key.startsWith(`${vaultRandomID}\t`)) {
  //     await db.syncMappingTbl.removeItem(key);
  //   }
  // }
};

const COMPACT_SYNC_PLAN_PRUNE_THRESHOLD = 2000;
const COMPACT_SYNC_PLAN_MAX_FULL_CHANGED = 2000;
const COMPACT_SYNC_PLAN_MAX_SUMMARY_CHANGED = 5000;

export const insertSyncPlanRecordByVault = async (
  db: InternalDBs,
  syncPlan: SyncPlanType,
  vaultRandomID: string,
  remoteType: SUPPORTED_SERVICES_TYPE
) => {
  const now = Date.now();
  const allEntries = Object.entries(syncPlan);
  const nonMetaCount = allEntries.reduce(
    (acc, [k]) => (k === "/$@meta" ? acc : acc + 1),
    0
  );

  let planToSerialize: SyncPlanType = syncPlan;
  if (nonMetaCount > COMPACT_SYNC_PLAN_PRUNE_THRESHOLD) {
    const pruned: SyncPlanType = {};
    let omittedUnchangedEntries = 0;
    let keptChangedCount = 0;
    let truncatedChangedEntries = 0;

    for (const [k, val] of allEntries) {
      if (k === "/$@meta") {
        continue;
      }
      const isChanged = val.change === undefined || val.change === true;
      if (!isChanged) {
        omittedUnchangedEntries += 1;
        continue;
      }
      keptChangedCount += 1;
      if (keptChangedCount <= COMPACT_SYNC_PLAN_MAX_FULL_CHANGED) {
        pruned[k] = val;
      } else if (keptChangedCount <= COMPACT_SYNC_PLAN_MAX_SUMMARY_CHANGED) {
        pruned[k] = {
          key: val.key,
          decision: val.decision,
          decisionBranch: val.decisionBranch,
          change: val.change,
        };
      } else {
        truncatedChangedEntries += 1;
      }
    }

    const origMeta = syncPlan["/$@meta"];
    pruned["/$@meta"] = {
      ...(origMeta ?? {}),
      key: "/$@meta",
      sideNotes: {
        ...(origMeta?.sideNotes ?? {}),
        totalPlanEntries: nonMetaCount,
        omittedUnchangedEntries,
        ...(truncatedChangedEntries > 0 ? { truncatedChangedEntries } : {}),
      },
    };
    planToSerialize = pruned;
  }

  const record = {
    ts: now,
    tsFmt: unixTimeToStr(now),
    vaultRandomID: vaultRandomID,
    remoteType: remoteType,
    syncPlan: JSON.stringify(planToSerialize),
  } as SyncPlanRecord;
  await db.syncPlansTbl.setItem(`${vaultRandomID}\t${now}`, record);
};

export const clearAllSyncPlanRecords = async (db: InternalDBs) => {
  await db.syncPlansTbl.clear();
};

export const readAllSyncPlanRecordTextsByVault = async (
  db: InternalDBs,
  vaultRandomID: string
) => {
  const records = [] as SyncPlanRecord[];
  await db.syncPlansTbl.iterate((value, key, iterationNumber) => {
    if (key.startsWith(`${vaultRandomID}\t`)) {
      records.push(value as SyncPlanRecord);
    }
  });
  records.sort((a, b) => -(a.ts - b.ts)); // descending

  if (records === undefined) {
    return [] as string[];
  } else {
    return records.map((x) => x.syncPlan);
  }
};

/**
 * We remove records that are older than 1 days or 20 records.
 * It's a heavy operation, so we shall not place it in the start up.
 * @param db
 */
export const clearExpiredSyncPlanRecords = async (db: InternalDBs) => {
  const MILLISECONDS_OLD = 1000 * 60 * 60 * 24 * 1; // 1 days
  const COUNT_TO_MANY = 20;

  const currTs = Date.now();
  const expiredTs = currTs - MILLISECONDS_OLD;

  let records = (await db.syncPlansTbl.keys()).map((key) => {
    const ts = Number.parseInt(key.split("\t")[1]);
    const expired = ts <= expiredTs;
    return {
      ts: ts,
      key: key,
      expired: expired,
    };
  });

  const keysToRemove = new Set(
    records.filter((x) => x.expired).map((x) => x.key)
  );

  if (records.length - keysToRemove.size > COUNT_TO_MANY) {
    // we need to find out records beyond 100 records
    records = records.filter((x) => !x.expired); // shrink the array
    records.sort((a, b) => -(a.ts - b.ts)); // descending
    records.slice(COUNT_TO_MANY).forEach((element) => {
      keysToRemove.add(element.key);
    });
  }

  // const ps = [] as Promise<void>[];
  // keysToRemove.forEach((element) => {
  //   ps.push(db.syncPlansTbl.removeItem(element));
  // });
  // await Promise.all(ps);
  await db.syncPlansTbl.removeItems(Array.from(keysToRemove));
};

export const getAllPrevSyncRecordsByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string
) => {
  const res: Entity[] = [];
  const kv: Record<string, Entity | null> =
    await db.prevSyncRecordsTbl.getItems();
  for (const key of Object.getOwnPropertyNames(kv)) {
    if (key.startsWith(`${vaultRandomID}\t${profileID}\t`)) {
      const val = kv[key];
      if (val !== null) {
        res.push(val);
      }
    }
  }
  return res;
};

export const upsertPrevSyncRecordByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  prevSync: Entity
) => {
  const rawKey = prevSync.key!;
  const canonicalKey = rawKey.normalize("NFC");
  const normalizedEntity =
    rawKey === canonicalKey
      ? prevSync
      : {
          ...prevSync,
          key: canonicalKey,
          keyRaw:
            prevSync.keyRaw === rawKey
              ? canonicalKey
              : prevSync.keyRaw.normalize("NFC"),
        };
  await db.prevSyncRecordsTbl.setItem(
    `${vaultRandomID}\t${profileID}\t${canonicalKey}`,
    normalizedEntity
  );
  if (/[^\u0000-\u007f]/.test(canonicalKey)) {
    const nfdKey = canonicalKey.normalize("NFD");
    if (nfdKey !== canonicalKey) {
      await db.prevSyncRecordsTbl.removeItem(
        `${vaultRandomID}\t${profileID}\t${nfdKey}`
      );
    }
    if (rawKey !== canonicalKey && rawKey !== nfdKey) {
      await db.prevSyncRecordsTbl.removeItem(
        `${vaultRandomID}\t${profileID}\t${rawKey}`
      );
    }
  }
};

export const clearPrevSyncRecordByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  key: string
) => {
  await db.prevSyncRecordsTbl.removeItem(
    `${vaultRandomID}\t${profileID}\t${key}`
  );
  if (/[^\u0000-\u007f]/.test(key)) {
    const nfcKey = key.normalize("NFC");
    if (nfcKey !== key) {
      await db.prevSyncRecordsTbl.removeItem(
        `${vaultRandomID}\t${profileID}\t${nfcKey}`
      );
    }
    const nfdKey = key.normalize("NFD");
    if (nfdKey !== key && nfdKey !== nfcKey) {
      await db.prevSyncRecordsTbl.removeItem(
        `${vaultRandomID}\t${profileID}\t${nfdKey}`
      );
    }
  }
};

export const clearAllPrevSyncRecordByVault = async (
  db: InternalDBs,
  vaultRandomID: string
) => {
  const keys = (await db.prevSyncRecordsTbl.keys()).filter((x) =>
    x.startsWith(`${vaultRandomID}\t`)
  );
  if (keys.length > 0) {
    await db.prevSyncRecordsTbl.removeItems(keys);
  }
};

export const clearAllPrevSyncRecordByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string
) => {
  const prefix = `${vaultRandomID}\t${profileID}\t`;
  const keys = ((await db.prevSyncRecordsTbl.keys()) ?? []).filter((x) =>
    x.startsWith(prefix)
  );
  if (keys.length > 0) {
    await db.prevSyncRecordsTbl.removeItems(keys);
  }
};

export const clearAllLoggerOutputRecords = async (db: InternalDBs) => {
  await db.loggerOutputTbl.clear();
  console.debug(`successfully clearAllLoggerOutputRecords`);
};

export const upsertLastSuccessSyncTimeByVault = async (
  db: InternalDBs,
  vaultRandomID: string,
  millis: number
) => {
  await db.simpleKVForMiscTbl.setItem(
    `${vaultRandomID}-lastSuccessSyncMillis`,
    millis
  );
};

export const getLastSuccessSyncTimeByVault = async (
  db: InternalDBs,
  vaultRandomID: string
) => {
  return (await db.simpleKVForMiscTbl.getItem(
    `${vaultRandomID}-lastSuccessSyncMillis`
  )) as number | null | undefined;
};

export const upsertLastFailedSyncTimeByVault = async (
  db: InternalDBs,
  vaultRandomID: string,
  millis: number
) => {
  await db.simpleKVForMiscTbl.setItem(
    `${vaultRandomID}-lastFailedSyncMillis`,
    millis
  );
};

export const getLastFailedSyncTimeByVault = async (
  db: InternalDBs,
  vaultRandomID: string
) => {
  return (await db.simpleKVForMiscTbl.getItem(
    `${vaultRandomID}-lastFailedSyncMillis`
  )) as number | null | undefined;
};

export const upsertPluginVersionByVault = async (
  db: InternalDBs,
  vaultRandomID: string,
  newVersion: string
) => {
  let oldVersion: string | null = await db.simpleKVForMiscTbl.getItem(
    `${vaultRandomID}-pluginversion`
  );
  if (oldVersion === null) {
    oldVersion = "0.0.0";
  }
  await db.simpleKVForMiscTbl.setItem(
    `${vaultRandomID}-pluginversion`,
    newVersion
  );

  return {
    oldVersion: oldVersion,
    newVersion: newVersion,
  };
};

export const insertProfilerResultByVault = async (
  db: InternalDBs,
  profilerStr: string,
  vaultRandomID: string,
  remoteType: SUPPORTED_SERVICES_TYPE
) => {
  const now = Date.now();
  await db.profilerResultsTbl.setItem(`${vaultRandomID}\t${now}`, profilerStr);

  // clear older one while writing
  const records = (await db.profilerResultsTbl.keys())
    .filter((x) => x.startsWith(`${vaultRandomID}\t`))
    .map((x) => Number.parseInt(x.split("\t")[1]));
  records.sort((a, b) => -(a - b)); // descending
  while (records.length > 5) {
    const ts = records.pop()!;
    await db.profilerResultsTbl.removeItem(`${vaultRandomID}\t${ts}`);
  }
};

export const readAllProfilerResultsByVault = async (
  db: InternalDBs,
  vaultRandomID: string
) => {
  const records = [] as { val: string; ts: number }[];
  await db.profilerResultsTbl.iterate((value, key, iterationNumber) => {
    if (key.startsWith(`${vaultRandomID}\t`)) {
      records.push({
        val: value as string,
        ts: Number.parseInt(key.split("\t")[1]),
      });
    }
  });
  records.sort((a, b) => -(a.ts - b.ts)); // descending

  if (records === undefined) {
    return [] as string[];
  } else {
    return records.map((x) => x.val);
  }
};

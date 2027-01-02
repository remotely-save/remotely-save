import type { Entity } from "../../src/baseTypes";
import type { InternalDBs } from "../../src/localdb";

export const upsertFileContentHistoryByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  prevSync: Entity,
  prevContent: ArrayBuffer
) => {
  const rawKey = prevSync.key!;
  const canonicalKey = rawKey.normalize("NFC");
  await db.fileContentHistoryTbl.setItem(
    `${vaultRandomID}\t${profileID}\t${canonicalKey}`,
    prevContent
  );
  if (/[^\u0000-\u007f]/.test(canonicalKey)) {
    const nfdKey = canonicalKey.normalize("NFD");
    if (nfdKey !== canonicalKey) {
      await db.fileContentHistoryTbl.removeItem(
        `${vaultRandomID}\t${profileID}\t${nfdKey}`
      );
    }
    if (rawKey !== canonicalKey && rawKey !== nfdKey) {
      await db.fileContentHistoryTbl.removeItem(
        `${vaultRandomID}\t${profileID}\t${rawKey}`
      );
    }
  }
};

export const getFileContentHistoryByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  prevSync: Entity
) => {
  const key = prevSync.key!;
  const direct = (await db.fileContentHistoryTbl.getItem(
    `${vaultRandomID}\t${profileID}\t${key}`
  )) as ArrayBuffer | null | undefined;
  if (direct !== null && direct !== undefined) {
    return direct;
  }
  if (/[^\u0000-\u007f]/.test(key)) {
    const nfdKey = key.normalize("NFD");
    if (nfdKey !== key) {
      return (await db.fileContentHistoryTbl.getItem(
        `${vaultRandomID}\t${profileID}\t${nfdKey}`
      )) as ArrayBuffer | null | undefined;
    }
  }
  return direct;
};

export const clearFileContentHistoryByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string,
  key: string
) => {
  await db.fileContentHistoryTbl.removeItem(
    `${vaultRandomID}\t${profileID}\t${key}`
  );
  if (/[^\u0000-\u007f]/.test(key)) {
    const nfcKey = key.normalize("NFC");
    if (nfcKey !== key) {
      await db.fileContentHistoryTbl.removeItem(
        `${vaultRandomID}\t${profileID}\t${nfcKey}`
      );
    }
    const nfdKey = key.normalize("NFD");
    if (nfdKey !== key && nfdKey !== nfcKey) {
      await db.fileContentHistoryTbl.removeItem(
        `${vaultRandomID}\t${profileID}\t${nfdKey}`
      );
    }
  }
};

export const clearAllFileContentHistoryByVault = async (
  db: InternalDBs,
  vaultRandomID: string
) => {
  const keys = (await db.fileContentHistoryTbl.keys()).filter((x) =>
    x.startsWith(`${vaultRandomID}\t`)
  );
  if (keys.length > 0) {
    await db.fileContentHistoryTbl.removeItems(keys);
  }
};

export const clearAllFileContentHistoryByVaultAndProfile = async (
  db: InternalDBs,
  vaultRandomID: string,
  profileID: string
) => {
  const prefix = `${vaultRandomID}\t${profileID}\t`;
  const keys = ((await db.fileContentHistoryTbl.keys()) ?? []).filter((x) =>
    x.startsWith(prefix)
  );
  if (keys.length > 0) {
    await db.fileContentHistoryTbl.removeItems(keys);
  }
};

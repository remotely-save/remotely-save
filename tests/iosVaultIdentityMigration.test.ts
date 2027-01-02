// @ts-ignore
import {
  createDiskBackedObsidianVault,
  createInMemoryInternalDBs,
  obsidianMockModule,
} from "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";

import type { Entity, RemotelySavePluginSettings } from "../src/baseTypes";
import { FakeFs } from "../src/fsAll";
import { FakeFsEncrypt } from "../src/fsEncrypt";
import { FakeFsLocal } from "../src/fsLocal";
import {
  normalizeVaultBasePath,
  resolveAndPersistVaultRandomID,
  upsertLastFailedSyncTimeByVault,
  upsertLastSuccessSyncTimeByVault,
  upsertPrevSyncRecordByVaultAndProfile,
} from "../src/localdb";
import { upsertFileContentHistoryByVaultAndProfile } from "../pro/src/localdb";
import { DEFAULT_SETTINGS } from "../src/main";
import { bufferToArrayBuffer } from "../src/misc";
import { syncer } from "../pro/src/sync";

class SimpleMemoryRemoteFs extends FakeFs {
  kind = "simple-memory-remote";
  entries = new Map<
    string,
    { isFolder: boolean; content: ArrayBuffer; mtimeCli: number; mtimeSvr: number }
  >();

  private toEntity(
    keyRaw: string,
    item: {
      isFolder: boolean;
      content: ArrayBuffer;
      mtimeCli: number;
      mtimeSvr: number;
    }
  ): Entity {
    return {
      key: keyRaw,
      keyRaw,
      mtimeCli: item.mtimeCli,
      mtimeSvr: item.mtimeSvr,
      size: item.isFolder ? 0 : item.content.byteLength,
      sizeRaw: item.isFolder ? 0 : item.content.byteLength,
    };
  }

  async walk(): Promise<Entity[]> {
    return [...this.entries.entries()].map(([k, v]) => this.toEntity(k, v));
  }
  async walkPartial(): Promise<Entity[]> {
    return (await this.walk()).slice(0, 10);
  }
  async stat(key: string): Promise<Entity> {
    const item = this.entries.get(key);
    if (!item) throw new Error(`Remote ENOENT: ${key}`);
    return this.toEntity(key, item);
  }
  async mkdir(key: string, mtime?: number): Promise<Entity> {
    const ts = mtime ?? Date.now();
    const rec = {
      isFolder: true,
      content: new ArrayBuffer(0),
      mtimeCli: ts,
      mtimeSvr: ts,
    };
    this.entries.set(key, rec);
    return this.toEntity(key, rec);
  }
  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    _ctime: number
  ): Promise<Entity> {
    const rec = {
      isFolder: false,
      content: content.slice(0),
      mtimeCli: mtime,
      mtimeSvr: mtime,
    };
    this.entries.set(key, rec);
    return this.toEntity(key, rec);
  }
  async readFile(key: string): Promise<ArrayBuffer> {
    const item = this.entries.get(key);
    if (!item || item.isFolder) throw new Error(`Remote ENOENT: ${key}`);
    return item.content.slice(0);
  }
  async rename(key1: string, key2: string): Promise<void> {
    const item = this.entries.get(key1);
    if (!item) throw new Error(`Remote ENOENT: ${key1}`);
    this.entries.set(key2, item);
    this.entries.delete(key1);
  }
  async rm(key: string): Promise<void> {
    this.entries.delete(key);
  }
  async checkConnect(): Promise<boolean> {
    return true;
  }
  async getUserDisplayName(): Promise<string> {
    return "test";
  }
  async revokeAuth(): Promise<void> {}
  allowEmptyFile(): boolean {
    return true;
  }
}

describe("iOS sandbox container UUID normalization & vaultRandomID persistence", function () {
  this.timeout(60000);

  let tmpDirs: string[] = [];

  beforeEach(() => {
    if (
      typeof (globalThis as any).window !== "object" ||
      !(globalThis as any).window
    ) {
      (globalThis as any).window = globalThis;
    }
    (globalThis as any).window.moment = obsidianMockModule.moment;
    Object.defineProperty((globalThis as any).window, "crypto", {
      value: crypto.webcrypto,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    for (const d of tmpDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
    tmpDirs = [];
  });

  it("normalizes volatile iOS container UUIDs while isolating distinct local, iCloud, Android, and desktop vaults", () => {
    const iosUuid1 =
      "capacitor://localhost/_capacitor_file_/var/mobile/Containers/Data/Application/7F8E9D0C-1A2B-3C4D-5E6F-708192A3B4C5/Documents/MyVault";
    const iosUuid2WithPrivateAndQuery =
      "capacitor://localhost/_capacitor_file_/private/var/mobile/Containers/Data/Application/9a8b7c6d-5e4f-3a2b-1c0d-e1f2a3b4c5d6/Documents/MyVault/?1798880000";
    const iosDifferentLocalVault =
      "capacitor://localhost/_capacitor_file_/var/mobile/Containers/Data/Application/9a8b7c6d-5e4f-3a2b-1c0d-e1f2a3b4c5d6/Documents/WorkVault";
    const iosICloudSameNameVault =
      "capacitor://localhost/_capacitor_file_/private/var/mobile/Library/Mobile Documents/iCloud~md~obsidian/Documents/MyVault/";

    const norm1 = normalizeVaultBasePath(iosUuid1);
    const norm2 = normalizeVaultBasePath(iosUuid2WithPrivateAndQuery);
    assert.equal(
      norm1,
      "capacitor://localhost/_capacitor_file_/var/mobile/Containers/Data/Application/<APPLE_CONTAINER_UUID>/Documents/MyVault"
    );
    assert.equal(
      norm1,
      norm2,
      "iOS App Store / TestFlight container UUID rotation must normalize to the exact same canonical path"
    );
    assert.equal(
      normalizeVaultBasePath(norm1),
      norm1,
      "normalizeVaultBasePath must be idempotent"
    );

    assert.notEqual(
      norm1,
      normalizeVaultBasePath(iosDifferentLocalVault),
      "Two different local vaults on the same iPhone must never collide"
    );
    assert.notEqual(
      norm1,
      normalizeVaultBasePath(iosICloudSameNameVault),
      "An On-My-iPhone vault and an iCloud Drive vault with the same name must never collide"
    );

    // Desktop & Android paths must remain intact (including folders named like UUIDs)
    const userFolderNamedLikeUuid =
      "/Users/alice/Documents/7F8E9D0C-1A2B-3C4D-5E6F-708192A3B4C5";
    assert.equal(
      normalizeVaultBasePath(userFolderNamedLikeUuid),
      userFolderNamedLikeUuid
    );
    assert.equal(
      normalizeVaultBasePath("C:\\Users\\alice\\Obsidian\\MyVault"),
      "C:\\Users\\alice\\Obsidian\\MyVault"
    );
    assert.equal(
      normalizeVaultBasePath(
        "http://localhost/_capacitor_file_/storage/emulated/0/Documents/MyVault"
      ),
      "http://localhost/_capacitor_file_/storage/emulated/0/Documents/MyVault"
    );
  });

  it("self-heals historical iOS UUID rotations: recovers last completed sync ID over aborted post-update ID, and prefers newer completed sync epoch", async () => {
    // Case A: User synced for months under UUID_OLD (id_healthy), then iOS updated to UUID_NEW,
    // which minted id_aborted and crashed mid-Step-1 before completing any sync.
    const dbA = createInMemoryInternalDBs() as any;
    const oldPath =
      "capacitor://localhost/_capacitor_file_/var/mobile/Containers/Data/Application/11111111-1111-1111-1111-111111111111/Documents/Notes";
    const newPath =
      "capacitor://localhost/_capacitor_file_/var/mobile/Containers/Data/Application/22222222-2222-2222-2222-222222222222/Documents/Notes";

    await dbA.vaultRandomIDMappingTbl.setItem(`path2id\t${oldPath}`, "id_healthy");
    await dbA.vaultRandomIDMappingTbl.setItem(`id2path\tid_healthy`, oldPath);
    await upsertLastSuccessSyncTimeByVault(dbA, "id_healthy", 1798800000000);
    await upsertPrevSyncRecordByVaultAndProfile(dbA, "id_healthy", "p1", {
      key: "note.md",
      keyRaw: "note.md",
      size: 42,
      sizeRaw: 42,
      mtimeCli: 1798800000000,
      mtimeSvr: 1798800000000,
    });

    // Simulate broken pre-fix launch on newPath that wrote partial folder record but never completed sync
    await dbA.vaultRandomIDMappingTbl.setItem(`path2id\t${newPath}`, "id_aborted");
    await dbA.vaultRandomIDMappingTbl.setItem(`id2path\tid_aborted`, newPath);
    await upsertPrevSyncRecordByVaultAndProfile(dbA, "id_aborted", "p1", {
      key: "create/",
      keyRaw: "create/",
      size: 0,
      sizeRaw: 0,
      mtimeCli: 1798850000000,
      mtimeSvr: 1798850000000,
    });

    const recoveredId = await resolveAndPersistVaultRandomID(
      dbA,
      normalizeVaultBasePath(newPath),
      "",
      { rawVaultBasePath: newPath }
    );
    assert.equal(
      recoveredId,
      "id_healthy",
      "Self-healing migration must recover completed sync history id_healthy over aborted post-rotation id_aborted"
    );

    // Subsequent iOS update to UUID_3 hits canonical key directly in O(1)
    const thirdPath =
      "capacitor://localhost/_capacitor_file_/private/var/mobile/Containers/Data/Application/33333333-3333-3333-3333-333333333333/Documents/Notes/";
    const afterThirdUpdate = await resolveAndPersistVaultRandomID(
      dbA,
      normalizeVaultBasePath(thirdPath),
      "",
      { rawVaultBasePath: thirdPath }
    );
    assert.equal(afterThirdUpdate, "id_healthy");

    // Case B: Both UUID_1 (id_epoch1) and UUID_2 (id_epoch2) completed full syncs, with id_epoch2 newer
    const dbB = createInMemoryInternalDBs() as any;
    await dbB.vaultRandomIDMappingTbl.setItem(`path2id\t${oldPath}`, "id_epoch1");
    await upsertLastSuccessSyncTimeByVault(dbB, "id_epoch1", 1780000000000);
    await dbB.vaultRandomIDMappingTbl.setItem(`path2id\t${newPath}`, "id_epoch2");
    await upsertLastSuccessSyncTimeByVault(dbB, "id_epoch2", 1798800000000);

    const pickedNewerEpoch = await resolveAndPersistVaultRandomID(
      dbB,
      normalizeVaultBasePath(newPath),
      "",
      { rawVaultBasePath: newPath }
    );
    assert.equal(
      pickedNewerEpoch,
      "id_epoch2",
      "Migration must keep the most recently completed sync epoch id_epoch2"
    );

    // Case C: Already-errored iOS device where id_crashed failed in Step 1 AND user also tapped Dry Run
    // (which in older builds stamped lastSuccessSyncMillis on id_crashed), while id_healthy has full history.
    const dbC = createInMemoryInternalDBs() as any;
    await dbC.vaultRandomIDMappingTbl.setItem(`path2id\t${oldPath}`, "id_healthy");
    await dbC.vaultRandomIDMappingTbl.setItem(`id2path\tid_healthy`, oldPath);
    await upsertLastSuccessSyncTimeByVault(dbC, "id_healthy", 1798700000000);
    for (const k of ["note1.md", "note2.md", "create/"]) {
      const entity = {
        key: k,
        keyRaw: k,
        size: k.endsWith("/") ? 0 : 20,
        sizeRaw: k.endsWith("/") ? 0 : 20,
        mtimeCli: 1798700000000,
        mtimeSvr: 1798700000000,
      };
      await upsertPrevSyncRecordByVaultAndProfile(dbC, "id_healthy", "p1", entity);
      if (k.endsWith(".md")) {
        await upsertFileContentHistoryByVaultAndProfile(
          dbC,
          "id_healthy",
          "p1",
          entity,
          new ArrayBuffer(20)
        );
      }
    }

    await dbC.vaultRandomIDMappingTbl.setItem(`path2id\t${newPath}`, "id_crashed");
    await dbC.vaultRandomIDMappingTbl.setItem(`id2path\tid_crashed`, newPath);
    await upsertPrevSyncRecordByVaultAndProfile(dbC, "id_crashed", "p1", {
      key: "create/",
      keyRaw: "create/",
      size: 0,
      sizeRaw: 0,
      mtimeCli: 1798870000000,
      mtimeSvr: 1798870000000,
    });
    await upsertLastFailedSyncTimeByVault(dbC, "id_crashed", 1798870000000);
    // Simulate legacy Dry Run falsely stamping lastSuccessSyncMillis after the Step-1 crash
    await upsertLastSuccessSyncTimeByVault(dbC, "id_crashed", 1798875000000);

    const selfHealedAfterDryRun = await resolveAndPersistVaultRandomID(
      dbC,
      normalizeVaultBasePath(newPath),
      "",
      { rawVaultBasePath: newPath }
    );
    assert.equal(
      selfHealedAfterDryRun,
      "id_healthy",
      "Self-healing must still recover id_healthy even if legacy Dry Run ran after Step-1 crash, and must purge id_crashed orphans"
    );
    const remainingPrevKeys = await dbC.prevSyncRecordsTbl.keys();
    assert.equal(
      remainingPrevKeys.some((k: string) => k.startsWith("id_crashed\t")),
      false,
      "Orphaned partial prevSync records from id_crashed must be cleaned up automatically"
    );
    assert.equal(
      await dbC.vaultRandomIDMappingTbl.getItem(`id2path\tid_crashed`),
      null
    );
  });

  it("preserves vaultRandomID across Obsidian vault rename/move via vault-scoped localStorage without colliding on new vaults at old path (#945)", async () => {
    const db = createInMemoryInternalDBs() as any;

    // 1. Initial vault creation at /Users/alice/OldVault
    const originalId = await resolveAndPersistVaultRandomID(
      db,
      "/Users/alice/OldVault",
      "",
      { rawVaultBasePath: "/Users/alice/OldVault" }
    );
    assert.ok(originalId.length > 0);

    // 2. Alice renames/moves vault inside Obsidian to /Users/alice/RenamedVault (Obsidian preserves per-vault localStorage)
    const movedId = await resolveAndPersistVaultRandomID(
      db,
      "/Users/alice/RenamedVault",
      "",
      {
        rawVaultBasePath: "/Users/alice/RenamedVault",
        vaultRandomIDFromLocalStorage: originalId,
      }
    );
    assert.equal(
      movedId,
      originalId,
      "Moving/renaming vault inside Obsidian must preserve vaultRandomID via vault-scoped localStorage"
    );

    // 3. Alice creates a brand-new unrelated vault at the vacated /Users/alice/OldVault path (fresh Obsidian appId -> empty localStorage)
    const brandNewVaultAtOldPathId = await resolveAndPersistVaultRandomID(
      db,
      "/Users/alice/OldVault",
      "",
      {
        rawVaultBasePath: "/Users/alice/OldVault",
        vaultRandomIDFromLocalStorage: "",
      }
    );
    assert.notEqual(
      brandNewVaultAtOldPathId,
      originalId,
      "A new vault later created at the vacated path must never collide with the moved vault's vaultRandomID"
    );
  });

  it("prevents deleted-file resurrection (#895) and encrypted equal errors on iOS after App update rotates container UUID", async () => {
    const password = "ios-uuid-rotation-rclone-pass";
    const deletedOnDesktopKey = "projects/deleted-on-desktop.md";
    const keptNoteKey =
      "create/remotely-save dev/oauth client secret discussion from rclone.md";
    const ts = 1700020000000;

    const iosDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-ios-uuid-rot-"));
    tmpDirs.push(iosDir);
    const { vault, fileManager } = createDiskBackedObsidianVault(
      iosDir,
      "IosVault"
    );
    await vault.adapter.writeBinary(
      deletedOnDesktopKey,
      bufferToArrayBuffer(Buffer.from("soon to be deleted on desktop", "utf8")),
      { mtime: ts, ctime: ts }
    );
    await vault.adapter.writeBinary(
      keptNoteKey,
      bufferToArrayBuffer(Buffer.from("# Kept Note\nLine 1\n", "utf8")),
      { mtime: ts, ctime: ts }
    );

    const fsRemote = new SimpleMemoryRemoteFs();
    const db = createInMemoryInternalDBs() as any;
    const expireFuture = Date.now() + 1000 * 60 * 60 * 24 * 180;
    const settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      serviceType: "webdav",
      password,
      encryptionMethod: "rclone-base64",
      conflictAction: "smart_conflict",
      protectModifyPercentage: 100,
      syncConfigDir: false,
      syncBookmarks: false,
      pro: {
        refreshToken: "rt",
        accessToken: "at",
        accessTokenExpiresInMs: 3600000,
        accessTokenExpiresAtTimeMs: Date.now() + 3600000,
        enabledProFeatures: [
          {
            featureName: "feature-smart_conflict",
            enableAtTimeMs: BigInt(Date.now() - 10000),
            expireAtTimeMs: BigInt(expireFuture),
          },
        ],
      },
    } as RemotelySavePluginSettings;

    // Simulate historical pre-fix iOS install that stored raw UUID_1 directly in vaultRandomIDMappingTbl!
    const rawIosPathBeforeUpdate =
      "capacitor://localhost/_capacitor_file_/var/mobile/Containers/Data/Application/AAAA1111-2222-3333-4444-555566667777/Documents/IosVault";
    const legacyVaultId = "legacy-ios-vault-id-before-update";
    await db.vaultRandomIDMappingTbl.setItem(
      `path2id\t${rawIosPathBeforeUpdate}`,
      legacyVaultId
    );
    await db.vaultRandomIDMappingTbl.setItem(
      `id2path\t${legacyVaultId}`,
      rawIosPathBeforeUpdate
    );

    const runIosSyncWithRawPath = async (rawIosResourcePath: string) => {
      const resolvedVaultId = await resolveAndPersistVaultRandomID(
        db,
        normalizeVaultBasePath(rawIosResourcePath),
        "",
        { rawVaultBasePath: rawIosResourcePath }
      );
      const fsLocal = new FakeFsLocal(
        vault as any,
        false,
        false,
        ".obsidian",
        "remotely-save",
        undefined,
        "obsidian",
        fileManager as any,
        true
      );
      const fsEncrypt = new FakeFsEncrypt(fsRemote, password, "rclone-base64");
      const errs: Error[] = [];
      try {
        await syncer(
          fsLocal,
          fsRemote,
          fsEncrypt,
          undefined,
          db,
          "manual",
          "profile-r2",
          resolvedVaultId,
          ".obsidian",
          settings,
          "0.5.26",
          async () => {},
          () => "protect error",
          () => {},
          async () => {},
          async (_s, err) => errs.push(err)
        );
      } finally {
        await fsEncrypt.closeResources();
      }
      assert.equal(errs.length, 0, errs.map((e) => e.message).join("; "));
      await upsertLastSuccessSyncTimeByVault(db, resolvedVaultId, Date.now());
      return resolvedVaultId;
    };

    // Sync 1: iOS pushes both encrypted notes under UUID_1
    const id1 = await runIosSyncWithRawPath(rawIosPathBeforeUpdate);
    assert.equal(id1, legacyVaultId);

    // Desktop deletes projects/deleted-on-desktop.md (and projects/ folder) on remote cloud
    const desktopRemoteClient = new FakeFsEncrypt(
      fsRemote,
      password,
      "rclone-base64"
    );
    try {
      await desktopRemoteClient.walk();
      await desktopRemoteClient.rm(deletedOnDesktopKey);
      await desktopRemoteClient.rm("projects/");
    } finally {
      await desktopRemoteClient.closeResources();
    }

    // Obsidian iOS updates from App Store -> container UUID rotates to UUID_2!
    const rawIosPathAfterAppUpdate =
      "capacitor://localhost/_capacitor_file_/private/var/mobile/Containers/Data/Application/BBBB8888-9999-AAAA-BBBB-CCCCDDDDEEEE/Documents/IosVault/?1798890000";

    // Sync 2: iOS must keep legacyVaultId, retain prevSync, and DELETE projects/deleted-on-desktop.md locally (NOT resurrect it!)
    const id2 = await runIosSyncWithRawPath(rawIosPathAfterAppUpdate);
    assert.equal(
      id2,
      legacyVaultId,
      "vaultRandomID must remain identical across iOS container UUID rotation"
    );
    assert.equal(
      await vault.adapter.exists(deletedOnDesktopKey),
      false,
      "File deleted on remote while iOS updated its container UUID must be deleted locally, NOT re-uploaded!"
    );
    assert.equal(await vault.adapter.exists(keptNoteKey), true);

    const verifyRemote = new FakeFsEncrypt(fsRemote, password, "rclone-base64");
    try {
      const remoteAfter = await verifyRemote.walk();
      assert.equal(
        remoteAfter.some((e) => e.key === deletedOnDesktopKey),
        false,
        "Deleted file must NOT be resurrected back onto remote storage (#895)"
      );
    } finally {
      await verifyRemote.closeResources();
    }
  });
});

import { strict as assert } from "assert";

import type { Entity } from "../src/baseTypes";
import {
  resolveVaultRandomID,
  shouldReuseVaultRandomID,
  type VaultRandomIDMappingStore,
} from "../src/localdb";
import { syncer } from "../pro/src/sync";

const UUID_A = "11111111-1111-1111-1111-111111111111";
const UUID_B = "22222222-2222-2222-2222-222222222222";

const pathWith = (uuid: string, vaultName: string) =>
  `capacitor://localhost/_capacitor_file_/var/mobile/Containers/Data/Application/${uuid}/Documents/${vaultName}`;

class InMemoryKV implements VaultRandomIDMappingStore {
  readonly map = new Map<string, string>();

  async getItem(key: string): Promise<string | null> {
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  async setItem(key: string, value: string): Promise<void> {
    this.map.set(key, value);
  }
}

const entity = (key: string, mtime: number, size: number): Entity => ({
  key,
  keyRaw: key,
  keyEnc: key,
  mtimeCli: mtime,
  mtimeSvr: mtime,
  size,
  sizeRaw: size,
  sizeEnc: size,
});

describe("shouldReuseVaultRandomID", () => {
  it("should reuse when the old path no longer exists", () => {
    assert.equal(
      shouldReuseVaultRandomID({
        storedPath: "/old/path",
        currentPath: "/new/path",
        oldPathExists: false,
      }),
      "reuse"
    );
  });

  it("should reuse when existence is unknown", () => {
    assert.equal(
      shouldReuseVaultRandomID({
        storedPath: "/old/path",
        currentPath: "/new/path",
        oldPathExists: undefined,
      }),
      "reuse"
    );
  });

  it("should create a new id when the old path still exists", () => {
    assert.equal(
      shouldReuseVaultRandomID({
        storedPath: "/old/path",
        currentPath: "/new/path",
        oldPathExists: true,
      }),
      "new"
    );
  });

  it("should reuse when the stored path is the current path", () => {
    assert.equal(
      shouldReuseVaultRandomID({
        storedPath: "/same/path",
        currentPath: "/same/path",
        oldPathExists: true,
      }),
      "reuse"
    );
  });
});

describe("resolveVaultRandomID", () => {
  it("should keep the data.json id even when the base path changes", async () => {
    const kv = new InMemoryKV();
    const firstPath = pathWith(UUID_A, "MyVault");
    const secondPath = pathWith(UUID_B, "MyVault");

    const idA = await resolveVaultRandomID(kv, firstPath, "stable-vault-id");
    const idB = await resolveVaultRandomID(kv, secondPath, "stable-vault-id");

    assert.equal(idA, "stable-vault-id");
    assert.equal(idB, "stable-vault-id");
    assert.equal(await kv.getItem(`path2id\t${secondPath}`), "stable-vault-id");
  });

  it("should reuse the existing path mapping when data.json has no id", async () => {
    const kv = new InMemoryKV();
    const path = pathWith(UUID_A, "MyVault");
    await kv.setItem(`path2id\t${path}`, "mapped-id");

    const id = await resolveVaultRandomID(kv, path, "");

    assert.equal(id, "mapped-id");
  });

  it("should create a new id when nothing is known about the vault", async () => {
    const kv = new InMemoryKV();
    const path = pathWith(UUID_A, "MyVault");

    const id = await resolveVaultRandomID(kv, path, "");

    assert.ok(id !== "");
    assert.equal(await kv.getItem(`path2id\t${path}`), id);
  });

  it("should give a copied vault a new id without overwriting the original mapping", async () => {
    const kv = new InMemoryKV();
    const originalPath = pathWith(UUID_A, "MyVault");
    const copyPath = pathWith(UUID_A, "MyVault-copy");
    await kv.setItem("id2path\toriginal-id", originalPath);
    await kv.setItem(`path2id\t${originalPath}`, "original-id");

    const copyID = await resolveVaultRandomID(
      kv,
      copyPath,
      "original-id",
      () => true
    );

    assert.notEqual(copyID, "original-id");
    assert.equal(await kv.getItem("id2path\toriginal-id"), originalPath);
    assert.equal(await kv.getItem(`id2path\t${copyID}`), copyPath);
    assert.equal(await kv.getItem(`path2id\t${copyPath}`), copyID);
  });

  it("should reuse the id for a moved vault when the old path is gone", async () => {
    const kv = new InMemoryKV();
    const oldPath = pathWith(UUID_A, "MyVault");
    const newPath = pathWith(UUID_B, "MyVault");
    await kv.setItem("id2path\tsame-id", oldPath);

    const id = await resolveVaultRandomID(kv, newPath, "same-id", () => false);

    assert.equal(id, "same-id");
    assert.equal(await kv.getItem(`id2path\tsame-id`), newPath);
  });
});

describe("sync plan with a stable data.json vault id", () => {
  const profileID = "main";
  const mtime = 1700000000000;
  const size = 12;

  const makePrevSyncDb = (vaultRandomID: string, prevSyncRecords: Entity[]) => {
    const prevSyncStore: Record<string, Entity> = {};
    for (const record of prevSyncRecords) {
      prevSyncStore[`${vaultRandomID}\t${profileID}\t${record.key}`] = record;
    }
    const syncPlanStore: Record<string, any> = {};
    return {
      prevSyncRecordsTbl: {
        getItems: async () => prevSyncStore,
      },
      syncPlansTbl: {
        setItem: async (key: string, value: any) => {
          syncPlanStore[key] = value;
        },
      },
      syncPlanStore,
    };
  };

  const runDrySync = async (
    vaultRandomID: string,
    prevSyncRecords: Entity[],
    localEntities: Entity[],
    remoteEntities: Entity[]
  ) => {
    // Obsidian exposes window.moment at runtime; the sync planner uses it only
    // for formatting timestamps. Provide a minimal stub for Node tests.
    const g = globalThis as any;
    if (g.window === undefined) {
      g.window = {};
    }
    if (g.window.moment === undefined) {
      g.window.moment = (x: any) => ({
        format: () => new Date(x).toISOString(),
        toISOString: () => new Date(x).toISOString(),
      });
    }

    const db = makePrevSyncDb(vaultRandomID, prevSyncRecords);
    let syncError: Error | undefined;
    const errNotifyFunc = async (_: string, error: Error) => {
      syncError = error;
    };
    const fsLocal = {
      walk: async () => localEntities,
    } as any;
    const fsRemote = {
      walk: async () => remoteEntities,
      walkPartial: async () => remoteEntities,
    } as any;
    const fsEncrypt = {
      innerFs: fsRemote,
      isPasswordOk: async () => ({
        ok: true,
        reason: "likely_no_password_both_sides",
      }),
      walk: async () => remoteEntities,
      encryptEntity: async (input: Entity) => ({
        ...input,
        keyEnc: input.keyRaw,
        sizeEnc: input.sizeRaw,
      }),
    } as any;

    const settings = {
      serviceType: "webdav",
      syncDirection: "bidirectional",
      conflictAction: "keep_newer",
      skipSizeLargerThan: -1,
      syncConfigDir: false,
      syncBookmarks: false,
      syncUnderscoreItems: false,
      ignorePaths: [],
      onlyAllowPaths: [],
      concurrency: 5,
      protectModifyPercentage: 50,
      pro: {
        refreshToken: "test-token",
        enabledProFeatures: [],
        accessToken: "",
        accessTokenExpiresInMs: 0,
        accessTokenExpiresAtTimeMs: 0,
        email: "",
      },
    } as any;

    await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt,
      undefined,
      db as any,
      "dry",
      profileID,
      vaultRandomID,
      ".obsidian",
      settings,
      "0.5.25",
      async () => {},
      () => "",
      () => {},
      undefined,
      errNotifyFunc,
      undefined,
      undefined
    );

    if (syncError !== undefined) {
      throw syncError;
    }

    const records = Object.values(db.syncPlanStore);
    assert.ok(records.length > 0, "expected at least one sync plan record");
    const last = records[records.length - 1] as { syncPlan: string };
    return JSON.parse(last.syncPlan) as Record<string, any>;
  };

  it("should delete a locally-unchanged file whose remote copy was deleted", async () => {
    const kv = new InMemoryKV();
    const firstPath = pathWith(UUID_A, "MyVault");
    const secondPath = pathWith(UUID_B, "MyVault");

    // The data.json id stays stable even though the path changes underneath.
    const vaultRandomID = await resolveVaultRandomID(kv, firstPath, "stable-vault-id");
    const recoveredID = await resolveVaultRandomID(kv, secondPath, "stable-vault-id");
    assert.equal(recoveredID, vaultRandomID);

    const note = entity("note-01.md", mtime, size);
    const keep = entity("keep.md", mtime, size);
    const prevSyncNote = entity("note-01.md", mtime, size);

    const plan = await runDrySync(recoveredID, [prevSyncNote], [note, keep], [keep]);
    assert.equal(
      plan["note-01.md"].decision,
      "remote_is_deleted_thus_also_delete_local"
    );
  });

  it("should still upload a note created offline while deleting the remote-deleted one", async () => {
    const keep = entity("keep.md", mtime, size);
    const oldNote = entity("note-01.md", mtime, size);
    const newNote = entity("note-02.md", mtime + 1000, size);
    const prevSyncOldNote = entity("note-01.md", mtime, size);

    const plan = await runDrySync(
      "stable-vault-id",
      [prevSyncOldNote],
      [oldNote, newNote, keep],
      [keep]
    );

    assert.equal(
      plan["note-01.md"].decision,
      "remote_is_deleted_thus_also_delete_local"
    );
    assert.equal(plan["note-02.md"].decision, "local_is_created_then_push");
  });
});

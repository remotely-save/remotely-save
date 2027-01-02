// @ts-ignore
import {
  createDiskBackedObsidianVault,
  createInMemoryInternalDBs,
  obsidianMockModule,
} from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { EMECipher, AESCipherBlock } from "@fyears/eme";
import { Cipher as RawRCloneCipher } from "@fyears/rclone-crypt";
import { base64url } from "rfc4648";

import type {
  CipherMethodType,
  Entity,
  RemotelySavePluginSettings,
  S3Config,
} from "../../src/baseTypes";
import { CipherRclone } from "../../src/encryptRClone";
import { FakeFs } from "../../src/fsAll";
import { fixEntityListCasesInplace as fixDropboxCasesInplace } from "../../src/fsDropbox";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
import { DEFAULT_S3_CONFIG, FakeFsS3 } from "../../src/fsS3";
import {
  getAllPrevSyncRecordsByVaultAndProfile,
} from "../../src/localdb";
import { DEFAULT_SETTINGS } from "../../src/main";
import {
  DEFAULT_FILE_NAME_FOR_METADATAONREMOTE,
  DEFAULT_FILE_NAME_FOR_METADATAONREMOTE2,
} from "../../src/metadataOnRemote";
import { bufferToArrayBuffer } from "../../src/misc";
import { MERGABLE_SIZE } from "../src/baseTypesPro";
import { isMergable } from "../src/conflictLogic";
import { getFileContentHistoryByVaultAndProfile } from "../src/localdb";
import { syncer } from "../src/sync";

class InMemoryRemoteFs extends FakeFs {
  kind = "memory-remote";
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
    const out: Entity[] = [];
    for (const [k, v] of this.entries.entries()) {
      out.push(this.toEntity(k, v));
    }
    return out;
  }

  async walkPartial(): Promise<Entity[]> {
    const all = await this.walk();
    return all.slice(0, 10);
  }

  async stat(key: string): Promise<Entity> {
    const item = this.entries.get(key);
    if (!item) {
      throw new Error(`Remote ENOENT: ${key}`);
    }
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
    const copy = content.slice(0);
    const rec = {
      isFolder: false,
      content: copy,
      mtimeCli: mtime,
      mtimeSvr: mtime,
    };
    this.entries.set(key, rec);
    return this.toEntity(key, rec);
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    const item = this.entries.get(key);
    if (!item || item.isFolder) {
      throw new Error(`Remote ENOENT file: ${key}`);
    }
    return item.content.slice(0);
  }

  async rename(key1: string, key2: string): Promise<void> {
    const item = this.entries.get(key1);
    if (!item) {
      throw new Error(`Remote ENOENT rename: ${key1}`);
    }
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
    return "test-user";
  }

  async revokeAuth(): Promise<void> {}

  allowEmptyFile(): boolean {
    return true;
  }
}

function makeSmartConflictSettings(
  overrides: Partial<RemotelySavePluginSettings>
): RemotelySavePluginSettings {
  const expireFuture = Date.now() + 1000 * 60 * 60 * 24 * 180;
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    serviceType: "webdav",
    conflictAction: "smart_conflict",
    protectModifyPercentage: 100,
    concurrency: 3,
    syncConfigDir: false,
    syncBookmarks: false,
    pro: {
      refreshToken: "pro-refresh-token",
      accessToken: "pro-access-token",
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
    ...overrides,
  } as RemotelySavePluginSettings;
}

describe("Encrypted filename & Smart Conflict sync edge cases", function () {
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

  for (const method of ["rclone-base64", "openssl-base64"] as const) {
    it(`reads local decrypted path (never encrypted remote keyRaw) when recording equal files under smart_conflict + ${method}`, async () => {
      const password = "test-vault-e2ee-password";
      const targetKey =
        "create/remotely-save dev/oauth client secret discussion from rclone.md";
      const noteText =
        "# OAuth Client Secret Discussion\n\nNotes synced across iOS and desktop.\n";
      const noteBuf = Buffer.from(noteText, "utf8");

      const vaultDir = fs.mkdtempSync(
        path.join(os.tmpdir(), `rs-enc-equal-${method}-`)
      );
      tmpDirs.push(vaultDir);
      const { vault, fileManager } = createDiskBackedObsidianVault(
        vaultDir,
        "IosVault"
      );

      // Write local file and read back exact filesystem mtime
      await vault.adapter.writeBinary(
        targetKey,
        bufferToArrayBuffer(noteBuf),
        { mtime: 1700000000000, ctime: 1700000000000 }
      );
      const localStat = await vault.adapter.stat(targetKey);
      assert.ok(localStat, "Local file must exist");

      // Pre-populate encrypted remote with the exact same file & mtime (simulating second device / cleared prevSync DB)
      const fsRemote = new InMemoryRemoteFs();
      const seedEncrypt = new FakeFsEncrypt(fsRemote, password, method);
      try {
        await seedEncrypt.walk();
        await seedEncrypt.mkdir("create/", localStat.mtime, localStat.ctime);
        await seedEncrypt.mkdir(
          "create/remotely-save dev/",
          localStat.mtime,
          localStat.ctime
        );
        await seedEncrypt.writeFile(
          targetKey,
          bufferToArrayBuffer(noteBuf),
          localStat.mtime,
          localStat.ctime
        );
      } finally {
        await seedEncrypt.closeResources();
      }

      // Run full syncer with empty prevSyncRecordsTbl + smart_conflict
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
      const fsEncrypt = new FakeFsEncrypt(fsRemote, password, method);
      const db = createInMemoryInternalDBs();
      const settings = makeSmartConflictSettings({
        password,
        encryptionMethod: method,
      });

      const syncErrors: Error[] = [];
      try {
        await syncer(
          fsLocal,
          fsRemote,
          fsEncrypt,
          undefined,
          db as any,
          "manual",
          "profile-1",
          "vault-id-1",
          ".obsidian",
          settings,
          "0.5.26",
          async () => {},
          () => "protect error",
          () => {},
          async () => {},
          async (_s, err) => {
            syncErrors.push(err);
          }
        );
      } finally {
        await fsEncrypt.closeResources();
      }

      assert.equal(
        syncErrors.length,
        0,
        `Expected zero sync errors, got: ${syncErrors.map((e) => e.message).join("; ")}`
      );

      const prevRecords = await getAllPrevSyncRecordsByVaultAndProfile(
        db as any,
        "vault-id-1",
        "profile-1"
      );
      assert.ok(
        prevRecords.some((r) => r.key === targetKey),
        "prevSyncRecordsTbl must record decrypted file key"
      );

      const savedHistory = await getFileContentHistoryByVaultAndProfile(
        db as any,
        "vault-id-1",
        "profile-1",
        { key: targetKey, keyRaw: targetKey, sizeRaw: noteBuf.byteLength }
      );
      assert.ok(savedHistory, "fileContentHistoryTbl must store decrypted content");
      assert.equal(
        Buffer.from(savedHistory!).toString("utf8"),
        noteText,
        "Stored smart_conflict base content must match local plaintext note"
      );
    });
  }

  it("does not crash or delete remote-only encrypted files on conflict_created_then_do_nothing (incremental_push_and_delete_only + smart_conflict)", async () => {
    const password = "push-only-e2ee-password";
    const localNoteKey = "local-folder/local-note.md";
    const remoteOnlyKey = "remote-only/never-pulled.md";

    const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-push-noop-"));
    tmpDirs.push(vaultDir);
    const { vault, fileManager } = createDiskBackedObsidianVault(
      vaultDir,
      "PushVault"
    );
    await vault.adapter.writeBinary(
      localNoteKey,
      bufferToArrayBuffer(Buffer.from("local content", "utf8")),
      { mtime: 1700001000000, ctime: 1700001000000 }
    );

    const fsRemote = new InMemoryRemoteFs();
    const seedEncrypt = new FakeFsEncrypt(fsRemote, password, "rclone-base64");
    try {
      await seedEncrypt.walk();
      await seedEncrypt.mkdir("remote-only/", 1700002000000, 1700002000000);
      await seedEncrypt.writeFile(
        remoteOnlyKey,
        bufferToArrayBuffer(Buffer.from("remote secret note", "utf8")),
        1700002000000,
        1700002000000
      );
    } finally {
      await seedEncrypt.closeResources();
    }

    const db = createInMemoryInternalDBs();
    const settings = makeSmartConflictSettings({
      password,
      encryptionMethod: "rclone-base64",
      syncDirection: "incremental_push_and_delete_only",
    });

    // Round 1 & Round 2 under incremental_push_and_delete_only
    for (let round = 1; round <= 2; round++) {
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
          db as any,
          "manual",
          "profile-push",
          "vault-push",
          ".obsidian",
          settings,
          "0.5.26",
          async () => {},
          () => "protect error",
          () => {},
          async () => {},
          async (_s, err) => {
            errs.push(err);
          }
        );
      } finally {
        await fsEncrypt.closeResources();
      }
      assert.equal(
        errs.length,
        0,
        `Round ${round} push_and_delete_only failed: ${errs.map((e) => e.message).join("; ")}`
      );
    }

    // Verify remote-only file was NOT falsely recorded in prevSync and NOT deleted on Round 2!
    const verifyEncrypt = new FakeFsEncrypt(fsRemote, password, "rclone-base64");
    try {
      const remoteEntities = await verifyEncrypt.walk();
      assert.ok(
        remoteEntities.some((e) => e.key === remoteOnlyKey),
        "Remote-only encrypted file must NOT be deleted on subsequent incremental_push_and_delete_only sync!"
      );
    } finally {
      await verifyEncrypt.closeResources();
    }
  });

  it("returns decrypted folder key from FakeFsEncrypt.mkdir in rclone-base64 mode so folder deletions sync cleanly", async () => {
    const password = "folder-key-rclone-pass";
    const fsRemote = new InMemoryRemoteFs();
    const fsEncrypt = new FakeFsEncrypt(fsRemote, password, "rclone-base64");
    try {
      await fsEncrypt.walk();
      const created = await fsEncrypt.mkdir(
        "create/remotely-save dev/",
        1700003000000,
        1700003000000
      );
      assert.equal(
        created.key,
        "create/remotely-save dev/",
        "FakeFsEncrypt.mkdir must return decrypted folder key, not encrypted keyEnc"
      );
      assert.notEqual(
        created.keyEnc,
        "create/remotely-save dev/",
        "keyEnc must hold the RClone-encrypted folder path"
      );
      assert.equal(created.keyEnc, created.keyRaw);
    } finally {
      await fsEncrypt.closeResources();
    }

    // End-to-end: push new local folder+file -> delete folder+file on remote -> next sync must delete folder locally instead of resurrecting it
    const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-enc-mkdir-"));
    tmpDirs.push(vaultDir);
    const { vault, fileManager } = createDiskBackedObsidianVault(
      vaultDir,
      "FolderVault"
    );
    await vault.adapter.writeBinary(
      "keep.md",
      bufferToArrayBuffer(Buffer.from("keep", "utf8")),
      { mtime: 1700003000000, ctime: 1700003000000 }
    );
    await vault.adapter.mkdir("sub/nested");
    await vault.adapter.writeBinary(
      "sub/nested/temp.md",
      bufferToArrayBuffer(Buffer.from("temp", "utf8")),
      { mtime: 1700003000000, ctime: 1700003000000 }
    );

    const remote2 = new InMemoryRemoteFs();
    const db = createInMemoryInternalDBs();
    const settings = makeSmartConflictSettings({
      password,
      encryptionMethod: "rclone-base64",
    });

    const runOneSync = async () => {
      const fsLocal = new FakeFsLocal(
        vault as any,
        false,
        false,
        ".obsidian",
        "remotely-save",
        undefined,
        "obsidian",
        fileManager as any,
        false
      );
      const enc = new FakeFsEncrypt(remote2, password, "rclone-base64");
      const errs: Error[] = [];
      try {
        await syncer(
          fsLocal,
          remote2,
          enc,
          undefined,
          db as any,
          "manual",
          "p1",
          "v1",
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
        await enc.closeResources();
      }
      assert.equal(errs.length, 0, errs.map((e) => e.message).join("; "));
    };

    // Sync 1: push keep.md + sub/ + sub/nested/ + sub/nested/temp.md
    await runOneSync();

    // Delete sub/nested/temp.md, sub/nested/, sub/ on remote
    const deleter = new FakeFsEncrypt(remote2, password, "rclone-base64");
    try {
      await deleter.walk();
      await deleter.rm("sub/nested/temp.md");
      await deleter.rm("sub/nested/");
      await deleter.rm("sub/");
    } finally {
      await deleter.closeResources();
    }

    // Sync 2: local sub/nested/ and sub/ must be deleted (not resurrected due to encrypted key in prevSync!)
    await runOneSync();
    assert.equal(await vault.adapter.exists("sub/nested/temp.md"), false);
    assert.equal(await vault.adapter.exists("sub/nested"), false);
    assert.equal(await vault.adapter.exists("sub"), false);
  });

  it("handles isPasswordOk() cleanly on wrong password, method mismatch, stray .DS_Store/metadata files, and forged PKCS#7 padding", async () => {
    const fsRemote = new InMemoryRemoteFs();
    const ts = 1700004000000;

    // Seed stray .DS_Store and legacy unencrypted metadata file BEFORE real encrypted file
    await fsRemote.writeFile(".DS_Store", new ArrayBuffer(12), ts, ts);
    await fsRemote.writeFile(
      DEFAULT_FILE_NAME_FOR_METADATAONREMOTE,
      new ArrayBuffer(20),
      ts,
      ts
    );
    await fsRemote.writeFile(
      DEFAULT_FILE_NAME_FOR_METADATAONREMOTE2,
      new ArrayBuffer(20),
      ts,
      ts
    );

    const seed = new FakeFsEncrypt(fsRemote, "correct-password", "rclone-base64");
    try {
      await seed.walk();
      await seed.writeFile(
        " unicode 中文 👨‍👩‍👧‍👦.md",
        bufferToArrayBuffer(Buffer.from("hello", "utf8")),
        ts,
        ts
      );
    } finally {
      await seed.closeResources();
    }

    // 1. Correct password succeeds despite leading .DS_Store & legacy metadata files, without setting hasCacheMap prematurely
    const okEnc = new FakeFsEncrypt(fsRemote, "correct-password", "rclone-base64");
    try {
      const checkOk = await okEnc.isPasswordOk();
      assert.deepEqual(checkOk, { ok: true, reason: "password_matched" });
      assert.equal(
        okEnc.hasCacheMap,
        false,
        "isPasswordOk() must not mark full walk cacheMap ready"
      );
      const walked = await okEnc.walk();
      assert.equal(walked.length, 1);
      assert.equal(walked[0].key, " unicode 中文 👨‍👩‍👧‍👦.md");
    } finally {
      await okEnc.closeResources();
    }

    // 2. Wrong password returns { ok: false, reason: ... } rather than throwing uncaught "error" string
    const wrongEnc = new FakeFsEncrypt(fsRemote, "wrong-password", "rclone-base64");
    try {
      const checkWrong = await wrongEnc.isPasswordOk();
      assert.equal(checkWrong.ok, false);
      assert.equal(
        checkWrong.reason,
        "password_or_method_not_matched_or_remote_not_encrypted"
      );
    } finally {
      await wrongEnc.closeResources();
    }

    // 3. Method mismatch (local openssl-base64 vs remote rclone-base64) returns encryption_method_not_matched cleanly
    const mismatchEnc = new FakeFsEncrypt(
      fsRemote,
      "correct-password",
      "openssl-base64"
    );
    const checkMismatch = await mismatchEnc.isPasswordOk();
    assert.deepEqual(checkMismatch, {
      ok: false,
      reason: "encryption_method_not_matched",
    });

    // 4. Unknown method returns unknown_encryption_method cleanly
    const unknownEnc = new FakeFsEncrypt(fsRemote, "correct-password", "unknown");
    const checkUnknown = await unknownEnc.isPasswordOk();
    assert.deepEqual(checkUnknown, {
      ok: false,
      reason: "unknown_encryption_method",
    });

    // 5. Forged RClone ciphertext that passes PKCS#7 unpadding (ends in 0x01) but decodes to invalid UTF-8 / control chars MUST be rejected!
    const rawCipher = new RawRCloneCipher("base64");
    await rawCipher.key("forged-test-pass", "");
    const eme = new EMECipher(new AESCipherBlock(rawCipher.nameKey));

    // Craft 16-byte plaintext with invalid UTF-8 (0xff, 0xfe) + PKCS#7 1-byte pad (0x01)
    const badUtf8Padded = new Uint8Array(16).fill(0x61);
    badUtf8Padded[0] = 0xff;
    badUtf8Padded[1] = 0xfe;
    badUtf8Padded[15] = 0x01; // valid 1-byte PKCS#7 pad!
    const forgedBadUtf8Seg = base64url.stringify(
      await eme.encrypt(rawCipher.nameTweak, badUtf8Padded),
      { pad: false }
    );

    // Craft 16-byte plaintext with ASCII NUL control char (0x00) + PKCS#7 1-byte pad (0x01)
    const ctrlCharPadded = new Uint8Array(16).fill(0x61);
    ctrlCharPadded[3] = 0x00;
    ctrlCharPadded[15] = 0x01;
    const forgedCtrlSeg = base64url.stringify(
      await eme.encrypt(rawCipher.nameTweak, ctrlCharPadded),
      { pad: false }
    );

    const forgedRemote = new InMemoryRemoteFs();
    await forgedRemote.writeFile(forgedBadUtf8Seg, new ArrayBuffer(32), ts, ts);
    const forgedEnc1 = new FakeFsEncrypt(
      forgedRemote,
      "forged-test-pass",
      "rclone-base64"
    );
    try {
      const res1 = await forgedEnc1.isPasswordOk();
      assert.equal(
        res1.ok,
        false,
        "Invalid UTF-8 bytes after PKCS#7 unpad must be rejected as bad filename decryption"
      );
      await assert.rejects(
        forgedEnc1.walk(),
        (err: unknown) => err instanceof Error && err.message.length > 0
      );
    } finally {
      await forgedEnc1.closeResources();
    }

    const forgedRemote2 = new InMemoryRemoteFs();
    await forgedRemote2.writeFile(forgedCtrlSeg, new ArrayBuffer(32), ts, ts);
    const forgedEnc2 = new FakeFsEncrypt(
      forgedRemote2,
      "forged-test-pass",
      "rclone-base64"
    );
    try {
      const res2 = await forgedEnc2.isPasswordOk();
      assert.equal(
        res2.ok,
        false,
        "Control characters after PKCS#7 unpad must be rejected as bad filename decryption"
      );
    } finally {
      await forgedEnc2.closeResources();
    }

    // 6. CipherRclone worker errors reject with actual Error objects (never raw "error" strings)
    const workerCipher = new CipherRclone("some-pass", 1);
    try {
      await assert.rejects(
        workerCipher.decryptNameByCallingWorker("not.valid.base64!"),
        (err: unknown) => err instanceof Error && typeof err.message === "string"
      );
      await assert.rejects(
        workerCipher.decryptContentByCallingWorker(new ArrayBuffer(5)),
        (err: unknown) => err instanceof Error && typeof err.message === "string"
      );
    } finally {
      workerCipher.closeResources();
    }
  });

  it("preserves case-sensitive RClone base64url parent segments on both key and keyRaw in Dropbox fixEntityListCasesInplace", async () => {
    const password = "dropbox-case-rclone-pass";
    const cipher = new CipherRclone(password, 1);
    try {
      const fullPlain = "create/remotely-save dev/oauth client secret discussion from rclone.md";
      const fullEnc = await cipher.encryptNameByCallingWorker(fullPlain);
      const [seg1, seg2, seg3] = fullEnc.split("/");

      // Simulate Dropbox filesListFolder returning exact case on folder names,
      // but lowercased parent path prefixes in child path_display
      const dropboxEntities: Entity[] = [
        {
          key: `${seg1}/`,
          keyRaw: `${seg1}/`,
          size: 0,
          sizeRaw: 0,
        },
        {
          key: `${seg1.toLowerCase()}/${seg2}/`,
          keyRaw: `${seg1.toLowerCase()}/${seg2}/`,
          size: 0,
          sizeRaw: 0,
        },
        {
          key: `${seg1.toLowerCase()}/${seg2.toLowerCase()}/${seg3}`,
          keyRaw: `${seg1.toLowerCase()}/${seg2.toLowerCase()}/${seg3}`,
          mtimeCli: 1700005000000,
          mtimeSvr: 1700005000000,
          size: 128,
          sizeRaw: 128,
        },
      ];

      fixDropboxCasesInplace(dropboxEntities);

      const fileEntity = dropboxEntities.find((e) => !e.key!.endsWith("/"))!;
      assert.equal(fileEntity.key, fullEnc);
      assert.equal(
        fileEntity.keyRaw,
        fullEnc,
        "fixEntityListCasesInplace must also update keyRaw so FakeFsEncrypt can decrypt case-sensitive base64url paths"
      );

      const decrypted = await cipher.decryptNameByCallingWorker(fileEntity.keyRaw);
      assert.equal(decrypted, fullPlain);
    } finally {
      cipher.closeResources();
    }
  });

  it("checks both local and remote sizes in isMergable and prefers plaintext size over ciphertext overhead", () => {
    const nearLimitPlain: Entity = {
      key: "note.md",
      keyRaw: "enc_note",
      size: MERGABLE_SIZE,
      sizeRaw: MERGABLE_SIZE + 288,
      sizeEnc: MERGABLE_SIZE + 288,
    };
    assert.equal(
      isMergable(nearLimitPlain),
      true,
      "Plaintext size === MERGABLE_SIZE must remain mergable despite encryption overhead"
    );

    const smallLocal: Entity = {
      key: "note.md",
      keyRaw: "note.md",
      size: 100,
      sizeRaw: 100,
    };
    const hugeRemote: Entity = {
      key: "note.md",
      keyRaw: "enc_note",
      size: undefined,
      sizeRaw: MERGABLE_SIZE * 5,
      sizeEnc: MERGABLE_SIZE * 5,
    };
    assert.equal(
      isMergable(smallLocal, hugeRemote),
      false,
      "Asymmetric conflict with huge remote markdown file must not attempt in-memory 3-way merge"
    );
  });

  it("runs 4-round Cloudflare R2 (FakeFsS3) + smart_conflict sync across plaintext, rclone-base64, and openssl-base64 (push -> iOS vaultRandomID reset equal -> 3-way merge -> delete)", async () => {
    const modes: Array<{ password: string; method: CipherMethodType }> = [
      { password: "", method: "rclone-base64" },
      { password: "r2-rclone-secret-pass", method: "rclone-base64" },
      { password: "r2-openssl-secret-pass", method: "openssl-base64" },
    ];

    const xmlEscape = (str: string) =>
      str
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

    const readReqBody = (req: http.IncomingMessage): Promise<Buffer> =>
      new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) =>
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
        );
        req.on("end", () => resolve(Buffer.concat(chunks)));
        req.on("error", reject);
      });

    for (const { password, method } of modes) {
      const s3Objects = new Map<
        string,
        { body: Buffer; mtimeSec: number; meta: Record<string, string> }
      >();
      let putRequests = 0;

      const srv = await new Promise<{
        origin: string;
        close: () => Promise<void>;
      }>((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
          const u = new URL(req.url || "/", "http://127.0.0.1");
          const pathname = decodeURIComponent(u.pathname);
          const bucketPrefix = "/r2-bucket";
          const key = pathname.startsWith(`${bucketPrefix}/`)
            ? pathname.slice(bucketPrefix.length + 1)
            : "";
          const body = await readReqBody(req);

          if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
            const prefix = u.searchParams.get("prefix") || "";
            const maxKeys = Number(u.searchParams.get("max-keys") || "1000");
            const entries = [...s3Objects.entries()]
              .filter(([k]) => k.startsWith(prefix))
              .slice(0, maxKeys);
            const contentsXml = entries.map(
              ([k, obj]) =>
                `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${new Date(
                  obj.mtimeSec * 1000
                ).toISOString()}</LastModified><ETag>"etag-${
                  obj.body.byteLength
                }"</ETag><Size>${obj.body.byteLength}</Size></Contents>`
            );
            res.writeHead(200, { "Content-Type": "application/xml" });
            res.end(
              `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contentsXml.join(
                ""
              )}</ListBucketResult>`
            );
            return;
          }

          if (req.method === "PUT" && key) {
            putRequests += 1;
            const meta: Record<string, string> = {};
            for (const [hk, hv] of Object.entries(req.headers)) {
              if (
                hk.toLowerCase().startsWith("x-amz-meta-") &&
                typeof hv === "string"
              ) {
                meta[hk.toLowerCase().slice("x-amz-meta-".length)] = hv;
              }
            }
            const mtimeSec = meta.mtime
              ? Math.floor(Number(meta.mtime))
              : Math.floor(Date.now() / 1000);
            s3Objects.set(key, { body, mtimeSec, meta });
            res.writeHead(200, { ETag: `"etag-${body.byteLength}"` });
            res.end();
            return;
          }

          if (req.method === "HEAD" && key) {
            const obj = s3Objects.get(key);
            if (!obj) {
              res.writeHead(404);
              res.end();
              return;
            }
            const headers: Record<string, string> = {
              "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
              ETag: `"etag-${obj.body.byteLength}"`,
            };
            for (const [mk, mv] of Object.entries(obj.meta)) {
              headers[`x-amz-meta-${mk}`] = mv;
            }
            // Simulate Cloudflare R2 omitting Content-Length on HEAD
            res.removeHeader("Content-Length");
            res.writeHead(200, headers);
            res.end();
            return;
          }

          if (req.method === "GET" && key) {
            const obj = s3Objects.get(key);
            if (!obj) {
              res.writeHead(404);
              res.end();
              return;
            }
            res.writeHead(200, {
              "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
              ETag: `"etag-${obj.body.byteLength}"`,
              "Content-Length": String(obj.body.byteLength),
            });
            res.end(obj.body);
            return;
          }

          if (req.method === "DELETE" && key) {
            s3Objects.delete(key);
            res.writeHead(204);
            res.end();
            return;
          }

          res.writeHead(404);
          res.end();
        });
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
          const addr = server.address();
          if (!addr || typeof addr === "string") {
            reject(new Error("Failed to bind R2 mock server"));
            return;
          }
          resolve({
            origin: `http://127.0.0.1:${addr.port}`,
            close: () => new Promise<void>((r) => server.close(() => r())),
          });
        });
      });

      const vaultDir = fs.mkdtempSync(
        path.join(os.tmpdir(), `rs-r2-e2e-${method}-${password ? "enc" : "plain"}-`)
      );
      tmpDirs.push(vaultDir);

      try {
        const { vault, fileManager } = createDiskBackedObsidianVault(
          vaultDir,
          "R2IosVault"
        );
        const targetKey =
          "create/remotely-save dev/oauth client secret discussion from rclone.md";
        const baseText = "Line 1\nLine 2\nLine 3\n";
        const baseSec = 1700010000;

        await vault.adapter.writeBinary(
          targetKey,
          bufferToArrayBuffer(Buffer.from(baseText, "utf8")),
          { mtime: baseSec * 1000, ctime: baseSec * 1000 }
        );
        await vault.adapter.writeBinary(
          "keep.md",
          bufferToArrayBuffer(Buffer.from("stay here", "utf8")),
          { mtime: baseSec * 1000, ctime: baseSec * 1000 }
        );

        const s3Config: S3Config = {
          ...structuredClone(DEFAULT_S3_CONFIG),
          s3Endpoint: srv.origin,
          s3Region: "auto",
          s3AccessKeyID: "r2-ak",
          s3SecretAccessKey: "r2-sk",
          s3BucketName: "r2-bucket",
          forcePathStyle: true,
          bypassCorsLocally: true,
          remotePrefix: "",
          useAccurateMTime: false,
          generateFolderObject: false,
        };
        const settings = makeSmartConflictSettings({
          serviceType: "s3",
          s3: s3Config,
          password,
          encryptionMethod: method,
        });
        const db = createInMemoryInternalDBs();

        const runR2Sync = async (vaultId: string) => {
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
          const fsRemote = new FakeFsS3(s3Config);
          const fsEncrypt = new FakeFsEncrypt(fsRemote, password, method);
          const errs: Error[] = [];
          try {
            await syncer(
              fsLocal,
              fsRemote,
              fsEncrypt,
              undefined,
              db as any,
              "manual",
              "s3-default-1",
              vaultId,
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
          assert.equal(
            errs.length,
            0,
            `R2 (${method}, enc=${password !== ""}) failed: ${errs.map((e) => e.message).join("; ")}`
          );
        };

        // Round 1: Initial push to Cloudflare R2
        await runR2Sync("ios-container-uuid-old");
        const putsAfterRound1 = putRequests;
        assert.ok(putsAfterRound1 >= 2);

        // Round 2: Simulate iOS Obsidian App update changing container path -> new vaultRandomID (empty prevSync, local == R2 equal!)
        await runR2Sync("ios-container-uuid-new");
        assert.equal(
          putRequests,
          putsAfterRound1,
          "Equal alignment after vaultRandomID reset must perform 0 uploads to R2"
        );

        // Round 3: Concurrent non-overlapping edits on iOS local AND R2 remote -> must 3-way merge cleanly using base saved in Round 2!
        const remoteEditHelper = new FakeFsEncrypt(
          new FakeFsS3(s3Config),
          password,
          method
        );
        try {
          await remoteEditHelper.walk();
          await remoteEditHelper.writeFile(
            targetKey,
            bufferToArrayBuffer(
              Buffer.from("Line 1\nLine 2\nLine 3 edited on R2\n", "utf8")
            ),
            (baseSec + 60) * 1000,
            baseSec * 1000
          );
        } finally {
          await remoteEditHelper.closeResources();
        }
        await vault.adapter.writeBinary(
          targetKey,
          bufferToArrayBuffer(
            Buffer.from("Line 1 edited on iOS\nLine 2\nLine 3\n", "utf8")
          ),
          { mtime: (baseSec + 120) * 1000, ctime: baseSec * 1000 }
        );

        await runR2Sync("ios-container-uuid-new");
        const mergedLocal = Buffer.from(
          await vault.adapter.readBinary(targetKey)
        ).toString("utf8");
        assert.equal(
          mergedLocal,
          "Line 1 edited on iOS\nLine 2\nLine 3 edited on R2\n",
          "3-way smart_conflict merge on R2 must cleanly combine local and remote edits without conflict markers"
        );

        // Round 4: Delete targetKey on R2 -> next sync deletes it locally without folder resurrection
        const remoteDeleter = new FakeFsEncrypt(
          new FakeFsS3(s3Config),
          password,
          method
        );
        try {
          await remoteDeleter.walk();
          await remoteDeleter.rm(targetKey);
        } finally {
          await remoteDeleter.closeResources();
        }
        await runR2Sync("ios-container-uuid-new");
        assert.equal(await vault.adapter.exists(targetKey), false);
        assert.equal(await vault.adapter.exists("keep.md"), true);
      } finally {
        await srv.close();
      }
    }
  });

  it("records complete remote prevSync metadata (sizeEnc, keyEnc, mtimeSvr) and clears stale fileContentHistory on non-mergable smart_conflict (.dup)", async () => {
    const password = "dup-prevsync-rclone-pass";
    const binKey = "assets/diagram.bin";
    const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-dup-meta-"));
    tmpDirs.push(vaultDir);
    const { vault, fileManager } = createDiskBackedObsidianVault(
      vaultDir,
      "DupMetaVault"
    );

    // Local version of diagram.bin (10 bytes)
    await vault.adapter.writeBinary(
      binKey,
      bufferToArrayBuffer(Buffer.from("local-0123", "utf8")),
      { mtime: 1700050000000, ctime: 1700050000000 }
    );

    // Remote version of diagram.bin (different size: 16 bytes, AND distinct mtimeSvr vs mtimeCli!)
    const fsRemote = new InMemoryRemoteFs();
    const seedEnc = new FakeFsEncrypt(fsRemote, password, "rclone-base64");
    try {
      await seedEnc.walk();
      await seedEnc.mkdir("assets/", 1700040000000, 1700040000000);
      const written = await seedEnc.writeFile(
        binKey,
        bufferToArrayBuffer(Buffer.from("remote-012345678", "utf8")),
        1700040000000,
        1700040000000
      );
      // Simulate server upload timestamp mtimeSvr differing from client mtimeCli
      const rawEntry = fsRemote.entries.get(written.keyRaw)!;
      rawEntry.mtimeCli = 1700040000000;
      rawEntry.mtimeSvr = 1700045000000;
    } finally {
      await seedEnc.closeResources();
    }

    const db = createInMemoryInternalDBs();
    const settings = makeSmartConflictSettings({
      password,
      encryptionMethod: "rclone-base64",
    });

    const runSync = async () => {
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
          db as any,
          "manual",
          "p-dup",
          "v-dup",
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
    };

    // Sync 1: Resolves conflict via tryDuplicateFile -> creates assets/diagram.dup.bin + downloads assets/diagram.bin
    await runSync();
    assert.equal(await vault.adapter.exists(binKey), true);
    assert.equal(await vault.adapter.exists("assets/diagram.dup.bin"), true);

    const prevAfterDup = await getAllPrevSyncRecordsByVaultAndProfile(
      db as any,
      "v-dup",
      "p-dup"
    );
    const binPrev = prevAfterDup.find((r) => r.key === binKey);
    assert.ok(binPrev, "prevSync for downloaded conflict target must exist");
    assert.ok(
      binPrev!.sizeEnc !== undefined && binPrev!.sizeEnc > 16,
      "prevSync for downloaded encrypted conflict file must retain remote sizeEnc"
    );
    assert.equal(
      binPrev!.mtimeSvr,
      1700045000000,
      "prevSync must retain remote server mtimeSvr so next sync sees remoteEqualPrevSync === true"
    );

    // Sync 2: Neither side changed -> must NOT create assets/diagram.dup.dup.bin!
    await runSync();
    assert.equal(
      await vault.adapter.exists("assets/diagram.dup.dup.bin"),
      false,
      "Subsequent sync without changes must see equal state and never spawn .dup.dup"
    );
  });

  it("clears stale fileContentHistoryTbl entry when a previously mergable .md note grows beyond MERGABLE_SIZE (> 1 MiB)", async () => {
    const password = "grow-over-1mb-rclone-pass";
    const noteKey = "notes/growing-doc.md";
    const vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-grow-1mb-"));
    tmpDirs.push(vaultDir);
    const { vault, fileManager } = createDiskBackedObsidianVault(
      vaultDir,
      "GrowVault"
    );

    await vault.adapter.writeBinary(
      noteKey,
      bufferToArrayBuffer(Buffer.from("small initial base v1\n", "utf8")),
      { mtime: 1700060000000, ctime: 1700060000000 }
    );

    const fsRemote = new InMemoryRemoteFs();
    const db = createInMemoryInternalDBs();
    const settings = makeSmartConflictSettings({
      password,
      encryptionMethod: "rclone-base64",
    });

    const runSync = async () => {
      const fsLocal = new FakeFsLocal(
        vault as any,
        false,
        false,
        ".obsidian",
        "remotely-save",
        undefined,
        "obsidian",
        fileManager as any,
        false
      );
      const fsEncrypt = new FakeFsEncrypt(fsRemote, password, "rclone-base64");
      const errs: Error[] = [];
      try {
        await syncer(
          fsLocal,
          fsRemote,
          fsEncrypt,
          undefined,
          db as any,
          "manual",
          "p-grow",
          "v-grow",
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
    };

    // Sync 1: small .md -> saved in fileContentHistoryTbl
    await runSync();
    const histAfterV1 = await getFileContentHistoryByVaultAndProfile(
      db as any,
      "v-grow",
      "p-grow",
      { key: noteKey, keyRaw: noteKey, sizeRaw: 22 }
    );
    assert.ok(histAfterV1, "Initial < 1 MiB markdown must store merge base");

    // Sync 2: grow note beyond MERGABLE_SIZE (1.1 MiB) and push -> stale V1 history must be cleared!
    const largeBuf = Buffer.alloc(MERGABLE_SIZE + 100 * 1024, 0x61);
    await vault.adapter.writeBinary(noteKey, bufferToArrayBuffer(largeBuf), {
      mtime: 1700065000000,
      ctime: 1700060000000,
    });
    await runSync();

    const histAfterLargePush = await getFileContentHistoryByVaultAndProfile(
      db as any,
      "v-grow",
      "p-grow",
      { key: noteKey, keyRaw: noteKey, sizeRaw: largeBuf.byteLength }
    );
    assert.equal(
      histAfterLargePush,
      null,
      "Stale pre-1MiB merge base must be cleared when .md file grows past MERGABLE_SIZE"
    );
  });
});

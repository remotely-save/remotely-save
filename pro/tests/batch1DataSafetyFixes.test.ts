import {
  createDiskBackedObsidianVault,
  createInMemoryInternalDBs,
  setObsidianUrlRewrites,
} from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

import {
  DEFAULT_DEBUG_FOLDER,
  type Entity,
  type RemotelySavePluginSettings,
  type SyncTriggerSourceType,
} from "../../src/baseTypes";
import { exportVaultSyncPlansToFiles } from "../../src/debugMode";
import { FakeFs } from "../../src/fsAll";
import { DEFAULT_DROPBOX_CONFIG, FakeFsDropbox } from "../../src/fsDropbox";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
import { DEFAULT_WEBDAV_CONFIG, FakeFsWebdav } from "../../src/fsWebdav";
import {
  getAllPrevSyncRecordsByVaultAndProfile,
  upsertPrevSyncRecordByVaultAndProfile,
} from "../../src/localdb";
import { DEFAULT_SETTINGS } from "../../src/main";
import { bufferToArrayBuffer } from "../../src/misc";
import {
  DEFAULT_GOOGLEDRIVE_CONFIG,
  FakeFsGoogleDrive,
} from "../src/fsGoogleDrive";
import type { SyncPlanType } from "../src/sync";
import { syncer } from "../src/sync";

function listenRandomPort(handler: http.RequestListener): Promise<{
  server: http.Server;
  origin: string;
  close: () => Promise<void>;
}> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind random port"));
        return;
      }
      resolve({
        server,
        origin: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((res) => {
            server.close(() => res());
          }),
      });
    });
  });
}

function readReqBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) =>
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    );
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function xmlEscape(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * In-memory remote FakeFs supporting configurable OneDrive-like emptyFile="skip"
 * (`synthesizedFile: true`), mid-sync failure injection after N writes, and rm failure injection.
 */
class ControllableRemoteFs extends FakeFs {
  kind = "controllable-remote";
  files = new Map<string, { buf: Buffer; mtime: number }>();
  folders = new Set<string>();
  skipEmptyFiles = false;
  failWriteAfterCount: number | null = null;
  failReadAfterCount: number | null = null;
  writeAttempts = 0;
  readAttempts = 0;

  async walk(): Promise<Entity[]> {
    const out: Entity[] = [];
    for (const folder of [...this.folders].sort()) {
      out.push({
        key: folder,
        keyRaw: folder,
        size: 0,
        sizeRaw: 0,
        mtimeCli: 1700000000000,
        mtimeSvr: 1700000000000,
      });
    }
    for (const [k, v] of [...this.files.entries()].sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      out.push({
        key: k,
        keyRaw: k,
        mtimeCli: v.mtime,
        mtimeSvr: v.mtime,
        size: v.buf.byteLength,
        sizeRaw: v.buf.byteLength,
        synthesizedFile: false,
      });
    }
    return out;
  }

  async walkPartial(): Promise<Entity[]> {
    return (await this.walk()).slice(0, 5);
  }

  async stat(key: string): Promise<Entity> {
    if (key.endsWith("/")) {
      if (!this.folders.has(key)) {
        throw new Error(`Folder not found: ${key}`);
      }
      return {
        key,
        keyRaw: key,
        size: 0,
        sizeRaw: 0,
        mtimeCli: 1700000000000,
        mtimeSvr: 1700000000000,
      };
    }
    const item = this.files.get(key);
    if (!item) {
      throw new Error(`File not found: ${key}`);
    }
    return {
      key,
      keyRaw: key,
      mtimeCli: item.mtime,
      mtimeSvr: item.mtime,
      size: item.buf.byteLength,
      sizeRaw: item.buf.byteLength,
      synthesizedFile: false,
    };
  }

  async mkdir(key: string, mtime?: number): Promise<Entity> {
    const k = key.endsWith("/") ? key : `${key}/`;
    this.folders.add(k);
    return {
      key: k,
      keyRaw: k,
      size: 0,
      sizeRaw: 0,
      mtimeCli: mtime ?? 1700000000000,
      mtimeSvr: mtime ?? 1700000000000,
    };
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    if (content.byteLength === 0 && this.skipEmptyFiles) {
      // Exact contract of FakeFsOnedrive / FakeFsOnedriveFull with emptyFile="skip"
      return {
        key,
        keyRaw: key,
        mtimeCli: mtime,
        mtimeSvr: mtime,
        ctimeCli: ctime,
        size: 0,
        sizeRaw: 0,
        synthesizedFile: true,
      };
    }
    this.writeAttempts += 1;
    if (
      this.failWriteAfterCount !== null &&
      this.writeAttempts > this.failWriteAfterCount
    ) {
      throw new Error("Simulated HTTP 429 / B2 rate limit exceeded");
    }
    this.files.set(key, {
      buf: Buffer.from(content),
      mtime,
    });
    return {
      key,
      keyRaw: key,
      mtimeCli: mtime,
      mtimeSvr: mtime,
      size: content.byteLength,
      sizeRaw: content.byteLength,
      synthesizedFile: false,
    };
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    this.readAttempts += 1;
    if (
      this.failReadAfterCount !== null &&
      this.readAttempts > this.failReadAfterCount
    ) {
      throw new Error("Simulated HTTP 429 / B2 download rate limit exceeded");
    }
    const item = this.files.get(key);
    if (!item) {
      throw new Error(`File not found: ${key}`);
    }
    return bufferToArrayBuffer(item.buf);
  }

  async rename(key1: string, key2: string): Promise<void> {
    const item = this.files.get(key1);
    if (!item) {
      throw new Error(`File not found: ${key1}`);
    }
    this.files.set(key2, item);
    this.files.delete(key1);
  }

  async rm(key: string): Promise<void> {
    if (key.endsWith("/")) {
      this.folders.delete(key);
    } else {
      this.files.delete(key);
    }
  }

  async checkConnect(): Promise<boolean> {
    return true;
  }

  async getUserDisplayName(): Promise<string> {
    return "test-user";
  }

  async revokeAuth(): Promise<void> {}

  allowEmptyFile(): boolean {
    return !this.skipEmptyFiles;
  }
}

async function runSyncOnce(opts: {
  fsLocal: FakeFs;
  fsRemote: FakeFs;
  db: ReturnType<typeof createInMemoryInternalDBs>;
  settings?: Partial<RemotelySavePluginSettings>;
  triggerSource?: SyncTriggerSourceType;
  vaultRandomID?: string;
  profileID?: string;
}): Promise<{ error: Error | null }> {
  const settings: RemotelySavePluginSettings = {
    ...DEFAULT_SETTINGS,
    serviceType: "s3",
    concurrency: 1,
    protectModifyPercentage: 50,
    syncDirection: "bidirectional",
    conflictAction: "keep_newer",
    ...opts.settings,
  };
  const fsEncrypt = new FakeFsEncrypt(
    opts.fsRemote,
    settings.password ?? "",
    settings.encryptionMethod ?? "rclone-base64"
  );
  let capturedError: Error | null = null;
  await syncer(
    opts.fsLocal,
    opts.fsRemote,
    fsEncrypt,
    undefined,
    opts.db,
    opts.triggerSource ?? "manual",
    opts.profileID ?? `${settings.serviceType}-default-1`,
    opts.vaultRandomID ?? "vault-batch1-test",
    ".obsidian",
    settings,
    "0.5.27",
    async () => {},
    (pct, mod, total) =>
      `Abort! changing files >= ${pct}% (${mod}/${total}=${((100 * mod) / total).toFixed(1)}%)`,
    () => {},
    undefined,
    async (_s, err) => {
      capturedError = err;
    }
  );
  return { error: capturedError };
}

async function writeLocalText(
  fsLocal: FakeFsLocal,
  relPath: string,
  text: string,
  mtime: number
): Promise<void> {
  const buf = Buffer.from(text, "utf8");
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  await fsLocal.writeFile(relPath, ab, mtime, mtime);
}

describe("Batch 1 P0 data-safety & memory regression fixes (#989, #1127, #960, #1222, #1144)", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rs-batch1-"));
  });

  afterEach(() => {
    setObsidianUrlRewrites([]);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("#989: OneDrive emptyFile='skip' never deletes newly created 0-byte local notes nor overwrites truncated 0-byte local notes across repeated syncs", async () => {
    const vaultDir = path.join(tmpRoot, "vault-989");
    fs.mkdirSync(vaultDir, { recursive: true });
    const { vault, fileManager } = createDiskBackedObsidianVault(vaultDir);
    const fsLocal = new FakeFsLocal(
      vault,
      false,
      false,
      ".obsidian",
      "remotely-save",
      undefined,
      "system",
      fileManager
    );
    const fsRemote = new ControllableRemoteFs();
    fsRemote.skipEmptyFiles = true;
    const db = createInMemoryInternalDBs();

    // 1. User creates a brand-new 0-byte note ("Untitled.md") and two non-empty notes ("Notes.md", "Other.md")
    await writeLocalText(fsLocal, "Untitled.md", "", 1710000001000);
    await writeLocalText(fsLocal, "Notes.md", "Initial body", 1710000001000);
    await writeLocalText(fsLocal, "Other.md", "Keep me", 1710000001000);

    // Sync #1 (e.g. triggered by Sync on Save right after creating Untitled.md)
    const r1 = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      settings: { serviceType: "onedrive" },
    });
    assert.equal(r1.error, null);
    assert.equal(fsRemote.files.has("Untitled.md"), false);
    assert.equal(fsRemote.files.has("Notes.md"), true);

    // Sync #2 (e.g. next Sync on Save / scheduled sync while Untitled.md is still 0 bytes)
    const r2 = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      settings: { serviceType: "onedrive" },
    });
    assert.equal(r2.error, null);
    assert.equal(
      fs.existsSync(path.join(vaultDir, "Untitled.md")),
      true,
      "0-byte newly created Untitled.md must NOT be deleted on subsequent syncs!"
    );

    // 2. Adversarial case: user clears previously synced Notes.md to 0 bytes locally
    await writeLocalText(fsLocal, "Notes.md", "", 1710000009000);

    // Sync #3 skips uploading 0-byte Notes.md; Sync #4 must NOT overwrite local 0-byte Notes.md with stale remote "Initial body"
    const r3 = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      settings: { serviceType: "onedrive" },
    });
    assert.equal(r3.error, null);
    const r4 = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      settings: { serviceType: "onedrive" },
    });
    assert.equal(r4.error, null);
    assert.equal(
      fs.readFileSync(path.join(vaultDir, "Notes.md"), "utf8"),
      "",
      "Truncated 0-byte local note must NOT be overwritten by stale non-empty remote version!"
    );

    // 3. Once user writes non-empty content into Untitled.md, it uploads and records prevSync normally
    await writeLocalText(fsLocal, "Untitled.md", "# Real Content", 1710000015000);
    const r5 = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      settings: { serviceType: "onedrive" },
    });
    assert.equal(r5.error, null);
    assert.equal(
      fsRemote.files.get("Untitled.md")?.buf.toString("utf8"),
      "# Real Content"
    );
  });

  it("#1127 (WebDAV): rm() propagates non-404 deletion failures to preserve prevSync (preventing deleted/moved folder resurrection) while treating 404 as idempotent success", async () => {
    // Spin up a minimal stateful WebDAV server where DELETE can be toggled to return 500 or 403
    const davFiles = new Map<string, { buf: Buffer; mtimeMs: number }>();
    const davFolders = new Set<string>(["/vault/"]);
    let failDeleteStatus: number | null = null;

    const srv = await listenRandomPort(async (req, res) => {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = decodeURIComponent(urlObj.pathname);

      if (req.method === "OPTIONS") {
        res.writeHead(200, { DAV: "1, 2", Allow: "OPTIONS, PROPFIND, GET, PUT, DELETE, MKCOL, MOVE" });
        res.end();
        return;
      }
      if (req.method === "MKCOL") {
        const dirPath = pathname.endsWith("/") ? pathname : `${pathname}/`;
        davFolders.add(dirPath);
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        const body = await readReqBody(req);
        davFiles.set(pathname, { buf: body, mtimeMs: 1710000000000 });
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "GET") {
        const f = davFiles.get(pathname);
        if (!f) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Length": String(f.buf.byteLength) });
        res.end(f.buf);
        return;
      }
      if (req.method === "DELETE") {
        if (failDeleteStatus !== null) {
          res.writeHead(failDeleteStatus);
          res.end("Delete failed");
          return;
        }
        const dirKey = pathname.endsWith("/") ? pathname : `${pathname}/`;
        const existedFile = davFiles.delete(pathname);
        let existedDir = davFolders.delete(dirKey);
        for (const k of [...davFiles.keys()]) {
          if (k.startsWith(dirKey)) {
            davFiles.delete(k);
            existedDir = true;
          }
        }
        for (const d of [...davFolders]) {
          if (d.startsWith(dirKey)) {
            davFolders.delete(d);
            existedDir = true;
          }
        }
        if (!existedFile && !existedDir) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "PROPFIND") {
        const depth = req.headers.depth ?? "1";
        const dirKey = pathname.endsWith("/") ? pathname : `${pathname}/`;
        const responses: string[] = [];

        if (davFiles.has(pathname)) {
          const f = davFiles.get(pathname)!;
          responses.push(`<d:response><d:href>${xmlEscape(encodeURI(pathname))}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${f.buf.byteLength}</d:getcontentlength><d:getlastmodified>${new Date(f.mtimeMs).toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
        } else if (davFolders.has(dirKey)) {
          responses.push(`<d:response><d:href>${xmlEscape(encodeURI(dirKey))}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getlastmodified>${new Date(1710000000000).toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
          if (depth !== "0") {
            for (const subDir of davFolders) {
              if (subDir !== dirKey && subDir.startsWith(dirKey)) {
                const rest = subDir.slice(dirKey.length);
                if (depth === "infinity" || !rest.slice(0, -1).includes("/")) {
                  responses.push(`<d:response><d:href>${xmlEscape(encodeURI(subDir))}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getlastmodified>${new Date(1710000000000).toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
                }
              }
            }
            for (const [fk, fv] of davFiles.entries()) {
              if (fk.startsWith(dirKey)) {
                const rest = fk.slice(dirKey.length);
                if (depth === "infinity" || !rest.includes("/")) {
                  responses.push(`<d:response><d:href>${xmlEscape(encodeURI(fk))}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${fv.buf.byteLength}</d:getcontentlength><d:getlastmodified>${new Date(fv.mtimeMs).toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`);
                }
              }
            }
          }
        } else {
          res.writeHead(404);
          res.end();
          return;
        }
        const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join("")}</d:multistatus>`;
        res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
        res.end(xml);
        return;
      }
      res.writeHead(405);
      res.end();
    });

    try {
      const vaultDir = path.join(tmpRoot, "vault-1127-dav");
      fs.mkdirSync(vaultDir, { recursive: true });
      const { vault, fileManager } = createDiskBackedObsidianVault(vaultDir);
      const fsLocal = new FakeFsLocal(
        vault,
        false,
        false,
        ".obsidian",
        "remotely-save",
        undefined,
        "system",
        fileManager
      );
      const webdavConfig = {
        ...DEFAULT_WEBDAV_CONFIG,
        address: srv.origin,
        remoteBaseDir: "vault",
        depth: "manual_1" as const,
      };
      const db = createInMemoryInternalDBs();

      await fsLocal.mkdir("OldFolder/");
      await writeLocalText(
        fsLocal,
        "OldFolder/moved.md",
        "Moved content",
        1710000000000
      );
      await writeLocalText(fsLocal, "keep.md", "Stay here", 1710000000000);

      // Sync #1: initial bidirectional sync
      const fsRemote1 = new FakeFsWebdav(webdavConfig, "vault", async () => {});
      fsRemote1.retrySleep = async () => {};
      const s1 = await runSyncOnce({
        fsLocal,
        fsRemote: fsRemote1,
        db,
        settings: { serviceType: "webdav", webdav: webdavConfig },
      });
      assert.equal(s1.error, null);
      assert.equal(davFiles.has("/vault/OldFolder/moved.md"), true);

      // Move OldFolder/moved.md -> NewFolder/moved.md locally and remove OldFolder
      await fsLocal.mkdir("NewFolder/");
      await writeLocalText(
        fsLocal,
        "NewFolder/moved.md",
        "Moved content",
        1710000005000
      );
      await fsLocal.rm("OldFolder/moved.md");
      await fsLocal.rm("OldFolder/");

      // Sync #2: remote DELETE fails with HTTP 500
      failDeleteStatus = 500;
      const fsRemote2 = new FakeFsWebdav(webdavConfig, "vault", async () => {});
      fsRemote2.retrySleep = async () => {};
      const s2 = await runSyncOnce({
        fsLocal,
        fsRemote: fsRemote2,
        db,
        settings: { serviceType: "webdav", webdav: webdavConfig },
      });
      assert.notEqual(
        s2.error,
        null,
        "WebDAV rm() HTTP 500 must surface an error rather than being silently swallowed"
      );

      // Sync #3: remote recovers (HTTP 204); OldFolder/moved.md must be deleted remotely, NEVER resurrected locally!
      failDeleteStatus = null;
      const fsRemote3 = new FakeFsWebdav(webdavConfig, "vault", async () => {});
      fsRemote3.retrySleep = async () => {};
      const s3 = await runSyncOnce({
        fsLocal,
        fsRemote: fsRemote3,
        db,
        settings: { serviceType: "webdav", webdav: webdavConfig },
      });
      assert.equal(s3.error, null);
      assert.equal(
        fs.existsSync(path.join(vaultDir, "OldFolder/moved.md")),
        false,
        "Deleted/moved file must NOT be resurrected locally!"
      );
      assert.equal(davFiles.has("/vault/OldFolder/moved.md"), false);
      assert.equal(davFiles.has("/vault/NewFolder/moved.md"), true);

      // Also verify idempotent 404 on rm() when target is already absent on WebDAV
      await fsRemote3.rm("AlreadyGone/missing.md");
    } finally {
      await srv.close();
    }
  });

  it("#1127 (Dropbox): rm() and rename() rethrow real API/network errors while rm() treats 409 path_lookup/not_found as idempotent success", async () => {
    const fsDropbox = new FakeFsDropbox(
      {
        ...DEFAULT_DROPBOX_CONFIG,
        accessToken: "valid-token",
        refreshToken: "valid-refresh",
        accessTokenExpiresAtTime: Date.now() + 3600_000,
      },
      "vault",
      async () => {}
    );
    fsDropbox.vaultFolderExists = true;
    // Bypass _init network call by pre-seeding dropbox mock client
    (fsDropbox as unknown as { _init: () => Promise<FakeFsDropbox> })._init =
      async () => fsDropbox;

    // 1. Real 500 / permission error on rm() MUST throw (so sync.ts never wipes prevSync!)
    (fsDropbox as unknown as { dropbox: unknown }).dropbox = {
      filesDeleteV2: async () => {
        const err = new Error("Internal Server Error") as Error & {
          status?: number;
        };
        err.status = 500;
        throw err;
      },
      filesMoveV2: async () => {
        const err = new Error("Insufficient permissions") as Error & {
          status?: number;
        };
        err.status = 403;
        throw err;
      },
    };

    await assert.rejects(
      async () => await fsDropbox.rm("folder/note.md"),
      /Internal Server Error/,
      "Dropbox rm() must rethrow non-not_found errors"
    );
    await assert.rejects(
      async () => await fsDropbox.rename("a.md", "b.md"),
      /Insufficient permissions/,
      "Dropbox rename() must rethrow errors instead of swallowing them"
    );

    // 2. Dropbox 409 path_lookup/not_found on rm() MUST succeed idempotently
    (fsDropbox as unknown as { dropbox: unknown }).dropbox = {
      filesDeleteV2: async () => {
        const err = new Error("Response failed with a 409 code") as Error & {
          status?: number;
          error?: unknown;
        };
        err.status = 409;
        err.error = {
          error_summary: "path_lookup/not_found/..",
          error: {
            ".tag": "path_lookup",
            path_lookup: { ".tag": "not_found" },
          },
        };
        throw err;
      },
    };
    await fsDropbox.rm("already-deleted-by-parent/note.md");
  });

  it("#960: interrupted initial sync after remote reset / bucket switch does NOT trigger >=50% warning or delete remaining unsynced local (or remote) files", async () => {
    const vaultDir = path.join(tmpRoot, "vault-960");
    fs.mkdirSync(vaultDir, { recursive: true });
    const { vault, fileManager } = createDiskBackedObsidianVault(vaultDir);
    const fsLocal = new FakeFsLocal(
      vault,
      false,
      false,
      ".obsidian",
      "remotely-save",
      undefined,
      "system",
      fileManager
    );
    const fsRemote = new ControllableRemoteFs();
    const db = createInMemoryInternalDBs();
    const vaultId = "vault-960-id";
    const profileId = "s3-default-1";

    // Create 10 local files AND pre-populate stale prevSync records (simulating previous S3 bucket / V2 migration / remote wipe)
    const mtime = 1710000000000;
    for (let i = 1; i <= 10; i++) {
      const name = `note-${String(i).padStart(2, "0")}.md`;
      const body = `Content of ${name}`;
      await writeLocalText(fsLocal, name, body, mtime);
      await upsertPrevSyncRecordByVaultAndProfile(db, vaultId, profileId, {
        key: name,
        keyRaw: name,
        keyEnc: name,
        mtimeCli: mtime,
        mtimeSvr: mtime,
        size: Buffer.byteLength(body),
        sizeRaw: Buffer.byteLength(body),
        sizeEnc: Buffer.byteLength(body),
      });
    }

    // Dry Run before initial sync must NOT mutate stale prevSync records in DB
    const dryRes = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      triggerSource: "dry",
      vaultRandomID: vaultId,
      profileID: profileId,
    });
    assert.equal(dryRes.error, null);
    const prevAfterDry = await getAllPrevSyncRecordsByVaultAndProfile(
      db,
      vaultId,
      profileId
    );
    assert.equal(prevAfterDry.length, 10);

    // Sync #1 (Initial sync to empty B2 bucket): stops after uploading 2 files (20%) due to B2 rate limit
    fsRemote.failWriteAfterCount = 2;
    const s1 = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      vaultRandomID: vaultId,
      profileID: profileId,
      settings: { concurrency: 1, protectModifyPercentage: 50 },
    });
    assert.notEqual(s1.error, null, "Sync #1 should abort mid-way on simulated rate limit");
    assert.equal(fsRemote.files.size, 2, "Exactly 20% (2/10) of files were uploaded before abort");

    // Sync #2: user retries sync to upload the remaining 80% (8 files)
    fsRemote.failWriteAfterCount = null;
    const s2 = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      vaultRandomID: vaultId,
      profileID: profileId,
      settings: { concurrency: 1, protectModifyPercentage: 50 },
    });
    assert.equal(
      s2.error,
      null,
      `Sync #2 must NOT hit >=50% modification abort! Got: ${s2.error?.message}`
    );
    assert.equal(
      fsRemote.files.size,
      10,
      "All 10 files must now be uploaded to remote"
    );
    for (let i = 1; i <= 10; i++) {
      const name = `note-${String(i).padStart(2, "0")}.md`;
      assert.equal(
        fs.existsSync(path.join(vaultDir, name)),
        true,
        `Local file ${name} must NEVER be deleted!`
      );
    }

    // Symmetric case: local vault is wiped empty to pull 10 files from remote, and pull aborts at 20%
    for (let i = 1; i <= 10; i++) {
      const name = `note-${String(i).padStart(2, "0")}.md`;
      await fsLocal.rm(name);
    }
    fsRemote.readAttempts = 0;
    fsRemote.failReadAfterCount = 2;
    const pull1 = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      vaultRandomID: vaultId,
      profileID: profileId,
      settings: { concurrency: 1, protectModifyPercentage: 50 },
    });
    assert.notEqual(pull1.error, null);

    fsRemote.failReadAfterCount = null;
    const pull2 = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      vaultRandomID: vaultId,
      profileID: profileId,
      settings: { concurrency: 1, protectModifyPercentage: 50 },
    });
    assert.equal(
      pull2.error,
      null,
      `Resumed pull after partial initial pull must NOT abort or delete remote files! Got: ${pull2.error?.message}`
    );
    assert.equal(fsRemote.files.size, 10, "Remote files must NOT be deleted");
    for (let i = 1; i <= 10; i++) {
      const name = `note-${String(i).padStart(2, "0")}.md`;
      assert.equal(fs.existsSync(path.join(vaultDir, name)), true);
    }
  });

  it("#1222: large-vault (74k entries) sync plan persistence prunes unchanged entries and uses compact JSON to prevent >100 MB IndexedDB Jetsam while preserving debug exports", async () => {
    const db = createInMemoryInternalDBs();
    const vaultId = "vault-1222-large";

    // Build a realistic 74,000-entry SyncPlanType with 73,997 unchanged files and 3 modified files
    const hugePlan: SyncPlanType = {};
    for (let i = 0; i < 73997; i++) {
      const key = `Attachments/sub-${i % 200}/asset-${i}-with-long-descriptive-filename.png`;
      const ent: Entity = {
        key,
        keyRaw: key,
        keyEnc: key,
        mtimeCli: 1710000000000,
        mtimeSvr: 1710000000000,
        size: 40960,
        sizeRaw: 40960,
        sizeEnc: 40960,
      };
      hugePlan[key] = {
        key,
        local: ent,
        remote: ent,
        prevSync: ent,
        decision: "equal",
        decisionBranch: 2,
        change: false,
      };
    }
    for (let i = 1; i <= 3; i++) {
      const key = `Notes/changed-${i}.md`;
      hugePlan[key] = {
        key,
        remote: {
          key,
          keyRaw: key,
          keyEnc: key,
          mtimeCli: 1710000099000,
          mtimeSvr: 1710000099000,
          size: 512,
          sizeRaw: 512,
          sizeEnc: 512,
        },
        decision: "remote_is_created_then_pull",
        decisionBranch: 3,
        change: true,
      };
    }
    hugePlan["/$@meta"] = {
      key: "/$@meta",
      sideNotes: {
        version: "20240714 fs version",
        service: "webdav",
        triggerSource: "dry",
      },
    };

    const { insertSyncPlanRecordByVault } = await import("../../src/localdb");
    await insertSyncPlanRecordByVault(db, hugePlan, vaultId, "webdav");

    const keys = await db.syncPlansTbl.keys();
    assert.equal(keys.length, 1);
    const stored = (await db.syncPlansTbl.getItem(keys[0])) as {
      syncPlan: string;
    };
    assert.ok(stored && typeof stored.syncPlan === "string");

    // Pre-fix: stored.syncPlan was > 60-147 MB! Post-fix: must be < 64 KB (< 65,536 bytes) and compact single-line JSON!
    const byteLen = Buffer.byteLength(stored.syncPlan, "utf8");
    assert.ok(
      byteLen < 65536,
      `Expected persisted 74k-file dry-run syncPlan record < 64 KiB, but got ${(byteLen / (1024 * 1024)).toFixed(2)} MiB (${byteLen} bytes)!`
    );
    assert.equal(
      stored.syncPlan.includes("\n  "),
      false,
      "Persisted IndexedDB syncPlan JSON must be compact (not pretty-printed)"
    );

    const parsed = JSON.parse(stored.syncPlan);
    assert.ok(parsed["/$@meta"]);
    assert.ok(parsed["Notes/changed-1.md"]);
    assert.ok(parsed["Notes/changed-2.md"]);
    assert.ok(parsed["Notes/changed-3.md"]);
    // Original in-memory execution plan MUST remain completely untouched!
    assert.equal(Object.keys(hugePlan).length, 74001);

    // Export via exportVaultSyncPlansToFiles must still produce valid pretty-printed markdown
    const vaultDir = path.join(tmpRoot, "vault-1222-export");
    fs.mkdirSync(vaultDir, { recursive: true });
    const { vault } = createDiskBackedObsidianVault(vaultDir);
    (
      vault as unknown as {
        create: (
          p: string,
          data: string,
          opts?: { mtime?: number }
        ) => Promise<void>;
      }
    ).create = async (p: string, data: string) => {
      const buf = Buffer.from(data, "utf8");
      await vault.adapter.writeBinary(
        p,
        buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
      );
    };
    await exportVaultSyncPlansToFiles(db, vault, vaultId, 1, true);
    const debugDir = path.join(vaultDir, DEFAULT_DEBUG_FOLDER);
    const debugFiles = fs.readdirSync(debugDir);
    assert.equal(debugFiles.length, 1);
    const exportedMd = fs.readFileSync(
      path.join(debugDir, debugFiles[0]),
      "utf8"
    );
    assert.ok(exportedMd.includes('"Notes/changed-1.md"'));
  });

  it("#1144: Google Drive standalone writeFile() and mkdir() without prior walk() resolve existing remote item IDs and PATCH/reuse in-place without creating duplicates", async () => {
    interface StoredGDFile {
      id: string;
      name: string;
      mimeType: string;
      parents: string[];
      trashed: boolean;
      content: Buffer;
      modifiedTime: string;
    }
    const gdStore = new Map<string, StoredGDFile>();
    let idSeq = 1;
    gdStore.set("vault-root-id", {
      id: "vault-root-id",
      name: "MyVault",
      mimeType: "application/vnd.google-apps.folder",
      parents: [],
      trashed: false,
      content: Buffer.alloc(0),
      modifiedTime: new Date(1710000000000).toISOString(),
    });
    gdStore.set("sub-folder-id", {
      id: "sub-folder-id",
      name: "Daily",
      mimeType: "application/vnd.google-apps.folder",
      parents: ["vault-root-id"],
      trashed: false,
      content: Buffer.alloc(0),
      modifiedTime: new Date(1710000000000).toISOString(),
    });
    gdStore.set("existing-note-id", {
      id: "existing-note-id",
      name: "2027-01-02.md",
      mimeType: "text/markdown",
      parents: ["sub-folder-id"],
      trashed: false,
      content: Buffer.from("Old phone version"),
      modifiedTime: new Date(1710000000000).toISOString(),
    });

    const srv = await listenRandomPort(async (req, res) => {
      const urlObj = new URL(req.url || "/", "http://127.0.0.1");
      const p = urlObj.pathname;

      // List files query
      if (req.method === "GET" && p === "/drive/v3/files") {
        const q = urlObj.searchParams.get("q") || "";
        const files = [...gdStore.values()]
          .filter((f) => !f.trashed)
          .filter((f) => {
            const parentMatch = q.match(/'([^']+)' in parents/);
            if (parentMatch && !f.parents.includes(parentMatch[1])) {
              return false;
            }
            const nameMatch = q.match(/name\s*=\s*'((?:\\'|[^'])*)'/);
            if (nameMatch) {
              const expectedName = nameMatch[1]
                .replace(/\\'/g, "'")
                .replace(/\\\\/g, "\\");
              if (f.name !== expectedName) {
                return false;
              }
            }
            if (
              q.includes("mimeType = 'application/vnd.google-apps.folder'") &&
              f.mimeType !== "application/vnd.google-apps.folder"
            ) {
              return false;
            }
            if (
              q.includes("mimeType != 'application/vnd.google-apps.folder'") &&
              f.mimeType === "application/vnd.google-apps.folder"
            ) {
              return false;
            }
            return true;
          })
          .map((f) => ({
            id: f.id,
            name: f.name,
            mimeType: f.mimeType,
            parents: f.parents,
            trashed: f.trashed,
            size: String(f.content.byteLength),
            modifiedTime: f.modifiedTime,
          }));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ kind: "drive#fileList", files }));
        return;
      }

      // Create folder (JSON POST /drive/v3/files)
      if (req.method === "POST" && p === "/drive/v3/files") {
        const body = JSON.parse((await readReqBody(req)).toString("utf8"));
        const id = `new-id-${++idSeq}`;
        const item: StoredGDFile = {
          id,
          name: body.name,
          mimeType: body.mimeType,
          parents: body.parents ?? [],
          trashed: false,
          content: Buffer.alloc(0),
          modifiedTime: body.modifiedTime ?? new Date().toISOString(),
        };
        gdStore.set(id, item);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: item.id,
            name: item.name,
            mimeType: item.mimeType,
            parents: item.parents,
            size: "0",
            modifiedTime: item.modifiedTime,
          })
        );
        return;
      }

      // Multipart upload (POST or PATCH)
      if (
        (req.method === "POST" || req.method === "PATCH") &&
        p.startsWith("/upload/drive/v3/files")
      ) {
        const raw = await readReqBody(req);
        const ct = req.headers["content-type"] || "";
        const boundary = ct.split("boundary=")[1]?.trim() || "";
        const rawStr = raw.toString("latin1");
        const parts = rawStr.split(`--${boundary}`).slice(1, -1);
        const metaJson = JSON.parse(
          parts[0].split("\r\n\r\n")[1].replace(/\r\n$/, "")
        );
        const mediaLatin1 = parts[1]
          .split("\r\n\r\n")
          .slice(1)
          .join("\r\n\r\n")
          .replace(/\r\n$/, "");
        const mediaBuf = Buffer.from(mediaLatin1, "latin1");

        if (req.method === "PATCH") {
          const fileId = decodeURIComponent(
            p.slice("/upload/drive/v3/files/".length)
          );
          const existing = gdStore.get(fileId);
          assert.ok(existing, `PATCH target ${fileId} must exist`);
          assert.equal(
            metaJson.parents,
            undefined,
            "Google Drive PATCH must omit parents"
          );
          existing.content = mediaBuf;
          existing.modifiedTime =
            metaJson.modifiedTime ?? existing.modifiedTime;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: existing.id,
              name: existing.name,
              mimeType: existing.mimeType,
              parents: existing.parents,
              size: String(existing.content.byteLength),
              modifiedTime: existing.modifiedTime,
            })
          );
          return;
        } else {
          const id = `dup-id-${++idSeq}`;
          const created: StoredGDFile = {
            id,
            name: metaJson.name,
            mimeType: "text/markdown",
            parents: metaJson.parents ?? [],
            trashed: false,
            content: mediaBuf,
            modifiedTime: metaJson.modifiedTime ?? new Date().toISOString(),
          };
          gdStore.set(id, created);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              id: created.id,
              name: created.name,
              mimeType: created.mimeType,
              parents: created.parents,
              size: String(created.content.byteLength),
              modifiedTime: created.modifiedTime,
            })
          );
          return;
        }
      }

      res.writeHead(404);
      res.end();
    });

    try {
      // Fresh FakeFsGoogleDrive instance that has NEVER called walk()!
      const fsGD = new FakeFsGoogleDrive(
        {
          ...DEFAULT_GOOGLEDRIVE_CONFIG,
          accessToken: "gd-token",
          refreshToken: "gd-refresh",
          accessTokenExpiresAtTimeMs: Date.now() + 3600_000,
          remoteBaseDir: "MyVault",
          apiBaseUrl: srv.origin,
          oauthBaseUrl: srv.origin,
        },
        "MyVault",
        async () => {}
      );

      // Calling mkdir("Daily/") and writeFile("Daily/2027-01-02.md") WITHOUT prior walk()
      const dirEnt = await fsGD.mkdir("Daily/", 1710000010000, 1710000000000);
      assert.equal(
        (dirEnt as unknown as { id: string }).id,
        "sub-folder-id",
        "mkdir() without walk() must reuse existing folder ID rather than creating a duplicate 'Daily' folder!"
      );

      const newContent = Buffer.from("Updated PC content without duplicate");
      const fileEnt = await fsGD.writeFile(
        "Daily/2027-01-02.md",
        newContent.buffer.slice(
          newContent.byteOffset,
          newContent.byteOffset + newContent.byteLength
        ),
        1710000020000,
        1710000000000
      );
      assert.equal(
        (fileEnt as unknown as { id: string }).id,
        "existing-note-id",
        "writeFile() without walk() must PATCH existing file ID in-place rather than creating a duplicate file!"
      );
      assert.equal(
        gdStore.size,
        3,
        "Total Google Drive objects must remain 3 (zero duplicate folders or files created)"
      );
      assert.equal(
        gdStore.get("existing-note-id")?.content.toString("utf8"),
        "Updated PC content without duplicate"
      );
    } finally {
      await srv.close();
    }
  });
});

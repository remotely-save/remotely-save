import {
  createDiskBackedObsidianVault,
  createInMemoryInternalDBs,
  obsidianMockModule,
} from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

import type {
  Entity,
  RemotelySavePluginSettings,
  SyncTriggerSourceType,
} from "../../src/baseTypes";
import { FakeFs } from "../../src/fsAll";
import { DEFAULT_DROPBOX_CONFIG, FakeFsDropbox } from "../../src/fsDropbox";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
import { DEFAULT_WEBDAV_CONFIG, FakeFsWebdav } from "../../src/fsWebdav";
import {
  getAllPrevSyncRecordsByVaultAndProfile,
  resolveAndPersistVaultRandomID,
  upsertPrevSyncRecordByVaultAndProfile,
} from "../../src/localdb";
import { DEFAULT_SETTINGS } from "../../src/main";
import * as miscMod from "../../src/misc";
import { bufferToArrayBuffer } from "../../src/misc";
import * as settingsMod from "../../src/settings";
import {
  checkIsSkipItemOrNotByName,
  getSkipItemsByList,
  syncer,
} from "../src/sync";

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

class MemoryRemoteFs extends FakeFs {
  kind = "memory-remote";
  files = new Map<string, { buf: Buffer; mtime: number }>();
  folders = new Set<string>();
  rejectOneDriveIllegalChars = false;

  async walk(): Promise<Entity[]> {
    const out: Entity[] = [];
    for (const f of [...this.folders].sort()) {
      out.push({
        key: f,
        keyRaw: f,
        size: 0,
        sizeRaw: 0,
        mtimeCli: 1710000000000,
        mtimeSvr: 1710000000000,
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
        mtimeCli: 1710000000000,
        mtimeSvr: 1710000000000,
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
    };
  }

  async mkdir(key: string, mtime?: number): Promise<Entity> {
    if (this.rejectOneDriveIllegalChars && /[*":<>|?]/.test(key)) {
      throw new Error(`Request failed, status 400 (illegal OneDrive char in ${key})`);
    }
    const k = key.endsWith("/") ? key : `${key}/`;
    this.folders.add(k);
    return {
      key: k,
      keyRaw: k,
      size: 0,
      sizeRaw: 0,
      mtimeCli: mtime ?? 1710000000000,
      mtimeSvr: mtime ?? 1710000000000,
    };
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number
  ): Promise<Entity> {
    if (this.rejectOneDriveIllegalChars && /[*":<>|?]/.test(key)) {
      throw new Error(`Request failed, status 400 (illegal OneDrive char in ${key})`);
    }
    this.files.set(key, { buf: Buffer.from(content), mtime });
    return {
      key,
      keyRaw: key,
      mtimeCli: mtime,
      mtimeSvr: mtime,
      size: content.byteLength,
      sizeRaw: content.byteLength,
    };
  }

  async readFile(key: string): Promise<ArrayBuffer> {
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
    return "user";
  }

  async revokeAuth(): Promise<void> {}

  allowEmptyFile(): boolean {
    return true;
  }
}

async function writeLocalText(
  fsLocal: FakeFsLocal,
  relPath: string,
  text: string,
  mtime: number
): Promise<void> {
  await fsLocal.writeFile(
    relPath,
    bufferToArrayBuffer(Buffer.from(text, "utf8")),
    mtime,
    mtime
  );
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
  try {
    await syncer(
      opts.fsLocal,
      opts.fsRemote,
      fsEncrypt,
      undefined,
      opts.db,
      opts.triggerSource ?? "manual",
      opts.profileID ?? `${settings.serviceType}-default-1`,
      opts.vaultRandomID ?? "vault-batch2-test",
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
  } finally {
    await fsEncrypt.closeResources();
  }
  return { error: capturedError };
}

describe("Batch 2 deterministic bug fixes (#1209, #1134, #953, #910, #1119, #1091, #1217, #945, #1063)", () => {
  let tmpRoot: string;
  const origRequestUrl = obsidianMockModule.requestUrl;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rs-batch2-"));
  });

  afterEach(() => {
    obsidianMockModule.requestUrl = origRequestUrl;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("#1209: honors howToCleanEmptyFolder ('clean_both' vs 'skip') when all notes move out of folders, retries Dropbox 409 too_many_write_operations, and exposes the setting helper", async () => {
    const vaultDir = path.join(tmpRoot, "vault-1209");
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
    const fsRemote = new MemoryRemoteFs();
    const db = createInMemoryInternalDBs();

    await fsLocal.mkdir("Projects/");
    await fsLocal.mkdir("Projects/Sub/");
    await writeLocalText(fsLocal, "Projects/Sub/task.md", "Move me", 1710000001000);
    await writeLocalText(fsLocal, "stay1.md", "a", 1710000001000);
    await writeLocalText(fsLocal, "stay2.md", "b", 1710000001000);

    // Sync #1: initial sync creates Projects/, Projects/Sub/, and Projects/Sub/task.md on remote
    const s1 = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      settings: { howToCleanEmptyFolder: "clean_both" },
    });
    assert.equal(s1.error, null);
    assert.equal(fsRemote.folders.has("Projects/"), true);
    assert.equal(fsRemote.folders.has("Projects/Sub/"), true);

    // User moves task.md out of Projects/Sub/ to Archive/task.md, leaving Projects/Sub/ and Projects/ empty locally
    await fsLocal.mkdir("Archive/");
    await writeLocalText(fsLocal, "Archive/task.md", "Move me", 1710000005000);
    await fsLocal.rm("Projects/Sub/task.md");
    assert.equal(fs.existsSync(path.join(vaultDir, "Projects/Sub")), true);

    // Sync #2a with howToCleanEmptyFolder="skip": empty folders must be left intact on both sides
    const sSkip = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      settings: { howToCleanEmptyFolder: "skip" },
    });
    assert.equal(sSkip.error, null);
    assert.equal(fsRemote.folders.has("Projects/Sub/"), true);
    assert.equal(fs.existsSync(path.join(vaultDir, "Projects/Sub")), true);

    // Sync #2b with howToCleanEmptyFolder="clean_both": nested empty folders Projects/Sub/ and Projects/ must be cleaned on both local and remote!
    const sClean = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      settings: { howToCleanEmptyFolder: "clean_both" },
    });
    assert.equal(sClean.error, null);
    assert.equal(
      fsRemote.folders.has("Projects/Sub/"),
      false,
      "Empty subfolder Projects/Sub/ must be deleted on remote when howToCleanEmptyFolder='clean_both'"
    );
    assert.equal(
      fsRemote.folders.has("Projects/"),
      false,
      "Now-empty parent folder Projects/ must also be deleted on remote"
    );
    assert.equal(
      fs.existsSync(path.join(vaultDir, "Projects")),
      false,
      "Empty folder Projects/ must also be deleted locally"
    );
    assert.equal(fsRemote.files.has("Archive/task.md"), true);

    // Dropbox 409 too_many_write_operations transient contention retry on rm()
    const fsDropbox = new FakeFsDropbox(
      {
        ...DEFAULT_DROPBOX_CONFIG,
        accessToken: "tok",
        refreshToken: "ref",
        accessTokenExpiresAtTime: Date.now() + 3600_000,
      },
      "vault",
      async () => {}
    );
    (fsDropbox as unknown as { _init: () => Promise<FakeFsDropbox> })._init =
      async () => fsDropbox;
    let deleteCalls = 0;
    (fsDropbox as unknown as { dropbox: unknown }).dropbox = {
      filesDeleteV2: async () => {
        deleteCalls += 1;
        if (deleteCalls === 1) {
          const err = new Error("Conflict") as Error & {
            status?: number;
            error?: unknown;
          };
          err.status = 409;
          err.error = {
            error_summary: "too_many_write_operations/..",
            error: { ".tag": "too_many_write_operations" },
          };
          throw err;
        }
        return { status: 200, result: {} };
      },
    };
    await fsDropbox.rm("Projects/");
    assert.equal(
      deleteCalls,
      2,
      "Dropbox rm() must retry transient 409 too_many_write_operations"
    );

    // Verify settings source renders settings_cleanemptyfolder
    const settingsSrc = fs.readFileSync(
      path.resolve(__dirname, "../../src/settings.ts"),
      "utf8"
    );
    assert.ok(
      settingsSrc.includes('t("settings_cleanemptyfolder")'),
      "src/settings.ts must render the Action For Empty Folders dropdown setting"
    );
  });

  it("#1134: allows explicitly matched dot-hidden paths in onlyAllowPaths (and scans them on disk in FakeFsLocal) without exposing .git/.obsidian/.trash or wildcard catch-alls", async () => {
    // 1. Filter rules + parent promotion check (including deep sub-rule ^\.claude/commands/.*$)
    const keys = [
      ".claude/",
      ".claude/settings.json",
      ".claude/commands/",
      ".claude/commands/review.md",
      ".git/",
      ".git/config",
      ".obsidian/app.json",
      ".other-hidden/secret.txt",
      "Notes/",
      "Notes/hello.md",
    ];
    const subOnlyMap: Record<
      string,
      ReturnType<typeof checkIsSkipItemOrNotByName>
    > = {};
    for (const k of keys) {
      subOnlyMap[k] = checkIsSkipItemOrNotByName(
        k,
        false,
        false,
        false,
        ".obsidian",
        [],
        ["^\\.claude/commands/.*$"]
      );
    }
    const skippedSubOnly = new Set(getSkipItemsByList(subOnlyMap));
    assert.equal(
      skippedSubOnly.has(".claude/"),
      false,
      "Parent .claude/ must be promoted to allowed without throwing abnormal parent state"
    );
    assert.equal(skippedSubOnly.has(".claude/commands/"), false);
    assert.equal(skippedSubOnly.has(".claude/commands/review.md"), false);
    assert.equal(
      skippedSubOnly.has(".claude/settings.json"),
      true,
      "Sibling .claude/settings.json not matching ^\\.claude/commands/ must stay skipped"
    );
    assert.equal(skippedSubOnly.has(".git/config"), true);
    assert.equal(skippedSubOnly.has(".obsidian/app.json"), true);
    assert.equal(skippedSubOnly.has(".other-hidden/secret.txt"), true);

    // Adversarial wildcard check: generic ".*" in onlyAllowPaths must NOT expose hidden dot-files!
    const wildcardRes = checkIsSkipItemOrNotByName(
      ".claude/settings.json",
      false,
      false,
      false,
      ".obsidian",
      [],
      [".*"]
    );
    assert.equal(
      wildcardRes.finalIsIgnored,
      true,
      "Generic catch-all '.*' in onlyAllowPaths must NOT expose hidden dot-files"
    );
    // Special folders (.git) must ALWAYS be blocked even if explicitly listed in onlyAllowPaths
    const gitRes = checkIsSkipItemOrNotByName(
      ".git/config",
      false,
      false,
      false,
      ".obsidian",
      [],
      ["^\\.git(/.*)?$"]
    );
    assert.equal(gitRes.finalIsIgnored, true);

    // 2. End-to-end sync where real Obsidian vault.getAllLoadedFiles() omits all dot-prefixed entries!
    const vaultDir = path.join(tmpRoot, "vault-1134");
    fs.mkdirSync(path.join(vaultDir, ".claude", "commands"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(vaultDir, ".claude", "settings.json"),
      '{"model":"sonnet"}'
    );
    fs.writeFileSync(
      path.join(vaultDir, ".claude", "commands", "review.md"),
      "# Review Prompt"
    );
    fs.mkdirSync(path.join(vaultDir, ".git"), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, ".git", "HEAD"), "ref: refs/heads/main");
    fs.writeFileSync(path.join(vaultDir, "Regular.md"), "Skipped by allow mode");

    const { vault, fileManager } = createDiskBackedObsidianVault(vaultDir);
    // Emulate real Obsidian: getAllLoadedFiles() NEVER returns any dot-prefixed file or folder!
    vault.getAllLoadedFiles = () => {
      const MockTFolder = obsidianMockModule.TFolder as unknown as new (
        v: unknown,
        p: string
      ) => unknown;
      const MockTFile = obsidianMockModule.TFile as unknown as new (
        v: unknown,
        p: string,
        st: { ctime: number; mtime: number; size: number }
      ) => unknown;
      const results: unknown[] = [new MockTFolder(vault, "/")];
      const walkVisible = (dir: string, relPrefix: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name.startsWith(".")) continue;
          const full = path.join(dir, entry.name);
          const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          const st = fs.statSync(full);
          if (entry.isDirectory()) {
            results.push(new MockTFolder(vault, rel));
            walkVisible(full, rel);
          } else {
            results.push(
              new MockTFile(vault, rel, {
                ctime: Math.floor(st.birthtimeMs || st.ctimeMs),
                mtime: Math.floor(st.mtimeMs),
                size: st.size,
              })
            );
          }
        }
      };
      walkVisible(vaultDir, "");
      return results as ReturnType<typeof vault.getAllLoadedFiles>;
    };

    const allowPatterns = ["\\.claude(/.*)?"];
    const fsLocal = new (FakeFsLocal as unknown as new (
      ...args: unknown[]
    ) => FakeFsLocal)(
      vault,
      false,
      false,
      ".obsidian",
      "remotely-save",
      undefined,
      "system",
      fileManager,
      false,
      allowPatterns
    );
    const fsRemote = new MemoryRemoteFs();
    const db = createInMemoryInternalDBs();

    const syncRes = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      settings: { onlyAllowPaths: allowPatterns },
    });
    assert.equal(syncRes.error, null);
    assert.equal(
      fsRemote.files.get(".claude/settings.json")?.buf.toString("utf8"),
      '{"model":"sonnet"}',
      "Explicitly allowed .claude/settings.json must be discovered on disk and synced"
    );
    assert.equal(
      fsRemote.files.get(".claude/commands/review.md")?.buf.toString("utf8"),
      "# Review Prompt"
    );
    assert.equal(fsRemote.files.has(".git/HEAD"), false);
    assert.equal(fsRemote.files.has("Regular.md"), false);
  });

  it("#953: FakeFsWebdav strips invalid non-RFC-7230 response header names (e.g. ':status', empty name, whitespace) instead of throwing Failed to construct 'Response': Invalid name", async () => {
    obsidianMockModule.requestUrl = (async (param: { method?: string }) => {
      const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/vault/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
      const ab = bufferToArrayBuffer(Buffer.from(xml, "utf8"));
      return {
        status: param.method === "OPTIONS" ? 200 : 207,
        headers: {
          ":status": "207",
          "": "empty-header-name",
          "Invalid Header Name": "bad",
          "x-中文": "non-ascii-name",
          "Content-Type": "application/xml; charset=utf-8",
          DAV: "1, 2",
        },
        text: xml,
        arrayBuffer: ab,
      };
    }) as typeof obsidianMockModule.requestUrl;

    const fsDav = new FakeFsWebdav(
      {
        ...DEFAULT_WEBDAV_CONFIG,
        address: "https://nextcloud.example.com/remote.php/dav/files/alice",
        remoteBaseDir: "vault",
        depth: "manual_1",
      },
      "vault",
      async () => {}
    );
    const entities = await fsDav.walk();
    assert.ok(Array.isArray(entities));
  });

  it("#910: FakeFsWebdav retries transient socket drops (net::ERR_EMPTY_RESPONSE / ECONNRESET) with backoff and succeeds once transport recovers", async () => {
    let attempts = 0;
    obsidianMockModule.requestUrl = (async (param: { method?: string }) => {
      attempts += 1;
      if (attempts <= 2) {
        throw new Error("net::ERR_EMPTY_RESPONSE");
      }
      if (param.method === "PUT") {
        return {
          status: 201,
          headers: {},
          text: "",
          arrayBuffer: new ArrayBuffer(0),
        };
      }
      const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/vault/doc.webm</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>4</d:getcontentlength><d:getlastmodified>${new Date(1710000000000).toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
      return {
        status: param.method === "OPTIONS" ? 200 : 207,
        headers: { "Content-Type": "application/xml", DAV: "1, 2" },
        text: xml,
        arrayBuffer: bufferToArrayBuffer(Buffer.from(xml, "utf8")),
      };
    }) as typeof obsidianMockModule.requestUrl;

    const fsDav = new FakeFsWebdav(
      {
        ...DEFAULT_WEBDAV_CONFIG,
        address: "https://webdav.yandex.ru",
        remoteBaseDir: "vault",
        depth: "manual_1",
      },
      "vault",
      async () => {}
    );
    fsDav.retrySleep = async () => {};
    fsDav.vaultFolderExists = true;
    (fsDav as unknown as { _init: () => Promise<void> })._init = async () => {
      await (
        fsDav as unknown as { initializeClient: () => Promise<void> }
      ).initializeClient();
    };

    const ent = await fsDav.writeFile(
      "doc.webm",
      bufferToArrayBuffer(Buffer.from("data")),
      1710000000000,
      1710000000000
    );
    assert.equal(ent.key, "doc.webm");
    assert.ok(attempts >= 3, "Must have retried after 2 net::ERR_EMPTY_RESPONSE drops");
  });

  it("#1119: Stack WebDAV checkConnect() tolerates 403/405 on temporary test folder deletion after file write/read/delete succeed, while still failing if file delete returns 403", async () => {
    const files = new Map<string, Buffer>();
    let rejectFileDelete = false;

    const srv = await listenRandomPort(async (req, res) => {
      const pathname = decodeURIComponent(
        new URL(req.url || "/", "http://127.0.0.1").pathname
      );
      if (req.method === "OPTIONS") {
        res.writeHead(200, { DAV: "1, 2" });
        res.end();
        return;
      }
      if (req.method === "PROPFIND") {
        if (pathname.includes("rs-test-file-")) {
          const buf = files.get(pathname.replace(/\/+$/, "")) ?? Buffer.alloc(0);
          const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${pathname}</d:href><d:propstat><d:prop><d:resourcetype/><d:getcontentlength>${buf.byteLength}</d:getcontentlength><d:getlastmodified>${new Date().toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
          res.writeHead(207, { "Content-Type": "application/xml" });
          res.end(xml);
          return;
        }
        const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${pathname.endsWith("/") ? pathname : `${pathname}/`}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype><d:getlastmodified>${new Date().toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
        res.writeHead(207, { "Content-Type": "application/xml" });
        res.end(xml);
        return;
      }
      if (req.method === "MKCOL") {
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(Buffer.from(c)));
        req.on("end", () => {
          files.set(pathname.replace(/\/+$/, ""), Buffer.concat(chunks));
          res.writeHead(201);
          res.end();
        });
        return;
      }
      if (req.method === "GET") {
        const b = files.get(pathname.replace(/\/+$/, ""));
        if (!b) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Length": String(b.byteLength) });
        res.end(b);
        return;
      }
      if (req.method === "DELETE") {
        if (pathname.includes("rs-test-file-")) {
          if (rejectFileDelete) {
            res.writeHead(403);
            res.end("Forbidden file delete");
            return;
          }
          files.delete(pathname.replace(/\/+$/, ""));
          res.writeHead(204);
          res.end();
          return;
        }
        // Stack WebDAV quirk: returns 403 Forbidden when deleting the temporary test folder!
        res.writeHead(403);
        res.end("Forbidden folder delete on Stack");
        return;
      }
      res.writeHead(405);
      res.end();
    });

    try {
      const cfg = {
        ...DEFAULT_WEBDAV_CONFIG,
        address: srv.origin,
        remoteBaseDir: "vault",
        depth: "manual_1" as const,
      };
      const fsDavOk = new FakeFsWebdav(cfg, "vault", async () => {});
      const ok = await fsDavOk.checkConnect();
      assert.equal(
        ok,
        true,
        "checkConnect() must succeed when file CRUD+delete pass and only temp test folder DELETE returns 403"
      );

      // Adversarial check: if file DELETE itself returns 403, checkConnect() MUST return false!
      rejectFileDelete = true;
      const fsDavFail = new FakeFsWebdav(cfg, "vault", async () => {});
      const fail = await fsDavFail.checkConnect();
      assert.equal(
        fail,
        false,
        "checkConnect() must still fail when file deletion returns 403"
      );
    } finally {
      await srv.close();
    }
  });

  it("#1091 & #1217: pre-checks and gracefully skips OneDrive-illegal upload filenames and Windows/Android-illegal download filenames without aborting sync or corrupting prevSync", async () => {
    // Part 1 (#1091): Unencrypted OneDrive upload skips `?` file without aborting valid files or deleting local file on round 2
    const macVaultDir = path.join(tmpRoot, "vault-1091-mac");
    fs.mkdirSync(macVaultDir, { recursive: true });
    const { vault: macVault, fileManager: macFm } =
      createDiskBackedObsidianVault(macVaultDir);
    const fsLocalMac = new FakeFsLocal(
      macVault,
      false,
      false,
      ".obsidian",
      "remotely-save",
      undefined,
      "system",
      macFm
    );
    const fsOneDriveMock = new MemoryRemoteFs();
    fsOneDriveMock.rejectOneDriveIllegalChars = true;
    const dbMac = createInMemoryInternalDBs();

    await fsLocalMac.mkdir("Personal/");
    await fsLocalMac.mkdir("Personal/What To Do?/");
    await writeLocalText(
      fsLocalMac,
      "Personal/What To Do?/Today.md",
      "Question mark folder",
      1710000001000
    );
    await writeLocalText(
      fsLocalMac,
      "Personal/Valid.md",
      "Clean note",
      1710000001000
    );

    const od1 = await runSyncOnce({
      fsLocal: fsLocalMac,
      fsRemote: fsOneDriveMock,
      db: dbMac,
      settings: { serviceType: "onedrive", password: "" },
    });
    assert.equal(
      od1.error,
      null,
      `OneDrive sync must skip illegal '?' path gracefully instead of aborting! Got: ${od1.error?.message}`
    );
    assert.equal(fsOneDriveMock.files.has("Personal/Valid.md"), true);
    assert.equal(
      fsOneDriveMock.files.has("Personal/What To Do?/Today.md"),
      false
    );

    // Round 2: skipped local file must NEVER be deleted!
    const od2 = await runSyncOnce({
      fsLocal: fsLocalMac,
      fsRemote: fsOneDriveMock,
      db: dbMac,
      settings: { serviceType: "onedrive", password: "" },
    });
    assert.equal(od2.error, null);
    assert.equal(
      fs.existsSync(path.join(macVaultDir, "Personal/What To Do?/Today.md")),
      true
    );

    // Part 2 (#1217): Encrypted Dropbox/S3 remote note with `*` or `?` pulled onto Android/Windows local storage
    const remoteDropbox = new MemoryRemoteFs();
    const seedEnc = new FakeFsEncrypt(
      remoteDropbox,
      "e2ee-secret",
      "rclone-base64"
    );
    try {
      await seedEnc.walk();
      await seedEnc.writeFile(
        "Why * or ?.md",
        bufferToArrayBuffer(Buffer.from("Desktop Linux note")),
        1710000001000,
        1710000001000
      );
      await seedEnc.writeFile(
        " SafeNote.md".trim(),
        bufferToArrayBuffer(Buffer.from("Cross-platform note")),
        1710000001000,
        1710000001000
      );
    } finally {
      await seedEnc.closeResources();
    }

    const androidVaultDir = path.join(tmpRoot, "vault-1217-android");
    fs.mkdirSync(androidVaultDir, { recursive: true });
    const { vault: androidVault, fileManager: androidFm } =
      createDiskBackedObsidianVault(androidVaultDir);
    // Simulate Android/Windows filesystem rejecting `*` and `?` in writeBinary
    const origWriteBinary = androidVault.adapter.writeBinary.bind(
      androidVault.adapter
    );
    androidVault.adapter.writeBinary = async (
      rel: string,
      data: ArrayBuffer,
      opts?: { ctime?: number; mtime?: number }
    ) => {
      if (/[*":<>|?]/.test(rel)) {
        throw new Error(`Error exporting * or ?: ${rel}`);
      }
      return await origWriteBinary(rel, data, opts);
    };

    const fsLocalAndroid = new FakeFsLocal(
      androidVault,
      false,
      false,
      ".obsidian",
      "remotely-save",
      undefined,
      "system",
      androidFm,
      true
    );
    (
      fsLocalAndroid as unknown as { restrictInvalidPathChars: boolean }
    ).restrictInvalidPathChars = true;
    const dbAndroid = createInMemoryInternalDBs();

    // Sync #1 on Android: pulls SafeNote.md, skips "Why * or ?.md" without throwing!
    const and1 = await runSyncOnce({
      fsLocal: fsLocalAndroid,
      fsRemote: remoteDropbox,
      db: dbAndroid,
      settings: {
        serviceType: "dropbox",
        password: "e2ee-secret",
        encryptionMethod: "rclone-base64",
      },
    });
    assert.equal(
      and1.error,
      null,
      `Android pull must skip '*'/'?' filename gracefully instead of failing! Got: ${and1.error?.message}`
    );
    assert.equal(
      fs.existsSync(path.join(androidVaultDir, "SafeNote.md")),
      true
    );

    // Sync #2 on Android (bidirectional!): "Why * or ?.md" MUST STILL EXIST on remote (never deleted remotely!)
    const and2 = await runSyncOnce({
      fsLocal: fsLocalAndroid,
      fsRemote: remoteDropbox,
      db: dbAndroid,
      settings: {
        serviceType: "dropbox",
        password: "e2ee-secret",
        encryptionMethod: "rclone-base64",
      },
    });
    assert.equal(and2.error, null);
    const verifyEnc = new FakeFsEncrypt(
      remoteDropbox,
      "e2ee-secret",
      "rclone-base64"
    );
    try {
      const remList = await verifyEnc.walk();
      assert.equal(
        remList.some((e) => e.key === "Why * or ?.md"),
        true,
        "Skipped illegal-char remote note must NEVER be deleted from remote on subsequent bidirectional Android sync!"
      );
    } finally {
      await verifyEnc.closeResources();
    }
  });

  it("#945: preserves vault sync history across external desktop folder rename/move (even when localStorage resets) and avoids false >=50% abort when editing 1 file in a 1-2 file vault", async () => {
    // Part A: Legacy desktop vault at /Desktop/OldVault synced 5 files, then renamed outside Obsidian to /Desktop/RenamedVault (localStorage empty!)
    const db = createInMemoryInternalDBs();
    const profileId = "webdav-default-1";
    const oldVaultId = await resolveAndPersistVaultRandomID(
      db,
      "/Desktop/OldVault",
      ""
    );
    const sampleFiles = [
      { key: "Note1.md", size: 120, mtime: 1710000001000 },
      { key: "Note2.md", size: 340, mtime: 1710000002000 },
      { key: "Attachments/img1.jpg", size: 2741348, mtime: 1710000003000 },
      { key: "Attachments/img2.png", size: 98304, mtime: 1710000004000 },
      { key: "Journal/2027.md", size: 512, mtime: 1710000005000 },
    ];
    for (const f of sampleFiles) {
      await upsertPrevSyncRecordByVaultAndProfile(db, oldVaultId, profileId, {
        key: f.key,
        keyRaw: f.key,
        keyEnc: f.key,
        size: f.size,
        sizeRaw: f.size,
        sizeEnc: f.size,
        mtimeCli: f.mtime,
        mtimeSvr: f.mtime + 50000, // remote server mtime differs from local mtime, just like WebDAV in #945!
      });
    }

    // Reopen at "/Desktop/RenamedVault" with empty localStorage, providing local file snapshot fingerprint
    const recoveredId = await resolveAndPersistVaultRandomID(
      db,
      "/Desktop/RenamedVault",
      "",
      {
        rawVaultBasePath: "/Desktop/RenamedVault",
        vaultRandomIDFromLocalStorage: "",
        localFilesFingerprint: sampleFiles.map((f) => ({
          key: f.key,
          size: f.size,
        })),
      } as Parameters<typeof resolveAndPersistVaultRandomID>[3]
    );
    const recoveredPrev = await getAllPrevSyncRecordsByVaultAndProfile(
      db,
      recoveredId,
      profileId
    );
    assert.equal(
      recoveredPrev.length,
      5,
      "Renamed desktop vault must recover its 5 prevSync records without triggering 99.6% conflict!"
    );

    // Adversarial check: an unrelated brand-new vault at "/Desktop/UnrelatedNewVault" MUST NOT inherit OldVault's prevSync!
    const unrelatedId = await resolveAndPersistVaultRandomID(
      db,
      "/Desktop/UnrelatedNewVault",
      "",
      {
        rawVaultBasePath: "/Desktop/UnrelatedNewVault",
        vaultRandomIDFromLocalStorage: "",
        localFilesFingerprint: [{ key: "Welcome.md", size: 42 }],
      } as Parameters<typeof resolveAndPersistVaultRandomID>[3]
    );
    assert.notEqual(unrelatedId, oldVaultId);
    const unrelatedPrev = await getAllPrevSyncRecordsByVaultAndProfile(
      db,
      unrelatedId,
      profileId
    );
    assert.equal(unrelatedPrev.length, 0);

    // Part B: 1-file vault modifying its single file (1/1 = 100%) must NOT falsely abort under default protectModifyPercentage=50
    const tinyVaultDir = path.join(tmpRoot, "vault-945-1file");
    fs.mkdirSync(tinyVaultDir, { recursive: true });
    const { vault: tinyVault, fileManager: tinyFm } =
      createDiskBackedObsidianVault(tinyVaultDir);
    const fsLocalTiny = new FakeFsLocal(
      tinyVault,
      false,
      false,
      ".obsidian",
      "remotely-save",
      undefined,
      "system",
      tinyFm
    );
    const fsRemoteTiny = new MemoryRemoteFs();
    const dbTiny = createInMemoryInternalDBs();

    await writeLocalText(fsLocalTiny, "OnlyNote.md", "Line 1", 1710000001000);
    const t1 = await runSyncOnce({
      fsLocal: fsLocalTiny,
      fsRemote: fsRemoteTiny,
      db: dbTiny,
      settings: { protectModifyPercentage: 50 },
    });
    assert.equal(t1.error, null);

    // Modify that single file on a 1-file vault
    await writeLocalText(
      fsLocalTiny,
      "OnlyNote.md",
      "Line 1\nLine 2",
      1710000009000
    );
    const t2 = await runSyncOnce({
      fsLocal: fsLocalTiny,
      fsRemote: fsRemoteTiny,
      db: dbTiny,
      settings: { protectModifyPercentage: 50 },
    });
    assert.equal(
      t2.error,
      null,
      `Editing 1 file in a 1-file vault must NOT trigger >=50% mass-modification abort! Got: ${t2.error?.message}`
    );
    assert.equal(
      fsRemoteTiny.files.get("OnlyNote.md")?.buf.toString("utf8"),
      "Line 1\nLine 2"
    );

    // Adversarial check: explicit protectModifyPercentage=0 STILL blocks modifying even 1 file!
    await writeLocalText(
      fsLocalTiny,
      "OnlyNote.md",
      "Blocked at 0%",
      1710000019000
    );
    const tZero = await runSyncOnce({
      fsLocal: fsLocalTiny,
      fsRemote: fsRemoteTiny,
      db: dbTiny,
      settings: { protectModifyPercentage: 0 },
    });
    assert.notEqual(tZero.error, null);
  });

  it("#1063: prevents a newly auto-created 0-byte local file (e.g. Daily Notes startup) from overwriting a non-empty remote note under keep_newer, and detects Daily Notes autorun hazard", async () => {
    const vaultDir = path.join(tmpRoot, "vault-1063");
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
    const fsRemote = new MemoryRemoteFs();
    const db = createInMemoryInternalDBs();

    // Device A already synced today's daily note (mtime 09:00, non-empty 28 bytes) to remote
    await fsRemote.mkdir("Daily/");
    await fsRemote.writeFile(
      "Daily/2027-01-02.md",
      bufferToArrayBuffer(Buffer.from("# Important Morning Thoughts")),
      1710000001000
    );

    // Device B (no prevSync for 2027-01-02.md!) opens Obsidian at 14:00; Daily Notes auto-creates a 0-byte file with NEWER mtime!
    await fsLocal.mkdir("Daily/");
    await writeLocalText(fsLocal, "Daily/2027-01-02.md", "", 1710018000000);

    const res = await runSyncOnce({
      fsLocal,
      fsRemote,
      db,
      settings: { conflictAction: "keep_newer", protectModifyPercentage: 100 },
    });
    assert.equal(res.error, null);
    assert.equal(
      fs.readFileSync(path.join(vaultDir, "Daily/2027-01-02.md"), "utf8"),
      "# Important Morning Thoughts",
      "Non-empty remote note must survive instead of being overwritten by a newly auto-created 0-byte local file!"
    );
    assert.equal(
      fsRemote.files.get("Daily/2027-01-02.md")?.buf.toString("utf8"),
      "# Important Morning Thoughts"
    );

    // Verify passive Daily Notes autorun + keep_newer conflict detector helper
    fs.mkdirSync(path.join(vaultDir, ".obsidian"), { recursive: true });
    fs.writeFileSync(
      path.join(vaultDir, ".obsidian", "core-plugins.json"),
      JSON.stringify(["file-explorer", "daily-notes"])
    );
    fs.writeFileSync(
      path.join(vaultDir, ".obsidian", "daily-notes.json"),
      JSON.stringify({ folder: "Daily", autorun: true })
    );

    const detectFn =
      (
        miscMod as unknown as {
          isDailyNotesAutorunEnabled?: (v: unknown, cfgDir?: string) => Promise<boolean>;
        }
      ).isDailyNotesAutorunEnabled ??
      (
        settingsMod as unknown as {
          isDailyNotesAutorunEnabled?: (v: unknown, cfgDir?: string) => Promise<boolean>;
        }
      ).isDailyNotesAutorunEnabled;
    assert.equal(
      typeof detectFn,
      "function",
      "Must export isDailyNotesAutorunEnabled helper to warn users when Daily Notes autorun conflicts with keep_newer"
    );
    assert.equal(await detectFn!(vault, ".obsidian"), true);
  });
});

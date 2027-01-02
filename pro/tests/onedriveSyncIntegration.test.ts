import {
  Platform,
  clearRecordedObsidianRequests,
  createDiskBackedObsidianVault,
  createInMemoryInternalDBs,
  obsidianMockModule,
  setObsidianUrlRewrites,
} from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

import type {
  OnedriveConfig,
  RemotelySavePluginSettings,
} from "../../src/baseTypes";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
import {
  DEFAULT_ONEDRIVE_CONFIG,
  FakeFsOnedrive,
  sendAuthReq,
} from "../../src/fsOnedrive";
import { DEFAULT_SETTINGS } from "../../src/main";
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
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sha256Hex(buf: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeDeterministicLargeBuffer(byteLength: number): Buffer {
  const buf = Buffer.allocUnsafe(byteLength);
  let state = 0x9e3779b9;
  const view = new Uint32Array(
    buf.buffer,
    buf.byteOffset,
    Math.floor(byteLength / 4)
  );
  for (let i = 0; i < view.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    view[i] = state >>> 0;
  }
  for (let i = view.length * 4; i < byteLength; i++) {
    buf[i] = (i * 31 + 17) & 0xff;
  }
  return buf;
}

function makeBaseSettings(
  overrides: Partial<RemotelySavePluginSettings>
): RemotelySavePluginSettings {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    enableStatusBarInfo: false,
    syncConfigDir: false,
    syncBookmarks: false,
    protectModifyPercentage: 100,
    concurrency: 3,
    ...overrides,
  };
}

describe("OneDrive: End-to-End Graph Sync, Token Refresh, and >=15 MiB 320 KiB Chunked Streaming", function () {
  this.timeout(60000);
  const LARGE_SIZE = 16 * 1024 * 1024 + 12345;

  beforeEach(() => {
    const g = globalThis as typeof globalThis & {
      window?: Window & typeof globalThis;
    };
    if (typeof g.window !== "object" || !g.window) {
      g.window = globalThis as unknown as Window & typeof globalThis;
    }
    g.window.moment = obsidianMockModule.moment;
    Object.defineProperty(g.window, "crypto", {
      value: crypto.webcrypto,
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    setObsidianUrlRewrites([]);
    clearRecordedObsidianRequests();
    Platform.isMobile = false;
    Platform.isDesktop = true;
  });

  it("runs full OneDrive (requestUrl + Graph + chunked session + 2-round idempotent sync + remote edit/delete)", async () => {
    interface GraphEntry {
      isFolder: boolean;
      content: Buffer;
      mtimeMs: number;
      ctimeMs: number;
    }
    const graphStore = new Map<string, GraphEntry>();
    const uploadSessions = new Map<
      string,
      {
        targetPath: string;
        chunks: Buffer[];
        totalSize: number;
        mtimeMs: number;
        ctimeMs: number;
      }
    >();
    let putCount = 0;
    let refreshCount = 0;
    let serverOrigin = "";

    const makeDriveItem = (relPath: string, entry: GraphEntry) => {
      const clean = relPath.replace(/^\/+/, "").replace(/\/+$/, "");
      const dir = path.posix.dirname(clean);
      const name = path.posix.basename(clean);
      const parentPath =
        dir === "."
          ? "/drive/root:/Apps/remotely-save"
          : `/drive/root:/Apps/remotely-save/${dir}`;
      const base: Record<string, unknown> = {
        id: `id-${clean}`,
        name,
        size: entry.isFolder ? 0 : entry.content.byteLength,
        cTag: `"ctag-${entry.mtimeMs}"`,
        eTag: `"etag-${entry.mtimeMs}"`,
        parentReference: { path: parentPath },
        fileSystemInfo: {
          createdDateTime: new Date(entry.ctimeMs).toISOString(),
          lastModifiedDateTime: new Date(entry.mtimeMs).toISOString(),
        },
      };
      if (entry.isFolder) {
        base.folder = { childCount: 0 };
      } else {
        base.file = { mimeType: "application/octet-stream" };
        base["@microsoft.graph.downloadUrl"] =
          `${serverOrigin}/download/${encodeURIComponent(clean)}`;
      }
      return base;
    };

    const ensureParentFolders = (relPath: string, ts: number) => {
      const parts = relPath.split("/").slice(0, -1);
      let acc = "";
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p;
        if (!graphStore.has(acc)) {
          graphStore.set(acc, {
            isFolder: true,
            content: Buffer.alloc(0),
            mtimeMs: ts,
            ctimeMs: ts,
          });
        }
      }
    };

    const srv = await listenRandomPort(async (req, res) => {
      const u = new URL(req.url || "/", serverOrigin);
      const pathname = decodeURIComponent(u.pathname);
      const body = await readReqBody(req);

      // 1. OAuth2 token endpoint
      if (
        pathname === "/consumers/oauth2/v2.0/token" &&
        req.method === "POST"
      ) {
        const form = new URLSearchParams(body.toString("utf8"));
        if (form.get("grant_type") === "authorization_code") {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "invalid_grant",
              error_description: "Simulated expired authorization code",
              error_codes: [70000],
            })
          );
          return;
        }
        if (form.get("grant_type") === "refresh_token") {
          refreshCount += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              token_type: "Bearer",
              expires_in: 3600,
              scope: "Files.ReadWrite.AppFolder offline_access",
              access_token: "fresh-access-token-123",
              refresh_token: "fresh-refresh-token-456",
            })
          );
          return;
        }
      }

      // 2. Direct download URL
      if (pathname.startsWith("/download/") && req.method === "GET") {
        const key = decodeURIComponent(pathname.slice("/download/".length));
        const item = graphStore.get(key);
        if (!item) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(item.content);
        return;
      }

      // 3. Chunked upload session PUT (pre-signed URL, intentionally has NO Authorization header!)
      if (
        pathname.startsWith("/upload-session-range/") &&
        req.method === "PUT"
      ) {
        putCount += 1;
        const sid = pathname.slice("/upload-session-range/".length);
        const sess = uploadSessions.get(sid);
        if (!sess) {
          res.writeHead(404);
          res.end();
          return;
        }
        const cr = String(req.headers["content-range"] || "");
        const m = cr.match(/bytes (\d+)-(\d+)\/(\d+)/);
        assert.ok(m, `Expected valid Content-Range header, got: ${cr}`);
        const totalSize = Number(m![3]);
        sess.totalSize = totalSize;
        sess.chunks.push(body);
        const received = sess.chunks.reduce((s, b) => s + b.byteLength, 0);
        if (received >= totalSize) {
          const full = Buffer.concat(sess.chunks);
          ensureParentFolders(sess.targetPath, sess.mtimeMs);
          const entry: GraphEntry = {
            isFolder: false,
            content: full,
            mtimeMs: sess.mtimeMs,
            ctimeMs: sess.ctimeMs,
          };
          graphStore.set(sess.targetPath, entry);
          uploadSessions.delete(sid);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeDriveItem(sess.targetPath, entry)));
        } else {
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              nextExpectedRanges: [`${received}-${totalSize - 1}`],
            })
          );
        }
        return;
      }

      // All Graph endpoints below require fresh Bearer token
      if (req.headers.authorization !== "Bearer fresh-access-token-123") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ error: { code: "InvalidAuthenticationToken" } })
        );
        return;
      }

      // 4. Approot children
      if (pathname === "/v1.0/drive/special/approot/children") {
        if (req.method === "GET") {
          const topItems = [];
          for (const [k, v] of graphStore.entries()) {
            if (!k.includes("/")) {
              topItems.push(makeDriveItem(k, v));
            }
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ value: topItems }));
          return;
        }
        if (req.method === "POST") {
          const payload = JSON.parse(body.toString("utf8"));
          const now = Date.now();
          const entry: GraphEntry = {
            isFolder: true,
            content: Buffer.alloc(0),
            mtimeMs: now,
            ctimeMs: now,
          };
          graphStore.set(payload.name, entry);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeDriveItem(payload.name, entry)));
          return;
        }
      }

      // 5. Path-addressed Graph endpoints: /v1.0/drive/special/approot:/<relPath>[:/<op>]
      const approotPrefix = "/v1.0/drive/special/approot:/";
      if (pathname.startsWith(approotPrefix)) {
        const rest = pathname.slice(approotPrefix.length);

        if (rest.endsWith(":/delta") && req.method === "GET") {
          const vaultDir = rest.slice(0, -":/delta".length);
          const items = [];
          for (const [k, v] of graphStore.entries()) {
            if (k === vaultDir || k.startsWith(`${vaultDir}/`)) {
              items.push(makeDriveItem(k, v));
            }
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              value: items,
              "@odata.deltaLink": `${serverOrigin}/v1.0/drive/special/approot:/${vaultDir}:/delta?token=1`,
            })
          );
          return;
        }

        if (rest.endsWith(":/content") && req.method === "PUT") {
          putCount += 1;
          const targetPath = rest.slice(0, -":/content".length);
          const now = Date.now();
          ensureParentFolders(targetPath, now);
          const existing = graphStore.get(targetPath);
          const entry: GraphEntry = {
            isFolder: false,
            content: body,
            mtimeMs: existing?.mtimeMs ?? now,
            ctimeMs: existing?.ctimeMs ?? now,
          };
          graphStore.set(targetPath, entry);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeDriveItem(targetPath, entry)));
          return;
        }

        if (rest.endsWith(":/createUploadSession") && req.method === "POST") {
          const targetPath = rest.slice(0, -":/createUploadSession".length);
          const payload = JSON.parse(body.toString("utf8"));
          const fsi = payload?.item?.fileSystemInfo;
          const sid = `sess-${Date.now()}-${Math.random().toString(36).slice(2)}`;
          uploadSessions.set(sid, {
            targetPath,
            chunks: [],
            totalSize: 0,
            mtimeMs: fsi?.lastModifiedDateTime
              ? Date.parse(fsi.lastModifiedDateTime)
              : Date.now(),
            ctimeMs: fsi?.createdDateTime
              ? Date.parse(fsi.createdDateTime)
              : Date.now(),
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              uploadUrl: `${serverOrigin}/upload-session-range/${sid}`,
              expirationDateTime: new Date(Date.now() + 3600_000).toISOString(),
            })
          );
          return;
        }

        const targetPath = rest.replace(/:$/, "");
        if (req.method === "PATCH") {
          const payload = JSON.parse(body.toString("utf8"));
          const fsi = payload?.fileSystemInfo;
          const mtimeMs = fsi?.lastModifiedDateTime
            ? Date.parse(fsi.lastModifiedDateTime)
            : Date.now();
          const ctimeMs = fsi?.createdDateTime
            ? Date.parse(fsi.createdDateTime)
            : mtimeMs;
          const existing = graphStore.get(targetPath);
          if (existing) {
            existing.mtimeMs = mtimeMs;
            existing.ctimeMs = ctimeMs;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(makeDriveItem(targetPath, existing)));
          } else {
            ensureParentFolders(targetPath, mtimeMs);
            const entry: GraphEntry = {
              isFolder: payload.folder !== undefined,
              content: Buffer.alloc(0),
              mtimeMs,
              ctimeMs,
            };
            graphStore.set(targetPath, entry);
            res.writeHead(201, { "Content-Type": "application/json" });
            res.end(JSON.stringify(makeDriveItem(targetPath, entry)));
          }
          return;
        }

        if (req.method === "GET") {
          const item = graphStore.get(targetPath);
          if (!item) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { code: "itemNotFound" } }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeDriveItem(targetPath, item)));
          return;
        }

        if (req.method === "DELETE") {
          for (const k of [...graphStore.keys()]) {
            if (k === targetPath || k.startsWith(`${targetPath}/`)) {
              graphStore.delete(k);
            }
          }
          res.writeHead(204);
          res.end();
          return;
        }
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: `Unhandled route ${req.method} ${pathname}` })
      );
    });
    serverOrigin = srv.origin;

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rs-it-onedrive-"));
    try {
      setObsidianUrlRewrites([
        ["https://graph.microsoft.com/v1.0", `${serverOrigin}/v1.0`],
      ]);

      const authErr = await sendAuthReq(
        "test-client-id",
        `${serverOrigin}/consumers`,
        "expired-code",
        "verifier",
        async (e: unknown) => {
          throw e;
        }
      );
      assert.equal((authErr as { error?: string }).error, "invalid_grant");

      const { vault, fileManager, trashedPaths, toDiskPath } =
        createDiskBackedObsidianVault(tmpRoot, "OneDriveVault");
      const baseTime = 1770000000000;
      await vault.adapter.writeBinary(
        "daily/2027-01-02.md",
        Buffer.from("# Hello OneDrive\nIntegration test!", "utf8"),
        { mtime: baseTime, ctime: baseTime }
      );
      await vault.adapter.writeBinary(
        "notes/keep-or-trash.md",
        Buffer.from("This note will be deleted remotely in round 3", "utf8"),
        { mtime: baseTime, ctime: baseTime }
      );
      const largeBuf = Buffer.alloc(4_200_000, 0x61);
      await vault.adapter.writeBinary("attachments/large.bin", largeBuf, {
        mtime: baseTime,
        ctime: baseTime,
      });

      const onedriveConfig: OnedriveConfig = {
        ...structuredClone(DEFAULT_ONEDRIVE_CONFIG),
        clientID: "test-client-id",
        authority: `${serverOrigin}/consumers`,
        accessToken: "expired-initial-token",
        refreshToken: "initial-refresh-token",
        accessTokenExpiresAtTime: 1000,
        accessTokenExpiresInSeconds: 3600,
        remoteBaseDir: "OneDriveVault",
        emptyFile: "skip",
      };
      const settings = makeBaseSettings({
        serviceType: "onedrive",
        onedrive: onedriveConfig,
      });

      const fsLocal = new FakeFsLocal(
        vault,
        false,
        false,
        ".obsidian",
        "remotely-save",
        undefined,
        "system",
        fileManager,
        true
      );
      const fsRemote = new FakeFsOnedrive(
        onedriveConfig,
        "OneDriveVault",
        async () => {}
      );
      const fsEncrypt = new FakeFsEncrypt(fsRemote, "", "openssl-base64");
      const db = createInMemoryInternalDBs();

      let syncErr: Error | undefined;
      await syncer(
        fsLocal,
        fsRemote,
        fsEncrypt,
        undefined,
        db,
        "manual",
        "default",
        "vault-od-1",
        ".obsidian",
        settings,
        "0.5.25",
        async () => {},
        () => "protect error",
        () => {},
        undefined,
        async (_s, err) => {
          syncErr = err;
        }
      );
      assert.ifError(syncErr);
      assert.equal(refreshCount, 1);
      assert.equal(onedriveConfig.accessToken, "fresh-access-token-123");
      assert.equal(
        graphStore
          .get("OneDriveVault/daily/2027-01-02.md")
          ?.content.toString("utf8"),
        "# Hello OneDrive\nIntegration test!"
      );
      assert.equal(
        graphStore.get("OneDriveVault/attachments/large.bin")?.content
          .byteLength,
        4_200_000
      );

      // Round 2 Sync — idempotency
      const putsAfterRound1 = putCount;
      await syncer(
        fsLocal,
        fsRemote,
        fsEncrypt,
        undefined,
        db,
        "manual",
        "default",
        "vault-od-1",
        ".obsidian",
        settings,
        "0.5.25",
        async () => {},
        () => "protect error",
        () => {},
        undefined,
        async (_s, err) => {
          syncErr = err;
        }
      );
      assert.ifError(syncErr);
      assert.equal(putCount, putsAfterRound1);

      // Round 3 Sync — remote edit & remote delete
      graphStore.set("OneDriveVault/daily/2027-01-02.md", {
        isFolder: false,
        content: Buffer.from("# Updated from remote OneDrive!", "utf8"),
        mtimeMs: baseTime + 60_000,
        ctimeMs: baseTime,
      });
      graphStore.delete("OneDriveVault/notes/keep-or-trash.md");

      await syncer(
        fsLocal,
        fsRemote,
        fsEncrypt,
        undefined,
        db,
        "manual",
        "default",
        "vault-od-1",
        ".obsidian",
        settings,
        "0.5.25",
        async () => {},
        () => "protect error",
        () => {},
        undefined,
        async (_s, err) => {
          syncErr = err;
        }
      );
      assert.ifError(syncErr);
      assert.equal(
        fs.readFileSync(toDiskPath("daily/2027-01-02.md"), "utf8"),
        "# Updated from remote OneDrive!"
      );
      assert.ok(!fs.existsSync(toDiskPath("notes/keep-or-trash.md")));
      assert.ok(trashedPaths.includes("fileManager:notes/keep-or-trash.md"));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      await srv.close();
    }
  });

  it("enforces OneDrive 320 KiB chunk alignment & Range download for rclone-base64 encrypted >=15 MiB files", async () => {
    const plain = makeDeterministicLargeBuffer(LARGE_SIZE);
    const plainHash = sha256Hex(plain);
    const password = "onedrive-rclone-secret";

    interface GraphEntry {
      isFolder: boolean;
      content: Buffer;
      mtimeMs: number;
      ctimeMs: number;
    }
    const graphStore = new Map<string, GraphEntry>();
    graphStore.set("ODLargeVault", {
      isFolder: true,
      content: Buffer.alloc(0),
      mtimeMs: 1770000000000,
      ctimeMs: 1770000000000,
    });
    const sessions = new Map<
      string,
      {
        targetPath: string;
        mtimeMs: number;
        ctimeMs: number;
        chunks: Buffer[];
      }
    >();
    let rangeDownloads = 0;
    let sessionChunksReceived = 0;
    let serverOrigin = "";

    const makeDriveItem = (fullRelPath: string, entry: GraphEntry) => {
      const idx = fullRelPath.lastIndexOf("/");
      const parentRel = idx >= 0 ? fullRelPath.slice(0, idx) : "";
      const name = idx >= 0 ? fullRelPath.slice(idx + 1) : fullRelPath;
      const parentPath = parentRel
        ? `/drive/root:/Apps/remotely-save/${parentRel}`
        : "/drive/root:/Apps/remotely-save";
      return {
        id: `id-${Buffer.from(fullRelPath).toString("hex").slice(0, 16)}`,
        name,
        size: entry.isFolder ? 0 : entry.content.byteLength,
        parentReference: { path: parentPath },
        fileSystemInfo: {
          createdDateTime: new Date(entry.ctimeMs).toISOString(),
          lastModifiedDateTime: new Date(entry.mtimeMs).toISOString(),
        },
        ...(entry.isFolder
          ? { folder: { childCount: 0 } }
          : {
              file: { mimeType: "application/octet-stream" },
              "@microsoft.graph.downloadUrl": `${serverOrigin}/download/${encodeURIComponent(
                fullRelPath
              )}`,
            }),
      };
    };

    const srv = await listenRandomPort(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = u.pathname;

      if (
        req.method === "GET" &&
        pathname === "/v1.0/drive/special/approot/children"
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            value: [
              makeDriveItem("ODLargeVault", graphStore.get("ODLargeVault")!),
            ],
          })
        );
        return;
      }

      if (req.method === "PUT" && pathname.startsWith("/upload-session/")) {
        const sid = pathname.slice("/upload-session/".length);
        const sess = sessions.get(sid);
        const body = await readReqBody(req);
        const cr = String(req.headers["content-range"] || "");
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
        if (!sess || !m) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: "Missing session or Content-Range" })
          );
          return;
        }
        const start = Number.parseInt(m[1], 10);
        const end = Number.parseInt(m[2], 10);
        const total = Number.parseInt(m[3], 10);
        const isFinalChunk = end + 1 === total;
        if (!isFinalChunk && body.byteLength % 327680 !== 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "invalidRange",
                message: `Non-final OneDrive chunk (${body.byteLength}) must be multiple of 320 KiB`,
              },
            })
          );
          return;
        }
        assert.equal(body.byteLength, end - start + 1);
        sessionChunksReceived += 1;
        sess.chunks.push(body);
        if (isFinalChunk) {
          const entry: GraphEntry = {
            isFolder: false,
            content: Buffer.concat(sess.chunks),
            mtimeMs: sess.mtimeMs,
            ctimeMs: sess.ctimeMs,
          };
          graphStore.set(sess.targetPath, entry);
          sessions.delete(sid);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeDriveItem(sess.targetPath, entry)));
        } else {
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ nextExpectedRanges: [`${end + 1}-${total - 1}`] })
          );
        }
        return;
      }

      if (req.method === "GET" && pathname.startsWith("/download/")) {
        const key = decodeURIComponent(pathname.slice("/download/".length));
        const item = graphStore.get(key);
        if (!item) {
          res.writeHead(404);
          res.end();
          return;
        }
        const rangeHdr = req.headers.range;
        if (typeof rangeHdr === "string" && rangeHdr.startsWith("bytes=")) {
          rangeDownloads += 1;
          const [sStr, eStr] = rangeHdr.slice("bytes=".length).split("-");
          const start = Number.parseInt(sStr, 10);
          const end = Math.min(
            Number.parseInt(eStr, 10),
            item.content.byteLength - 1
          );
          const slice = item.content.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(slice.byteLength),
            "Content-Range": `bytes ${start}-${end}/${item.content.byteLength}`,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(item.content);
        return;
      }

      const approotPrefix = "/v1.0/drive/special/approot:/";
      if (pathname.startsWith(approotPrefix)) {
        const rest = decodeURIComponent(pathname.slice(approotPrefix.length));
        if (req.method === "GET" && rest.endsWith(":/delta")) {
          const baseDir = rest.slice(0, -":/delta".length);
          const items: Array<ReturnType<typeof makeDriveItem>> = [];
          for (const [k, v] of graphStore.entries()) {
            if (k === baseDir || k.startsWith(`${baseDir}/`)) {
              items.push(makeDriveItem(k, v));
            }
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              value: items,
              "@odata.deltaLink": `${serverOrigin}/v1.0/delta-token`,
            })
          );
          return;
        }

        if (req.method === "POST" && rest.endsWith(":/createUploadSession")) {
          const targetPath = rest.slice(0, -":/createUploadSession".length);
          const payload = JSON.parse((await readReqBody(req)).toString("utf8"));
          const fsi = payload?.item?.fileSystemInfo;
          const sid = `od-sess-${Date.now()}`;
          sessions.set(sid, {
            targetPath,
            mtimeMs: fsi?.lastModifiedDateTime
              ? Date.parse(fsi.lastModifiedDateTime)
              : Date.now(),
            ctimeMs: fsi?.createdDateTime
              ? Date.parse(fsi.createdDateTime)
              : Date.now(),
            chunks: [],
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              uploadUrl: `${serverOrigin}/upload-session/${sid}`,
            })
          );
          return;
        }

        if (req.method === "PATCH") {
          const payload = JSON.parse((await readReqBody(req)).toString("utf8"));
          const fsi = payload.fileSystemInfo;
          const mtimeMs = fsi?.lastModifiedDateTime
            ? Date.parse(fsi.lastModifiedDateTime)
            : Date.now();
          const entry: GraphEntry = graphStore.get(rest) ?? {
            isFolder: payload.folder !== undefined,
            content: Buffer.alloc(0),
            mtimeMs,
            ctimeMs: mtimeMs,
          };
          graphStore.set(rest, entry);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeDriveItem(rest, entry)));
          return;
        }

        if (req.method === "GET") {
          const item = graphStore.get(rest);
          if (!item) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { code: "itemNotFound" } }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeDriveItem(rest, item)));
          return;
        }
      }

      res.writeHead(404);
      res.end();
    });
    serverOrigin = srv.origin;

    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-od-a-"));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-od-b-"));
    try {
      setObsidianUrlRewrites([
        ["https://graph.microsoft.com/v1.0", `${serverOrigin}/v1.0`],
      ]);
      const vaultA = createDiskBackedObsidianVault(tmpA, "ODLargeVault");
      const vaultB = createDiskBackedObsidianVault(tmpB, "ODLargeVault");
      const baseTime = 1770000000000;

      await vaultA.vault.adapter.writeBinary("books/handbook.pdf", plain, {
        mtime: baseTime,
        ctime: baseTime,
      });
      vaultA.adapterStats.readBinaryCalls = 0;

      const odConfig: OnedriveConfig = {
        ...structuredClone(DEFAULT_ONEDRIVE_CONFIG),
        accessToken: "valid-token",
        refreshToken: "valid-refresh",
        accessTokenExpiresAtTime: Date.now() + 3600_000,
        remoteBaseDir: "ODLargeVault",
      };
      const settings = makeBaseSettings({
        serviceType: "onedrive",
        onedrive: odConfig,
        password,
        encryptionMethod: "rclone-base64",
      });

      // Upload Vault A -> OneDrive
      const fsRemoteA = new FakeFsOnedrive(
        odConfig,
        "ODLargeVault",
        async () => {}
      );
      const fsEncA = new FakeFsEncrypt(fsRemoteA, password, "rclone-base64");
      let syncErr: Error | undefined;
      await syncer(
        new FakeFsLocal(
          vaultA.vault,
          false,
          false,
          ".obsidian",
          "remotely-save",
          undefined,
          "system",
          vaultA.fileManager,
          true
        ),
        fsRemoteA,
        fsEncA,
        undefined,
        createInMemoryInternalDBs(),
        "manual",
        "default",
        "od-lg-a",
        ".obsidian",
        settings,
        "0.5.26",
        async () => {},
        () => "protect",
        () => {},
        undefined,
        async (_s, e) => {
          syncErr = e;
        }
      );
      await fsEncA.closeResources();
      assert.ifError(syncErr);
      assert.equal(vaultA.adapterStats.readBinaryCalls, 0);
      assert.equal(
        sessionChunksReceived,
        4,
        "16.01 MiB encrypted stream must upload in 4 320KiB-aligned chunks"
      );

      // Download OneDrive -> Vault B
      const fsRemoteB = new FakeFsOnedrive(
        odConfig,
        "ODLargeVault",
        async () => {}
      );
      const fsEncB = new FakeFsEncrypt(fsRemoteB, password, "rclone-base64");
      await syncer(
        new FakeFsLocal(
          vaultB.vault,
          false,
          false,
          ".obsidian",
          "remotely-save",
          undefined,
          "system",
          vaultB.fileManager,
          true
        ),
        fsRemoteB,
        fsEncB,
        undefined,
        createInMemoryInternalDBs(),
        "manual",
        "default",
        "od-lg-b",
        ".obsidian",
        settings,
        "0.5.26",
        async () => {},
        () => "protect",
        () => {},
        undefined,
        async (_s, e) => {
          syncErr = e;
        }
      );
      await fsEncB.closeResources();
      assert.ifError(syncErr);
      assert.equal(rangeDownloads, 4);
      assert.equal(
        sha256Hex(fs.readFileSync(vaultB.toDiskPath("books/handbook.pdf"))),
        plainHash
      );
    } finally {
      fs.rmSync(tmpA, { recursive: true, force: true });
      fs.rmSync(tmpB, { recursive: true, force: true });
      await srv.close();
    }
  });
});

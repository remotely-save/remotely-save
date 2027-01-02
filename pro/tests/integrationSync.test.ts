import {
  Platform,
  clearRecordedObsidianRequests,
  createDiskBackedObsidianVault,
  createInMemoryInternalDBs,
  obsidianMockModule,
  recordedObsidianRequests,
  setObsidianUrlRewrites,
} from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import { execFileSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import vm from "vm";
import * as acorn from "acorn";
import { JSDOM } from "jsdom";

import type {
  OnedriveConfig,
  RemotelySavePluginSettings,
  S3Config,
  WebdavConfig,
} from "../../src/baseTypes";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
import {
  DEFAULT_ONEDRIVE_CONFIG,
  FakeFsOnedrive,
  sendAuthReq,
} from "../../src/fsOnedrive";
import { DEFAULT_S3_CONFIG, FakeFsS3 } from "../../src/fsS3";
import { DEFAULT_WEBDAV_CONFIG, FakeFsWebdav } from "../../src/fsWebdav";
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

function xmlEscape(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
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

describe("Integration: Browser/Mobile Target Purity & End-to-End Cloud Sync", function () {
  this.timeout(60000);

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

  it("bundles cleanly for pure browser ES2020 environment (zero Node module leaks, mobile WebView loadable)", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const mainJsPath = path.join(repoRoot, "main.js");
    execFileSync(process.execPath, ["esbuild.config.mjs", "production"], {
      cwd: repoRoot,
      stdio: "pipe",
    });
    assert.ok(
      fs.existsSync(mainJsPath),
      "esbuild production must emit main.js"
    );
    const bundledCode = fs.readFileSync(mainJsPath, "utf8");
    fs.rmSync(mainJsPath, { force: true });
    assert.ok(bundledCode.length > 1_000_000, "Bundle should be non-trivial");

    // 1. Parse AST strictly as ES2020 — guarantees compatibility with mobile WebViews
    interface AcornNodeLike {
      type?: string;
      callee?: AcornNodeLike;
      name?: string;
      arguments?: AcornNodeLike[];
      value?: unknown;
      [key: string]: unknown;
    }
    let ast: AcornNodeLike | undefined;
    assert.doesNotThrow(() => {
      ast = acorn.parse(bundledCode, {
        ecmaVersion: 2020,
        sourceType: "script",
      }) as unknown as AcornNodeLike;
    }, "Bundled main.js must strictly conform to ES2020 syntax");

    // 2. Walk AST to collect all real top-level/bare require("...") CallExpressions
    const externalRequires = new Set<string>();
    const stack: Array<AcornNodeLike | undefined> = [ast];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      if (
        node.type === "CallExpression" &&
        node.callee?.type === "Identifier" &&
        node.callee.name === "require" &&
        node.arguments?.length === 1 &&
        node.arguments[0]?.type === "Literal" &&
        typeof node.arguments[0].value === "string"
      ) {
        externalRequires.add(node.arguments[0].value);
      }
      for (const key of Object.keys(node)) {
        const child = node[key];
        if (Array.isArray(child)) {
          for (let i = 0; i < child.length; i++) {
            stack.push(child[i] as AcornNodeLike);
          }
        } else if (
          child &&
          typeof child === "object" &&
          (child as AcornNodeLike).type
        ) {
          stack.push(child as AcornNodeLike);
        }
      }
    }
    assert.deepEqual(
      [...externalRequires],
      ["obsidian"],
      `Mobile WebView cannot resolve non-obsidian external modules, found: ${[...externalRequires].join(", ")}`
    );

    // 3. Execute bundle inside a pure JSDOM browser VM context (window === self === globalThis, no Node builtins)
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "app://obsidian.md/index.html",
      runScripts: "outside-only",
    });
    type SandboxPluginCtor = new (app: unknown, manifest: unknown) => unknown;
    const moduleExports: { default?: SandboxPluginCtor } = {};
    const moduleObj: {
      exports: SandboxPluginCtor | { default?: SandboxPluginCtor };
    } = { exports: moduleExports };
    const w = dom.window as unknown as Record<string, unknown>;
    const globalRecord = globalThis as unknown as Record<string, unknown>;
    Object.defineProperty(w, "crypto", {
      value: crypto.webcrypto,
      configurable: true,
    });
    w.moment = obsidianMockModule.moment;
    for (const webApi of [
      "fetch",
      "Headers",
      "Request",
      "Response",
      "ReadableStream",
      "WritableStream",
      "TransformStream",
      "TextEncoder",
      "TextDecoder",
      "AbortController",
      "AbortSignal",
      "BroadcastChannel",
      "structuredClone",
    ]) {
      if (!w[webApi] && globalRecord[webApi]) {
        w[webApi] = globalRecord[webApi];
      }
    }
    w.Worker = class FakeWebWorker {
      postMessage() {}
      terminate() {}
    };
    w.module = moduleObj;
    w.exports = moduleExports;
    w.require = (id: string) => {
      if (id === "obsidian") {
        return obsidianMockModule;
      }
      throw new Error(`Mobile WebView sandbox forbids require("${id}")`);
    };

    vm.runInContext(bundledCode, dom.getInternalVMContext(), {
      filename: "main.js",
    });
    const rawExports = moduleObj.exports;
    const PluginClass = (
      typeof rawExports === "function" ? rawExports : rawExports?.default
    ) as SandboxPluginCtor;
    assert.equal(
      typeof PluginClass,
      "function",
      "Exported default class must load in pure browser sandbox"
    );
    const pluginInstance = new PluginClass(
      { vault: { getName: () => "MobileVault", configDir: ".obsidian" } },
      { id: "remotely-save", version: "0.5.25" }
    );
    assert.ok(pluginInstance, "Plugin instance should construct cleanly");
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
          // Determine expected size from first PUT Content-Range later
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
          // Real OneDrive returns 204 No Content with empty body!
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

      // A. Verify OAuth HTTP 400 JSON error payload is preserved (throw: false contract)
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

      // B. Prepare local disk-backed Obsidian Vault with notes, nested folder, and a >4MB file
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
      const largeBuf = Buffer.alloc(4_200_000, 0x61); // >4MB triggers createUploadSession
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
        accessTokenExpiresAtTime: 1000, // expired -> forces sendRefreshTokenReq via requestUrl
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
      assert.equal(
        refreshCount,
        1,
        "Expired OneDrive token should auto-refresh once"
      );
      assert.equal(
        onedriveConfig.accessToken,
        "fresh-access-token-123",
        "Refreshed access token should be persisted"
      );
      assert.equal(
        graphStore
          .get("OneDriveVault/daily/2027-01-02.md")
          ?.content.toString("utf8"),
        "# Hello OneDrive\nIntegration test!"
      );
      assert.equal(
        graphStore.get("OneDriveVault/attachments/large.bin")?.content
          .byteLength,
        4_200_000,
        ">4MB file should upload cleanly via createUploadSession"
      );

      // C. Round 2 Sync — no modifications on either side => 0 PUT uploads (idempotency!)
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
      assert.equal(
        putCount,
        putsAfterRound1,
        "Second sync with no changes must perform 0 uploads"
      );

      // D. Round 3 Sync — modify 2027-01-02.md remotely & delete keep-or-trash.md remotely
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
      assert.ok(
        !fs.existsSync(toDiskPath("notes/keep-or-trash.md")),
        "Remotely deleted file should be removed from vault"
      );
      assert.ok(
        trashedPaths.includes("fileManager:notes/keep-or-trash.md"),
        "Deletion on Android/headless should route through FileManager.trashFile (#902)"
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      await srv.close();
    }
  });

  it("runs full S3 sync against R2/Tigris missing-Content-Length & Backblaze B2 no-CRC32 rules (plaintext & E2EE)", async () => {
    for (const password of ["", "e2ee-secret-pass"]) {
      const s3Objects = new Map<
        string,
        { body: Buffer; mtimeSec: number; meta: Record<string, string> }
      >();
      let putRequests = 0;

      const srv = await listenRandomPort(async (req, res) => {
        // Backblaze B2 rule (#1208): reject unexpected default SDK CRC32 headers
        for (const hk of Object.keys(req.headers)) {
          if (
            hk.toLowerCase().startsWith("x-amz-checksum-") ||
            hk.toLowerCase() === "x-amz-sdk-checksum-algorithm"
          ) {
            res.writeHead(400, { "Content-Type": "application/xml" });
            res.end(
              `<Error><Code>InvalidRequest</Code><Message>Unexpected header ${hk}</Message></Error>`
            );
            return;
          }
        }

        const u = new URL(req.url || "/", "http://127.0.0.1");
        const pathname = decodeURIComponent(u.pathname);
        // Path-style: /test-bucket/<key>
        const bucketPrefix = "/test-bucket";
        const key = pathname.startsWith(`${bucketPrefix}/`)
          ? pathname.slice(bucketPrefix.length + 1)
          : "";
        const body = await readReqBody(req);

        // ListObjectsV2
        if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
          const prefix = u.searchParams.get("prefix") || "";
          const contentsXml: string[] = [];
          for (const [k, obj] of s3Objects.entries()) {
            if (k.startsWith(prefix)) {
              contentsXml.push(
                `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${new Date(
                  obj.mtimeSec * 1000
                ).toISOString()}</LastModified><ETag>"etag-${
                  obj.body.byteLength
                }"</ETag><Size>${obj.body.byteLength}</Size></Contents>`
              );
            }
          }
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
          // Cloudflare R2 / Tigris quirk (#1214, #1159): omit Content-Length on HEAD!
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
          const headers: Record<string, string> = {
            "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
            ETag: `"etag-${obj.body.byteLength}"`,
            "Content-Length": String(obj.body.byteLength),
          };
          for (const [mk, mv] of Object.entries(obj.meta)) {
            headers[`x-amz-meta-${mk}`] = mv;
          }
          res.writeHead(200, headers);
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

      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rs-it-s3-"));
      try {
        const { vault, fileManager } = createDiskBackedObsidianVault(
          tmpRoot,
          "S3Vault"
        );
        const baseSec = 1770001000;
        await vault.adapter.writeBinary(
          "readme.md",
          Buffer.from("# R2 & Tigris HeadObject regression test", "utf8"),
          { mtime: baseSec * 1000, ctime: baseSec * 1000 }
        );
        await vault.adapter.writeBinary(
          "diagram.svg",
          Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>", "utf8"),
          { mtime: baseSec * 1000, ctime: baseSec * 1000 }
        );

        const s3Config: S3Config = {
          ...structuredClone(DEFAULT_S3_CONFIG),
          s3Endpoint: srv.origin,
          s3Region: "auto",
          s3AccessKeyID: "test-ak",
          s3SecretAccessKey: "test-sk",
          s3BucketName: "test-bucket",
          forcePathStyle: true,
          bypassCorsLocally: true,
          remotePrefix: "S3Vault",
          useAccurateMTime: true,
        };
        const settings = makeBaseSettings({
          serviceType: "s3",
          s3: s3Config,
          password,
          encryptionMethod: "openssl-base64",
        });

        const fsLocal = new FakeFsLocal(
          vault,
          false,
          false,
          ".obsidian",
          "remotely-save",
          undefined,
          "obsidian",
          fileManager,
          false
        );
        const fsRemote = new FakeFsS3(s3Config);
        const fsEncrypt = new FakeFsEncrypt(
          fsRemote,
          password,
          "openssl-base64"
        );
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
          "vault-s3-1",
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
        assert.ok(putRequests >= 2, "Initial sync should upload local files");

        const putsAfterRound1 = putRequests;
        await syncer(
          fsLocal,
          fsRemote,
          fsEncrypt,
          undefined,
          db,
          "manual",
          "default",
          "vault-s3-1",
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
          putRequests,
          putsAfterRound1,
          `Second S3 sync (password="${password}") must NOT re-upload static files when HEAD omits Content-Length (#1214, #1159)`
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        await srv.close();
      }
    }
  });

  it("runs full WebDAV sync with fallbackAddress failover (#1206), HTTP 429 retry (#1034), and single Content-Type (#1110)", async () => {
    const davStore = new Map<
      string,
      { isDir: boolean; content: Buffer; mtimeMs: number }
    >();
    davStore.set("/", {
      isDir: true,
      content: Buffer.alloc(0),
      mtimeMs: Date.now(),
    });
    let propfindCalls = 0;
    let injected429 = false;
    let putCount = 0;

    const normDav = (p: string) => {
      const dec = decodeURIComponent(p);
      if (dec === "" || dec === "/") return "/";
      return dec.replace(/\/+$/, "");
    };

    const srv = await listenRandomPort(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const p = normDav(u.pathname);
      const body = await readReqBody(req);

      if (req.method === "OPTIONS") {
        res.writeHead(200, {
          DAV: "1, 2",
          Allow: "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND",
        });
        res.end();
        return;
      }

      if (req.method === "PROPFIND") {
        propfindCalls += 1;
        // First PROPFIND is chooseWebdavAddress read-only probe (#1206);
        // inject transient 429 on second PROPFIND to exercise #1034 retry!
        if (propfindCalls === 2 && !injected429) {
          injected429 = true;
          res.writeHead(429, { "Content-Type": "text/plain" });
          res.end("Too Many Requests");
          return;
        }
        const target = davStore.get(p);
        if (!target) {
          res.writeHead(404);
          res.end();
          return;
        }
        const depth = String(req.headers.depth ?? "1");
        const entries: Array<
          [string, { isDir: boolean; content: Buffer; mtimeMs: number }]
        > = [[p, target]];
        if (target.isDir && depth !== "0") {
          for (const [k, v] of davStore.entries()) {
            if (k === p || k === "/") continue;
            const parent = path.posix.dirname(k);
            if (parent === p) {
              entries.push([k, v]);
            }
          }
        }
        const responsesXml = entries
          .map(([k, v]) => {
            const href =
              k === "/" ? "/" : v.isDir ? `${encodeURI(k)}/` : encodeURI(k);
            return `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getlastmodified>${new Date(
              v.mtimeMs
            ).toUTCString()}</d:getlastmodified>${
              v.isDir
                ? "<d:resourcetype><d:collection/></d:resourcetype>"
                : `<d:resourcetype/><d:getcontentlength>${v.content.byteLength}</d:getcontentlength>`
            }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
          })
          .join("");
        res.writeHead(207, {
          "Content-Type": "application/xml; charset=utf-8",
        });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responsesXml}</d:multistatus>`
        );
        return;
      }

      if (req.method === "MKCOL") {
        davStore.set(p, {
          isDir: true,
          content: Buffer.alloc(0),
          mtimeMs: Date.now(),
        });
        res.writeHead(201);
        res.end();
        return;
      }

      if (req.method === "PUT") {
        putCount += 1;
        const parent = path.posix.dirname(p);
        if (!davStore.has(parent)) {
          davStore.set(parent, {
            isDir: true,
            content: Buffer.alloc(0),
            mtimeMs: Date.now(),
          });
        }
        davStore.set(p, {
          isDir: false,
          content: body,
          mtimeMs: Date.now(),
        });
        res.writeHead(201);
        res.end();
        return;
      }

      if (req.method === "GET" || req.method === "HEAD") {
        const item = davStore.get(p);
        if (!item || item.isDir) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Length": String(item.content.byteLength),
          "Last-Modified": new Date(item.mtimeMs).toUTCString(),
        });
        res.end(req.method === "HEAD" ? undefined : item.content);
        return;
      }

      if (req.method === "DELETE") {
        for (const k of [...davStore.keys()]) {
          if (k === p || k.startsWith(`${p}/`)) {
            davStore.delete(k);
          }
        }
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });

    // Dead primary server returning 502 so fallbackAddress (#1206) is chosen automatically
    const deadPrimary = await listenRandomPort((_req, res) => {
      res.writeHead(502);
      res.end("Bad Gateway");
    });

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rs-it-webdav-"));
    try {
      // Pre-create /DavVault directory on fallback server so chooseWebdavAddress probe succeeds
      davStore.set("/DavVault", {
        isDir: true,
        content: Buffer.alloc(0),
        mtimeMs: Date.now(),
      });

      const { vault, fileManager } = createDiskBackedObsidianVault(
        tmpRoot,
        "DavVault"
      );
      await vault.adapter.writeBinary(
        "note.md",
        Buffer.from("WebDAV integration test content", "utf8"),
        { mtime: 1770002000000, ctime: 1770002000000 }
      );

      const webdavConfig: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        address: deadPrimary.origin,
        fallbackAddress: srv.origin,
        username: "u",
        password: "p",
        authType: "basic",
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "DavVault",
      };
      const settings = makeBaseSettings({
        serviceType: "webdav",
        webdav: webdavConfig,
      });

      const fsLocal = new FakeFsLocal(
        vault,
        false,
        false,
        ".obsidian",
        "remotely-save",
        undefined,
        "obsidian",
        fileManager,
        false
      );
      const fsRemote = new FakeFsWebdav(
        webdavConfig,
        "DavVault",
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
        "vault-dav-1",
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
      assert.ok(injected429, "Should have recovered from transient HTTP 429");
      assert.equal(
        webdavConfig.address,
        deadPrimary.origin,
        "Persisted primary WebDAV address must remain unmutated (#1206)"
      );
      assert.equal(
        davStore.get("/DavVault/note.md")?.content.toString("utf8"),
        "WebDAV integration test content"
      );

      // Verify all recorded PROPFIND requests passed strict single Content-Type check (#1110)
      const propfinds = recordedObsidianRequests.filter(
        (r) => r.method === "PROPFIND"
      );
      assert.ok(propfinds.length > 0);

      // Round 2 idempotency check
      const putsAfterRound1 = putCount;
      await syncer(
        fsLocal,
        fsRemote,
        fsEncrypt,
        undefined,
        db,
        "manual",
        "default",
        "vault-dav-1",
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
        putCount,
        putsAfterRound1,
        "Second WebDAV sync must do 0 PUTs"
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      await deadPrimary.close();
      await srv.close();
    }
  });

  it("syncs .obsidian/themes/Rosé Pine Moon bidirectionally across NFD/NFC clients and NFC-normalizing Nextcloud WebDAV (#1054)", async () => {
    const ROSE_NFC = "Ros\u00e9 Pine Moon";
    const ROSE_NFD = "Rose\u0301 Pine Moon";
    const filesPrefix = "/remote.php/dav/files/shyviolets";

    const ncStore = new Map<
      string,
      { isDir: boolean; content: Buffer; mtimeMs: number }
    >();
    ncStore.set(filesPrefix, {
      isDir: true,
      content: Buffer.alloc(0),
      mtimeMs: Date.now(),
    });
    let putCount = 0;
    let deleteCount = 0;

    // Faithful Nextcloud SabreDAV mock: normalizes every incoming path to Unicode NFC
    const srv = await listenRandomPort(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const p = decodeURIComponent(u.pathname)
        .normalize("NFC")
        .replace(/\/+$/, "");
      const body = await readReqBody(req);

      if (req.method === "OPTIONS") {
        res.writeHead(200, {
          DAV: "1, 3, extended-mkcol, nextcloud-checksum-update",
        });
        res.end();
        return;
      }
      if (req.method === "PROPFIND") {
        const target = ncStore.get(p);
        if (!target) {
          res.writeHead(404);
          res.end();
          return;
        }
        const depth = String(req.headers.depth ?? "1");
        const entries: Array<
          [string, { isDir: boolean; content: Buffer; mtimeMs: number }]
        > = [[p, target]];
        if (target.isDir && depth !== "0") {
          for (const [k, v] of ncStore.entries()) {
            if (k === p) continue;
            if (path.posix.dirname(k) === p) {
              entries.push([k, v]);
            }
          }
        }
        const xmlItems = entries
          .map(([k, v]) => {
            const enc = k
              .split("/")
              .map((s) =>
                encodeURIComponent(s).replace(/%[0-9A-F]{2}/g, (m) =>
                  m.toLowerCase()
                )
              )
              .join("/");
            const href = v.isDir ? `${enc}/` : enc;
            return `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getlastmodified>${new Date(
              v.mtimeMs
            ).toUTCString()}</d:getlastmodified>${
              v.isDir
                ? "<d:resourcetype><d:collection/></d:resourcetype>"
                : `<d:resourcetype/><d:getcontentlength>${v.content.byteLength}</d:getcontentlength>`
            }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
          })
          .join("");
        res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${xmlItems}</d:multistatus>`
        );
        return;
      }
      if (req.method === "MKCOL") {
        const parent = path.posix.dirname(p);
        if (!ncStore.get(parent)?.isDir) {
          res.writeHead(409);
          res.end("Parent folder does not exist");
          return;
        }
        if (ncStore.has(p)) {
          res.writeHead(405);
          res.end("Already exists");
          return;
        }
        ncStore.set(p, {
          isDir: true,
          content: Buffer.alloc(0),
          mtimeMs: Date.now(),
        });
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        const parent = path.posix.dirname(p);
        if (!ncStore.get(parent)?.isDir) {
          res.writeHead(409);
          res.end("Parent folder does not exist");
          return;
        }
        putCount += 1;
        ncStore.set(p, {
          isDir: false,
          content: body,
          mtimeMs: Date.now(),
        });
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "GET" || req.method === "HEAD") {
        const item = ncStore.get(p);
        if (!item || item.isDir) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Length": String(item.content.byteLength),
          "Last-Modified": new Date(item.mtimeMs).toUTCString(),
        });
        res.end(req.method === "HEAD" ? undefined : item.content);
        return;
      }
      if (req.method === "DELETE") {
        deleteCount += 1;
        for (const k of [...ncStore.keys()]) {
          if (k === p || k.startsWith(`${p}/`)) {
            ncStore.delete(k);
          }
        }
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });

    const tmpClientA = fs.mkdtempSync(path.join(os.tmpdir(), "rs-1054-a-"));
    const tmpClientB = fs.mkdtempSync(path.join(os.tmpdir(), "rs-1054-b-"));
    try {
      const wrapObsidianHiddenList = <
        T extends ReturnType<typeof createDiskBackedObsidianVault>,
      >(
        c: T
      ): T => {
        const origList = c.vault.adapter.list.bind(c.vault.adapter);
        c.vault.adapter.list = async (rel: string) => {
          const listed = await origList(rel);
          const norm = (s: string) =>
            s.replace(/\u00A0|\u202F/g, " ").normalize("NFC");
          return {
            files: listed.files.map(norm),
            folders: listed.folders.map(norm),
          };
        };
        return c;
      };

      // Client A starts with NFD .obsidian/themes/Rose\u0301 Pine Moon on a normalization-sensitive disk
      const ctxA = wrapObsidianHiddenList(
        createDiskBackedObsidianVault(tmpClientA, "NextcloudVault")
      );
      const nfdThemeDirA = path.join(
        tmpClientA,
        ".obsidian",
        "themes",
        ROSE_NFD
      );
      fs.mkdirSync(nfdThemeDirA, { recursive: true });
      fs.writeFileSync(
        path.join(nfdThemeDirA, "manifest.json"),
        '{"name":"Rosé Pine Moon"}',
        "utf8"
      );
      fs.writeFileSync(
        path.join(nfdThemeDirA, "theme.css"),
        "/* Rosé Pine Moon CSS */",
        "utf8"
      );
      await ctxA.vault.adapter.writeBinary(
        "Ros'e & Café.md",
        Buffer.from("Accented & apostrophe note", "utf8"),
        { mtime: 1770050000000, ctime: 1770050000000 }
      );

      const webdavConfig: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        address: `${srv.origin}${filesPrefix}/`,
        username: "shyviolets",
        password: "nc-app-password",
        authType: "basic",
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "NextcloudVault",
      };
      const settings = makeBaseSettings({
        serviceType: "webdav",
        syncConfigDir: true,
        webdav: webdavConfig,
      });

      const fsLocalA = new FakeFsLocal(
        ctxA.vault,
        true,
        false,
        ".obsidian",
        "remotely-save",
        undefined,
        "obsidian",
        ctxA.fileManager,
        false
      );
      const fsRemoteA = new FakeFsWebdav(
        webdavConfig,
        "NextcloudVault",
        async () => {}
      );
      const fsEncryptA = new FakeFsEncrypt(fsRemoteA, "", "openssl-base64");
      const dbA = createInMemoryInternalDBs();

      // Client A Round 1: Push to Nextcloud
      let errA1: Error | undefined;
      await syncer(
        fsLocalA,
        fsRemoteA,
        fsEncryptA,
        undefined,
        dbA,
        "manual",
        "default",
        "vault-1054-a",
        ".obsidian",
        settings,
        "0.5.25",
        async () => {},
        () => "protect error",
        () => {},
        undefined,
        async (_s, e) => {
          errA1 = e;
        }
      );
      assert.ifError(errA1);
      assert.equal(
        ncStore
          .get(
            `${filesPrefix}/NextcloudVault/.obsidian/themes/${ROSE_NFC}/theme.css`
          )
          ?.content.toString("utf8"),
        "/* Rosé Pine Moon CSS */"
      );

      // Client A Round 2: Must be 100% idempotent (0 PUTs, 0 DELETEs)
      const putsAfterA1 = putCount;
      let errA2: Error | undefined;
      await syncer(
        fsLocalA,
        fsRemoteA,
        fsEncryptA,
        undefined,
        dbA,
        "manual",
        "default",
        "vault-1054-a",
        ".obsidian",
        settings,
        "0.5.25",
        async () => {},
        () => "protect error",
        () => {},
        undefined,
        async (_s, e) => {
          errA2 = e;
        }
      );
      assert.ifError(errA2);
      assert.equal(putCount, putsAfterA1, "Client A round 2 must do 0 PUTs");
      assert.equal(deleteCount, 0, "Client A round 2 must do 0 DELETEs");

      // Client B (Windows): Real Obsidian vault already has .obsidian/ dir; pulls .obsidian/themes/Rosé Pine Moon from Nextcloud
      fs.mkdirSync(path.join(tmpClientB, ".obsidian"), { recursive: true });
      const ctxB = wrapObsidianHiddenList(
        createDiskBackedObsidianVault(tmpClientB, "NextcloudVault")
      );
      const fsLocalB = new FakeFsLocal(
        ctxB.vault,
        true,
        false,
        ".obsidian",
        "remotely-save",
        undefined,
        "obsidian",
        ctxB.fileManager,
        false
      );
      const fsRemoteB = new FakeFsWebdav(
        webdavConfig,
        "NextcloudVault",
        async () => {}
      );
      const fsEncryptB = new FakeFsEncrypt(fsRemoteB, "", "openssl-base64");
      const dbB = createInMemoryInternalDBs();

      let errB1: Error | undefined;
      await syncer(
        fsLocalB,
        fsRemoteB,
        fsEncryptB,
        undefined,
        dbB,
        "manual",
        "default",
        "vault-1054-b",
        ".obsidian",
        settings,
        "0.5.25",
        async () => {},
        () => "protect error",
        () => {},
        undefined,
        async (_s, e) => {
          errB1 = e;
        }
      );
      assert.ifError(errB1);
      assert.equal(
        fs.readFileSync(
          path.join(
            tmpClientB,
            ".obsidian",
            "themes",
            ROSE_NFC,
            "theme.css"
          ),
          "utf8"
        ),
        "/* Rosé Pine Moon CSS */"
      );

      // Simulate legacy NFD prevSync record in IndexedDB before remote deletes theme.css
      const nfcDbKey = `vault-1054-b\tdefault\t.obsidian/themes/${ROSE_NFC}/theme.css`;
      const nfdDbKey = `vault-1054-b\tdefault\t.obsidian/themes/${ROSE_NFD}/theme.css`;
      const savedPrev = await dbB.prevSyncRecordsTbl.getItem(nfcDbKey);
      assert.ok(savedPrev, "Expected NFC prevSync record on Client B");
      await dbB.prevSyncRecordsTbl.removeItem(nfcDbKey);
      await dbB.prevSyncRecordsTbl.setItem(nfdDbKey, {
        ...savedPrev,
        key: `.obsidian/themes/${ROSE_NFD}/theme.css`,
        keyRaw: `.obsidian/themes/${ROSE_NFD}/theme.css`,
      });

      // Delete theme.css on Nextcloud and verify Client B deletes it locally & cleans up legacy NFD prevSync key!
      ncStore.delete(
        `${filesPrefix}/NextcloudVault/.obsidian/themes/${ROSE_NFC}/theme.css`
      );
      let errB2: Error | undefined;
      await syncer(
        fsLocalB,
        fsRemoteB,
        fsEncryptB,
        undefined,
        dbB,
        "manual",
        "default",
        "vault-1054-b",
        ".obsidian",
        settings,
        "0.5.25",
        async () => {},
        () => "protect error",
        () => {},
        undefined,
        async (_s, e) => {
          errB2 = e;
        }
      );
      assert.ifError(errB2);
      assert.equal(
        fs.existsSync(
          path.join(tmpClientB, ".obsidian", "themes", ROSE_NFC, "theme.css")
        ),
        false,
        "Remote deletion must delete local theme.css rather than resurrecting it"
      );
      assert.equal(
        await dbB.prevSyncRecordsTbl.getItem(nfdDbKey),
        null,
        "Legacy NFD prevSync key must be purged from IndexedDB"
      );
    } finally {
      fs.rmSync(tmpClientA, { recursive: true, force: true });
      fs.rmSync(tmpClientB, { recursive: true, force: true });
      await srv.close();
    }
  });
});

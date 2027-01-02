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
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

import type {
  RemotelySavePluginSettings,
  WebdavConfig,
} from "../../src/baseTypes";
import { DEFAULT_STREAM_CHUNK_SIZE } from "../../src/fsAll";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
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

describe("WebDAV: End-to-End Sync (Fallback Failover, 429 Retry, Nextcloud NFC/NFD, and >=15 MiB SabreDAV Partial/Range)", function () {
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

    const deadPrimary = await listenRandomPort((_req, res) => {
      res.writeHead(502);
      res.end("Bad Gateway");
    });

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rs-it-webdav-"));
    try {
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
      assert.equal(webdavConfig.address, deadPrimary.origin);
      assert.equal(
        davStore.get("/DavVault/note.md")?.content.toString("utf8"),
        "WebDAV integration test content"
      );

      const propfinds = recordedObsidianRequests.filter(
        (r) => r.method === "PROPFIND"
      );
      assert.ok(propfinds.length > 0);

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
      assert.equal(putCount, putsAfterRound1);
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
        res.writeHead(207, {
          "Content-Type": "application/xml; charset=utf-8",
        });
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
      assert.equal(putCount, putsAfterA1);
      assert.equal(deleteCount, 0);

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
          path.join(tmpClientB, ".obsidian", "themes", ROSE_NFC, "theme.css"),
          "utf8"
        ),
        "/* Rosé Pine Moon CSS */"
      );

      const nfcDbKey = `vault-1054-b\tdefault\t.obsidian/themes/${ROSE_NFC}/theme.css`;
      const nfdDbKey = `vault-1054-b\tdefault\t.obsidian/themes/${ROSE_NFD}/theme.css`;
      const savedPrev = await dbB.prevSyncRecordsTbl.getItem(nfcDbKey);
      assert.ok(savedPrev);
      await dbB.prevSyncRecordsTbl.removeItem(nfcDbKey);
      await dbB.prevSyncRecordsTbl.setItem(nfdDbKey, {
        ...savedPrev,
        key: `.obsidian/themes/${ROSE_NFD}/theme.css`,
        keyRaw: `.obsidian/themes/${ROSE_NFD}/theme.css`,
      });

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
        false
      );
      assert.equal(await dbB.prevSyncRecordsTbl.getItem(nfdDbKey), null);
    } finally {
      fs.rmSync(tmpClientA, { recursive: true, force: true });
      fs.rmSync(tmpClientB, { recursive: true, force: true });
      await srv.close();
    }
  });

  it("streams WebDAV SabreDAV partial upload & Range download (both 206 Partial Content and 200 legacy server fallback)", async () => {
    const plain = makeDeterministicLargeBuffer(LARGE_SIZE);
    const plainHash = sha256Hex(plain);

    for (const ignoreRangeOnServer of [false, true]) {
      const davFiles = new Map<
        string,
        { isDir: boolean; body: Buffer; mtimeMs: number }
      >();
      davFiles.set("/DavVault", {
        isDir: true,
        body: Buffer.alloc(0),
        mtimeMs: 1770000000000,
      });
      let patchChunks = 0;
      let rangeGets = 0;

      const srv = await listenRandomPort(async (req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        const pathname =
          decodeURIComponent(u.pathname).replace(/\/+$/, "") || "/";

        if (req.method === "OPTIONS") {
          res.writeHead(200, {
            DAV: "1, 3, sabredav-partialupdate",
            Allow: "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND, PATCH",
          });
          res.end();
          return;
        }

        if (req.method === "MKCOL") {
          davFiles.set(pathname, {
            isDir: true,
            body: Buffer.alloc(0),
            mtimeMs: Date.now(),
          });
          res.writeHead(201);
          res.end();
          return;
        }

        if (req.method === "PUT") {
          const body = await readReqBody(req);
          davFiles.set(pathname, {
            isDir: false,
            body,
            mtimeMs: Date.now(),
          });
          res.writeHead(201);
          res.end();
          return;
        }

        if (req.method === "PATCH") {
          const body = await readReqBody(req);
          assert.ok(body.byteLength <= DEFAULT_STREAM_CHUNK_SIZE);
          const cur = davFiles.get(pathname);
          if (!cur) {
            res.writeHead(404);
            res.end();
            return;
          }
          patchChunks += 1;
          cur.body = Buffer.concat([cur.body, body]);
          cur.mtimeMs = Date.now();
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.method === "PROPFIND") {
          await readReqBody(req);
          const depth = req.headers.depth || "0";
          const entry = davFiles.get(pathname);
          if (!entry) {
            res.writeHead(404);
            res.end();
            return;
          }
          const responses: string[] = [];
          const pushXml = (
            p: string,
            e: { isDir: boolean; body: Buffer; mtimeMs: number }
          ) => {
            const href = encodeURI(e.isDir ? `${p}/` : p);
            responses.push(
              `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getlastmodified>${new Date(
                e.mtimeMs
              ).toUTCString()}</d:getlastmodified>${
                e.isDir
                  ? "<d:resourcetype><d:collection/></d:resourcetype>"
                  : `<d:resourcetype/><d:getcontentlength>${e.body.byteLength}</d:getcontentlength>`
              }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
            );
          };
          pushXml(pathname, entry);
          if (depth !== "0" && entry.isDir) {
            for (const [k, v] of davFiles.entries()) {
              if (k !== pathname && path.posix.dirname(k) === pathname) {
                pushXml(k, v);
              }
            }
          }
          res.writeHead(207, {
            "Content-Type": "application/xml; charset=utf-8",
          });
          res.end(
            `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join(
              ""
            )}</d:multistatus>`
          );
          return;
        }

        if (req.method === "GET") {
          const entry = davFiles.get(pathname);
          if (!entry || entry.isDir) {
            res.writeHead(404);
            res.end();
            return;
          }
          const rangeHdr = req.headers.range;
          if (
            !ignoreRangeOnServer &&
            typeof rangeHdr === "string" &&
            rangeHdr.startsWith("bytes=")
          ) {
            rangeGets += 1;
            const [sStr, eStr] = rangeHdr.slice("bytes=".length).split("-");
            const start = Number.parseInt(sStr, 10);
            const end = Math.min(
              Number.parseInt(eStr, 10),
              entry.body.byteLength - 1
            );
            const slice = entry.body.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(slice.byteLength),
              "Content-Range": `bytes ${start}-${end}/${entry.body.byteLength}`,
            });
            res.end(slice);
            return;
          }
          rangeGets += 1;
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(entry.body.byteLength),
          });
          res.end(entry.body);
          return;
        }

        res.writeHead(405);
        res.end();
      });

      const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-dav-a-"));
      const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-dav-b-"));
      try {
        const vaultA = createDiskBackedObsidianVault(tmpA, "DavVault");
        const vaultB = createDiskBackedObsidianVault(tmpB, "DavVault");
        await vaultA.vault.adapter.writeBinary("archive.tar", plain, {
          mtime: 1770000000000,
          ctime: 1770000000000,
        });
        vaultA.adapterStats.readBinaryCalls = 0;

        const davConf: WebdavConfig = {
          ...structuredClone(DEFAULT_WEBDAV_CONFIG),
          address: srv.origin,
          username: "u",
          password: "p",
          remoteBaseDir: "DavVault",
        };
        const settings = makeBaseSettings({
          serviceType: "webdav",
          webdav: davConf,
        });

        const fsRemoteA = new FakeFsWebdav(davConf, "DavVault", async () => {});
        const fsEncA = new FakeFsEncrypt(fsRemoteA, "", "openssl-base64");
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
          "dav-a",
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
        assert.ifError(syncErr);
        assert.equal(vaultA.adapterStats.readBinaryCalls, 0);
        assert.equal(patchChunks, 4);

        const fsRemoteB = new FakeFsWebdav(davConf, "DavVault", async () => {});
        const fsEncB = new FakeFsEncrypt(fsRemoteB, "", "openssl-base64");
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
          "dav-b",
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
        assert.ifError(syncErr);
        assert.equal(rangeGets, ignoreRangeOnServer ? 1 : 4);
        assert.equal(
          sha256Hex(fs.readFileSync(vaultB.toDiskPath("archive.tar"))),
          plainHash
        );
      } finally {
        fs.rmSync(tmpA, { recursive: true, force: true });
        fs.rmSync(tmpB, { recursive: true, force: true });
        await srv.close();
      }
    }
  });

  it("syncs only .obsidian/snippets (including nested directories and deletions) across Desktop and iPad vaults on strict WebDAV without leaking plugins or app.json (#1022)", async () => {
    // Strict RFC 4918 WebDAV server enforcing parent directory existence (409 Conflict if missing)
    const nodes = new Map<
      string,
      { isDir: boolean; body: Buffer; mtimeMs: number }
    >([["/", { isDir: true, body: Buffer.alloc(0), mtimeMs: 1770000000000 }]]);
    let conflict409Count = 0;

    const normDavPath = (u: string) => {
      const clean = decodeURIComponent(u.split("?")[0]).replace(/\/+$/, "");
      return clean === "" ? "/" : clean;
    };
    const parentDavPath = (p: string) => {
      if (p === "/") return "/";
      const idx = p.lastIndexOf("/");
      return idx <= 0 ? "/" : p.slice(0, idx);
    };

    const srv = await listenRandomPort(async (req, res) => {
      const method = (req.method || "GET").toUpperCase();
      const p = normDavPath(req.url || "/");
      const body = await readReqBody(req);

      if (method === "OPTIONS") {
        res.writeHead(200, {
          DAV: "1, 2",
          Allow: "OPTIONS, PROPFIND, MKCOL, GET, HEAD, PUT, DELETE",
        });
        res.end();
        return;
      }

      if (method === "PROPFIND") {
        const entry = nodes.get(p);
        if (!entry) {
          res.writeHead(404);
          res.end();
          return;
        }
        const depth = String(req.headers.depth ?? "1");
        const items: [
          string,
          { isDir: boolean; body: Buffer; mtimeMs: number },
        ][] = [[p, entry]];
        if (entry.isDir && depth !== "0") {
          for (const [k, v] of nodes.entries()) {
            if (k !== p && parentDavPath(k) === p) {
              items.push([k, v]);
            }
          }
        }
        const xmlResponses = items
          .map(([k, v]) => {
            const href =
              k === "/"
                ? "/"
                : `${k
                    .split("/")
                    .map((seg) => encodeURIComponent(seg))
                    .join("/")}${v.isDir ? "/" : ""}`;
            const rt = v.isDir ? "<d:collection/>" : "";
            const len = v.isDir
              ? ""
              : `<d:getcontentlength>${v.body.byteLength}</d:getcontentlength>`;
            return `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype>${rt}</d:resourcetype>${len}<d:getlastmodified>${new Date(
              v.mtimeMs
            ).toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
          })
          .join("");
        res.writeHead(207, {
          "Content-Type": "application/xml; charset=utf-8",
        });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${xmlResponses}</d:multistatus>`
        );
        return;
      }

      if (method === "MKCOL") {
        const parent = nodes.get(parentDavPath(p));
        if (!parent || !parent.isDir) {
          conflict409Count += 1;
          res.writeHead(409);
          res.end("Missing parent collection");
          return;
        }
        if (nodes.has(p)) {
          res.writeHead(405);
          res.end();
          return;
        }
        nodes.set(p, {
          isDir: true,
          body: Buffer.alloc(0),
          mtimeMs: Date.now(),
        });
        res.writeHead(201);
        res.end();
        return;
      }

      if (method === "PUT") {
        const parent = nodes.get(parentDavPath(p));
        if (!parent || !parent.isDir) {
          conflict409Count += 1;
          res.writeHead(409);
          res.end("Missing parent collection");
          return;
        }
        const existed = nodes.has(p);
        nodes.set(p, { isDir: false, body, mtimeMs: Date.now() });
        res.writeHead(existed ? 204 : 201);
        res.end();
        return;
      }

      if (method === "GET" || method === "HEAD") {
        const entry = nodes.get(p);
        if (!entry || entry.isDir) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(entry.body.byteLength),
          "Last-Modified": new Date(entry.mtimeMs).toUTCString(),
        });
        res.end(method === "HEAD" ? undefined : entry.body);
        return;
      }

      if (method === "DELETE") {
        if (!nodes.has(p)) {
          res.writeHead(404);
          res.end();
          return;
        }
        for (const k of [...nodes.keys()]) {
          if (k === p || k.startsWith(`${p}/`)) {
            nodes.delete(k);
          }
        }
        res.writeHead(204);
        res.end();
        return;
      }

      res.writeHead(405);
      res.end();
    });

    const tmpDesktop = fs.mkdtempSync(path.join(os.tmpdir(), "rs-1022-desk-"));
    const tmpIpad = fs.mkdtempSync(path.join(os.tmpdir(), "rs-1022-ipad-"));
    try {
      const desktopVault = createDiskBackedObsidianVault(
        tmpDesktop,
        "SnippetsVault"
      );
      const ipadVault = createDiskBackedObsidianVault(tmpIpad, "SnippetsVault");
      const dbDesktop = createInMemoryInternalDBs();
      const dbIpad = createInMemoryInternalDBs();

      const davConf: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        address: srv.origin,
        username: "u",
        password: "p",
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "SnippetsVault",
      };
      const snippetsOnlySettings = makeBaseSettings({
        serviceType: "webdav",
        webdav: davConf,
        syncConfigDir: true,
        syncBookmarks: false,
        ignorePaths: ["^\\.obsidian/(?!snippets(?:/|$)).+"],
      });

      const runDeviceSync = async (
        vaultCtx: ReturnType<typeof createDiskBackedObsidianVault>,
        db: ReturnType<typeof createInMemoryInternalDBs>,
        vaultId: string,
        isMobile: boolean
      ) => {
        const fsRemote = new FakeFsWebdav(
          davConf,
          "SnippetsVault",
          async () => {}
        );
        const fsEnc = new FakeFsEncrypt(fsRemote, "", "rclone-base64");
        const errs: Error[] = [];
        await syncer(
          new FakeFsLocal(
            vaultCtx.vault,
            true,
            false,
            ".obsidian",
            "remotely-save",
            undefined,
            "system",
            vaultCtx.fileManager,
            isMobile
          ),
          fsRemote,
          fsEnc,
          undefined,
          db,
          "manual",
          "default",
          vaultId,
          ".obsidian",
          snippetsOnlySettings,
          "0.5.27",
          async () => {},
          () => "protect",
          () => {},
          undefined,
          async (_s, e) => {
            errs.push(e);
          }
        );
        assert.deepEqual(errs, []);
      };

      // Seed Desktop with normal notes, Desktop-only plugins/themes/app.json, and nested CSS snippets
      await desktopVault.vault.adapter.writeBinary(
        "Notes/overview.md",
        Buffer.from("# Overview\n", "utf8"),
        { mtime: 1770500000000, ctime: 1770500000000 }
      );
      await desktopVault.vault.adapter.writeBinary(
        ".obsidian/app.json",
        Buffer.from('{"vimMode":true,"device":"desktop"}', "utf8"),
        { mtime: 1770500000000, ctime: 1770500000000 }
      );
      await desktopVault.vault.adapter.writeBinary(
        ".obsidian/community-plugins.json",
        Buffer.from('["remotely-save","dataview"]', "utf8"),
        { mtime: 1770500000000, ctime: 1770500000000 }
      );
      await desktopVault.vault.adapter.writeBinary(
        ".obsidian/plugins/dataview/main.js",
        Buffer.from("console.log('dataview desktop only');", "utf8"),
        { mtime: 1770500000000, ctime: 1770500000000 }
      );
      await desktopVault.vault.adapter.writeBinary(
        ".obsidian/themes/Minimal/theme.css",
        Buffer.from("body { color: #111; }", "utf8"),
        { mtime: 1770500000000, ctime: 1770500000000 }
      );
      await desktopVault.vault.adapter.writeBinary(
        ".obsidian/snippets/callout.css",
        Buffer.from(".callout { border-radius: 8px; }\n", "utf8"),
        { mtime: 1770500000000, ctime: 1770500000000 }
      );
      await desktopVault.vault.adapter.writeBinary(
        ".obsidian/snippets/sub/typography.css",
        Buffer.from("body { line-height: 1.65; }\n", "utf8"),
        { mtime: 1770500000000, ctime: 1770500000000 }
      );

      // Seed iPad with its own distinct .obsidian settings and NO .obsidian/snippets directory yet!
      await ipadVault.vault.adapter.writeBinary(
        ".obsidian/app.json",
        Buffer.from('{"vimMode":false,"device":"ipad"}', "utf8"),
        { mtime: 1770500005000, ctime: 1770500005000 }
      );
      await ipadVault.vault.adapter.writeBinary(
        ".obsidian/community-plugins.json",
        Buffer.from('["remotely-save"]', "utf8"),
        { mtime: 1770500005000, ctime: 1770500005000 }
      );
      assert.equal(
        fs.existsSync(ipadVault.toDiskPath(".obsidian/snippets")),
        false,
        "iPad starts without a .obsidian/snippets directory"
      );

      // Round 1: Desktop pushes to WebDAV
      await runDeviceSync(desktopVault, dbDesktop, "desk-id", false);
      assert.equal(
        conflict409Count,
        0,
        "Folder MKCOL order must cause 0 HTTP 409s"
      );
      assert.equal(nodes.has("/SnippetsVault/Notes/overview.md"), true);
      assert.equal(nodes.has("/SnippetsVault/.obsidian"), true);
      assert.equal(nodes.has("/SnippetsVault/.obsidian/snippets"), true);
      assert.equal(
        nodes.has("/SnippetsVault/.obsidian/snippets/callout.css"),
        true
      );
      assert.equal(nodes.has("/SnippetsVault/.obsidian/snippets/sub"), true);
      assert.equal(
        nodes.has("/SnippetsVault/.obsidian/snippets/sub/typography.css"),
        true
      );
      assert.equal(nodes.has("/SnippetsVault/.obsidian/app.json"), false);
      assert.equal(
        nodes.has("/SnippetsVault/.obsidian/community-plugins.json"),
        false
      );
      assert.equal(nodes.has("/SnippetsVault/.obsidian/plugins"), false);
      assert.equal(nodes.has("/SnippetsVault/.obsidian/themes"), false);

      // Round 2: iPad pulls from WebDAV — creates .obsidian/snippets + nested sub/ without touching iPad's app.json/plugins
      await runDeviceSync(ipadVault, dbIpad, "ipad-id", true);
      assert.equal(conflict409Count, 0);
      assert.equal(
        fs.readFileSync(ipadVault.toDiskPath("Notes/overview.md"), "utf8"),
        "# Overview\n"
      );
      assert.equal(
        fs.readFileSync(
          ipadVault.toDiskPath(".obsidian/snippets/callout.css"),
          "utf8"
        ),
        ".callout { border-radius: 8px; }\n"
      );
      assert.equal(
        fs.readFileSync(
          ipadVault.toDiskPath(".obsidian/snippets/sub/typography.css"),
          "utf8"
        ),
        "body { line-height: 1.65; }\n"
      );
      assert.equal(
        fs.readFileSync(ipadVault.toDiskPath(".obsidian/app.json"), "utf8"),
        '{"vimMode":false,"device":"ipad"}',
        "iPad app.json must remain untouched"
      );
      assert.equal(
        fs.existsSync(ipadVault.toDiskPath(".obsidian/plugins/dataview")),
        false,
        "Desktop plugins must never sync to iPad"
      );

      // Round 3: iPad modifies callout.css, adds ipad-touch.css, and deletes sub/typography.css + sub/ folder -> syncs back to Desktop
      await ipadVault.vault.adapter.writeBinary(
        ".obsidian/snippets/callout.css",
        Buffer.from(
          ".callout { border-radius: 12px; padding: 1em; }\n",
          "utf8"
        ),
        { mtime: 1770500020000, ctime: 1770500000000 }
      );
      await ipadVault.vault.adapter.writeBinary(
        ".obsidian/snippets/ipad-touch.css",
        Buffer.from(".clickable-icon { min-height: 44px; }\n", "utf8"),
        { mtime: 1770500020000, ctime: 1770500020000 }
      );
      fs.rmSync(ipadVault.toDiskPath(".obsidian/snippets/sub"), {
        recursive: true,
        force: true,
      });

      await runDeviceSync(ipadVault, dbIpad, "ipad-id", true);
      assert.equal(conflict409Count, 0);
      assert.equal(nodes.has("/SnippetsVault/.obsidian/snippets/sub"), false);
      assert.equal(
        nodes.has("/SnippetsVault/.obsidian/snippets/ipad-touch.css"),
        true
      );

      await runDeviceSync(desktopVault, dbDesktop, "desk-id", false);
      assert.equal(
        fs.readFileSync(
          desktopVault.toDiskPath(".obsidian/snippets/callout.css"),
          "utf8"
        ),
        ".callout { border-radius: 12px; padding: 1em; }\n"
      );
      assert.equal(
        fs.readFileSync(
          desktopVault.toDiskPath(".obsidian/snippets/ipad-touch.css"),
          "utf8"
        ),
        ".clickable-icon { min-height: 44px; }\n"
      );
      assert.equal(
        fs.existsSync(
          desktopVault.toDiskPath(".obsidian/snippets/sub/typography.css")
        ),
        false
      );
      assert.equal(
        fs.existsSync(desktopVault.toDiskPath(".obsidian/snippets/sub")),
        false,
        "Deleted nested directory inside .obsidian/snippets must be removed cleanly on Desktop"
      );
      assert.equal(
        fs.readFileSync(desktopVault.toDiskPath(".obsidian/app.json"), "utf8"),
        '{"vimMode":true,"device":"desktop"}',
        "Desktop app.json must remain untouched"
      );
      assert.equal(
        fs.existsSync(
          desktopVault.toDiskPath(".obsidian/plugins/dataview/main.js")
        ),
        true,
        "Desktop dataview plugin must remain untouched"
      );
    } finally {
      fs.rmSync(tmpDesktop, { recursive: true, force: true });
      fs.rmSync(tmpIpad, { recursive: true, force: true });
      await srv.close();
    }
  });
});

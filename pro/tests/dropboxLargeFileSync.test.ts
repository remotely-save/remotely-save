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
  DropboxConfig,
  RemotelySavePluginSettings,
} from "../../src/baseTypes";
import { DEFAULT_DROPBOX_CONFIG, FakeFsDropbox } from "../../src/fsDropbox";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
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
    concurrency: 2,
    ...overrides,
  };
}

describe("Dropbox: Large File (>=15 MiB) UploadSession (4 MiB Alignment) & Range Download", function () {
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

  it("streams Dropbox UploadSession (start/append_v2/finish) & Range download with Unicode paths (#1039, #1190)", async () => {
    const plain = makeDeterministicLargeBuffer(LARGE_SIZE);
    const plainHash = sha256Hex(plain);

    const dbxFiles = new Map<
      string,
      { isDir: boolean; body: Buffer; mtimeStr: string }
    >();
    dbxFiles.set("/DbxVault", {
      isDir: true,
      body: Buffer.alloc(0),
      mtimeStr: "2026-02-02T00:00:00Z",
    });
    const uploadSessions = new Map<string, Buffer[]>();
    let startCount = 0;
    let appendCount = 0;
    let finishCount = 0;
    let rangeDownloadCount = 0;

    const srv = await listenRandomPort(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const p = u.pathname;

      if (p === "/2/files/list_folder") {
        const body = JSON.parse((await readReqBody(req)).toString("utf8"));
        const entries: Array<Record<string, unknown>> = [];
        if (body.path === "") {
          entries.push({
            ".tag": "folder",
            name: "DbxVault",
            path_lower: "/dbxvault",
            path_display: "/DbxVault",
          });
        } else {
          for (const [k, v] of dbxFiles.entries()) {
            if (k === "/DbxVault" || k.startsWith("/DbxVault/")) {
              const name = k.split("/").pop()!;
              entries.push(
                v.isDir
                  ? {
                      ".tag": "folder",
                      name,
                      path_lower: k.toLowerCase(),
                      path_display: k,
                    }
                  : {
                      ".tag": "file",
                      name,
                      path_lower: k.toLowerCase(),
                      path_display: k,
                      client_modified: v.mtimeStr,
                      server_modified: v.mtimeStr,
                      size: v.body.byteLength,
                      content_hash: "0".repeat(64),
                    }
              );
            }
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ entries, cursor: "c1", has_more: false }));
        return;
      }

      if (p === "/2/files/create_folder_v2") {
        const body = JSON.parse((await readReqBody(req)).toString("utf8"));
        dbxFiles.set(body.path, {
          isDir: true,
          body: Buffer.alloc(0),
          mtimeStr: "2026-02-02T00:00:00Z",
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            metadata: {
              ".tag": "folder",
              name: body.path.split("/").pop(),
              path_display: body.path,
            },
          })
        );
        return;
      }

      if (p === "/2/files/get_metadata") {
        const body = JSON.parse((await readReqBody(req)).toString("utf8"));
        const entry = dbxFiles.get(body.path);
        if (!entry) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error_summary: "path/not_found/" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            entry.isDir
              ? {
                  ".tag": "folder",
                  name: body.path.split("/").pop(),
                  path_display: body.path,
                }
              : {
                  ".tag": "file",
                  name: body.path.split("/").pop(),
                  path_display: body.path,
                  client_modified: entry.mtimeStr,
                  server_modified: entry.mtimeStr,
                  size: entry.body.byteLength,
                  content_hash: "0".repeat(64),
                }
          )
        );
        return;
      }

      if (p === "/2/files/upload_session/start") {
        const chunk = await readReqBody(req);
        assert.equal(
          chunk.byteLength % (4 * 1024 * 1024),
          0,
          "Non-final Dropbox upload_session chunk must be a multiple of 4 MiB"
        );
        startCount += 1;
        const sid = `dbx-sess-${startCount}`;
        uploadSessions.set(sid, [chunk]);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session_id: sid }));
        return;
      }

      if (p === "/2/files/upload_session/append_v2") {
        const chunk = await readReqBody(req);
        assert.equal(
          chunk.byteLength % (4 * 1024 * 1024),
          0,
          "Non-final Dropbox upload_session append_v2 chunk must be a multiple of 4 MiB"
        );
        appendCount += 1;
        const arg = JSON.parse(String(req.headers["dropbox-api-arg"]));
        uploadSessions.get(arg.cursor.session_id)!.push(chunk);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("null");
        return;
      }

      if (p === "/2/files/upload_session/finish") {
        const chunk = await readReqBody(req);
        assert.ok(chunk.byteLength <= 8 * 1024 * 1024);
        finishCount += 1;
        const arg = JSON.parse(String(req.headers["dropbox-api-arg"]));
        const parts = uploadSessions.get(arg.cursor.session_id)!;
        parts.push(chunk);
        const full = Buffer.concat(parts);
        uploadSessions.delete(arg.cursor.session_id);
        dbxFiles.set(arg.commit.path, {
          isDir: false,
          body: full,
          mtimeStr: arg.commit.client_modified,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ".tag": "file",
            name: arg.commit.path.split("/").pop(),
            path_display: arg.commit.path,
            client_modified: arg.commit.client_modified,
            server_modified: arg.commit.client_modified,
            size: full.byteLength,
            content_hash: "0".repeat(64),
          })
        );
        return;
      }

      if (p === "/2/files/download") {
        const rawArg = String(req.headers["dropbox-api-arg"] || "");
        assert.ok(
          !/[^\u0000-\u007f]/.test(rawArg),
          "Dropbox-API-Arg HTTP header must escape non-ASCII chars as \\uXXXX"
        );
        const arg = JSON.parse(rawArg);
        const entry = dbxFiles.get(arg.path);
        if (!entry) {
          res.writeHead(409);
          res.end();
          return;
        }
        const rangeHdr = String(req.headers.range || "");
        rangeDownloadCount += 1;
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
          "dropbox-api-result": rawArg,
        });
        res.end(slice);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-dbx-a-"));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-dbx-b-"));
    try {
      setObsidianUrlRewrites([
        ["https://api.dropboxapi.com", srv.origin],
        ["https://content.dropboxapi.com", srv.origin],
      ]);
      const vaultA = createDiskBackedObsidianVault(tmpA, "DbxVault");
      const vaultB = createDiskBackedObsidianVault(tmpB, "DbxVault");
      await vaultA.vault.adapter.writeBinary("资料/大型论文集.pdf", plain, {
        mtime: 1770000000000,
        ctime: 1770000000000,
      });
      vaultA.adapterStats.readBinaryCalls = 0;

      const dbxConf: DropboxConfig = {
        ...structuredClone(DEFAULT_DROPBOX_CONFIG),
        accessToken: "dbx-token",
        refreshToken: "dbx-refresh",
        accessTokenExpiresAtTime: Date.now() + 3600_000,
        remoteBaseDir: "DbxVault",
      };
      const settings = makeBaseSettings({
        serviceType: "dropbox",
        dropbox: dbxConf,
      });

      const fsRemoteA = new FakeFsDropbox(dbxConf, "DbxVault", async () => {});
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
        "dbx-a",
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
      assert.equal(startCount, 1);
      assert.equal(appendCount, 1);
      assert.equal(finishCount, 1);

      const fsRemoteB = new FakeFsDropbox(dbxConf, "DbxVault", async () => {});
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
        "dbx-b",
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
      assert.equal(rangeDownloadCount, 4);
      assert.equal(
        sha256Hex(fs.readFileSync(vaultB.toDiskPath("资料/大型论文集.pdf"))),
        plainHash
      );
    } finally {
      fs.rmSync(tmpA, { recursive: true, force: true });
      fs.rmSync(tmpB, { recursive: true, force: true });
      await srv.close();
    }
  });
});

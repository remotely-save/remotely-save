import {
  clearRecordedObsidianRequests,
  createDiskBackedObsidianVault,
  obsidianMockModule,
} from "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

import type { WebdavConfig } from "../src/baseTypes";
import { FakeFsLocal } from "../src/fsLocal";
import { DEFAULT_WEBDAV_CONFIG, FakeFsWebdav } from "../src/fsWebdav";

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

/**
 * Wrap a disk-backed vault's adapter.list() so it mirrors real Obsidian Desktop's
 * FileSystemAdapter.prototype.list() in obsidian.asar:
 * - adapter.list() normalizes returned child paths via .replace(/\u00A0|\u202F/g, " ").normalize("NFC")
 * - adapter.stat() / readBinary() / exists() for hidden ".obsidian/..." paths do NOT have an
 *   in-memory realpath map in Obsidian, so they query the OS filesystem directly (which is
 *   Unicode-normalization-sensitive on Windows NTFS and Linux ext4).
 */
function emulateRealObsidianDesktopHiddenFolderAdapter<
  T extends ReturnType<typeof createDiskBackedObsidianVault>,
>(ctx: T): T {
  const origList = ctx.vault.adapter.list.bind(ctx.vault.adapter);
  ctx.vault.adapter.list = async (rel: string) => {
    const listed = await origList(rel);
    const obsNorm = (p: string) =>
      p.replace(/\u00A0|\u202F/g, " ").normalize("NFC");
    return {
      files: listed.files.map(obsNorm),
      folders: listed.folders.map(obsNorm),
    };
  };
  return ctx;
}

describe("WebDAV & Nextcloud accented / special-character path sync (#1054)", function () {
  this.timeout(60000);

  const ROSE_NFC = "Ros\u00e9 Pine Moon";
  const ROSE_NFD = "Rose\u0301 Pine Moon";

  beforeEach(() => {
    const g = globalThis as typeof globalThis & {
      window?: Window & typeof globalThis;
    };
    if (typeof g.window !== "object" || !g.window) {
      g.window = globalThis as unknown as Window & typeof globalThis;
    }
    g.window.moment = obsidianMockModule.moment;
  });

  afterEach(() => {
    clearRecordedObsidianRequests();
  });

  it("handles NFD-on-disk .obsidian/themes/Rosé Pine Moon on Windows/Linux without 'doesn't exist cannot run stat' (#1054)", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rs-1054-local-"));
    try {
      const ctx = emulateRealObsidianDesktopHiddenFolderAdapter(
        createDiskBackedObsidianVault(tmpRoot, "ThemeVault")
      );

      // Create NFD directory directly on normalization-sensitive disk (Windows NTFS / Linux ext4)
      const nfdThemeDir = path.join(
        tmpRoot,
        ".obsidian",
        "themes",
        ROSE_NFD
      );
      fs.mkdirSync(nfdThemeDir, { recursive: true });
      const manifestBytes = Buffer.from(
        JSON.stringify({ name: "Rosé Pine Moon", version: "1.0.0" }),
        "utf8"
      );
      const cssBytes = Buffer.from("body { color: #e0def4; }\n", "utf8");
      fs.writeFileSync(path.join(nfdThemeDir, "manifest.json"), manifestBytes);
      fs.writeFileSync(path.join(nfdThemeDir, "theme.css"), cssBytes);

      const fsLocal = new FakeFsLocal(
        ctx.vault as never,
        true, // syncConfigDir = true
        false,
        ".obsidian",
        "remotely-save",
        undefined,
        "obsidian",
        ctx.fileManager as never,
        false
      );

      const entities = await fsLocal.walk();
      const keys = entities.map((e) => e.key).sort();
      assert.ok(
        keys.includes(`.obsidian/themes/${ROSE_NFC}/`),
        `Expected NFC theme folder key in walk(), got: ${JSON.stringify(keys)}`
      );
      assert.ok(
        keys.includes(`.obsidian/themes/${ROSE_NFC}/manifest.json`),
        "Expected NFC manifest.json key in walk()"
      );
      assert.ok(
        keys.includes(`.obsidian/themes/${ROSE_NFC}/theme.css`),
        "Expected NFC theme.css key in walk()"
      );

      // stat and readFile using canonical NFC key must resolve seamlessly
      const st = await fsLocal.stat(`.obsidian/themes/${ROSE_NFC}/theme.css`);
      assert.equal(st.sizeRaw, cssBytes.byteLength);
      const readBuf = Buffer.from(
        await fsLocal.readFile(`.obsidian/themes/${ROSE_NFC}/theme.css`)
      );
      assert.deepEqual(readBuf, cssBytes);

      // Updating theme.css via canonical NFC key must update in place without creating duplicate NFC+NFD folders
      const updatedCss = Buffer.from("body { color: #c4a7e7; }\n", "utf8");
      await fsLocal.writeFile(
        `.obsidian/themes/${ROSE_NFC}/theme.css`,
        updatedCss.buffer.slice(
          updatedCss.byteOffset,
          updatedCss.byteOffset + updatedCss.byteLength
        ),
        Date.now(),
        Date.now()
      );
      const themeDirsOnDisk = fs.readdirSync(
        path.join(tmpRoot, ".obsidian", "themes")
      );
      assert.equal(
        themeDirsOnDisk.length,
        1,
        `Must not create duplicate NFC+NFD sibling theme folders on disk: ${JSON.stringify(themeDirsOnDisk)}`
      );
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("normalizes remote NFD WebDAV paths to canonical NFC while reading/deleting exact raw server paths on non-normalizing WebDAV servers", async () => {
    const davStore = new Map<
      string,
      { isDir: boolean; content: Buffer; mtimeMs: number }
    >();
    const now = 1770010000000;
    // Simulate a non-normalizing Linux WebDAV server (Apache mod_dav / dufs) populated by macOS in NFD
    for (const dir of [
      "/",
      "/MyVault",
      "/MyVault/.obsidian",
      "/MyVault/.obsidian/themes",
      `/MyVault/.obsidian/themes/${ROSE_NFD}`,
    ]) {
      davStore.set(dir, { isDir: true, content: Buffer.alloc(0), mtimeMs: now });
    }
    const themeCss = Buffer.from("/* Rosé Pine Moon NFD */\n", "utf8");
    davStore.set(`/MyVault/.obsidian/themes/${ROSE_NFD}/theme.css`, {
      isDir: false,
      content: themeCss,
      mtimeMs: now,
    });

    const encodeHref = (p: string, isDir: boolean) => {
      if (p === "/") return "/";
      const encoded = p
        .split("/")
        .map((s) => encodeURIComponent(s))
        .join("/");
      return isDir ? `${encoded}/` : encoded;
    };

    const srv = await listenRandomPort(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      // Strictly NO Unicode normalization on server: NFD != NFC!
      const rawDecoded = decodeURIComponent(u.pathname);
      const p =
        rawDecoded === "" || rawDecoded === "/"
          ? "/"
          : rawDecoded.replace(/\/+$/, "");

      if (req.method === "OPTIONS") {
        res.writeHead(200, { DAV: "1, 2" });
        res.end();
        return;
      }
      if (req.method === "PROPFIND") {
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
            if (path.posix.dirname(k) === p) {
              entries.push([k, v]);
            }
          }
        }
        const xmlItems = entries
          .map(
            ([k, v]) =>
              `<d:response><d:href>${encodeHref(k, v.isDir)}</d:href><d:propstat><d:prop><d:getlastmodified>${new Date(
                v.mtimeMs
              ).toUTCString()}</d:getlastmodified>${
                v.isDir
                  ? "<d:resourcetype><d:collection/></d:resourcetype>"
                  : `<d:resourcetype/><d:getcontentlength>${v.content.byteLength}</d:getcontentlength>`
              }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
          )
          .join("");
        res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${xmlItems}</d:multistatus>`
        );
        return;
      }
      if (req.method === "GET") {
        const item = davStore.get(p);
        if (!item || item.isDir) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Length": String(item.content.byteLength),
        });
        res.end(item.content);
        return;
      }
      if (req.method === "DELETE") {
        if (!davStore.has(p)) {
          res.writeHead(404);
          res.end();
          return;
        }
        davStore.delete(p);
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });

    try {
      const cfg: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        address: srv.origin,
        username: "u",
        password: "p",
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "MyVault",
      };
      const fsDav = new FakeFsWebdav(cfg, "MyVault", async () => {});
      const remoteItems = await fsDav.walk();
      const keys = remoteItems.map((e) => e.key);
      assert.ok(
        keys.includes(`.obsidian/themes/${ROSE_NFC}/theme.css`),
        `Expected canonical NFC key from walk(), got: ${JSON.stringify(keys)}`
      );

      // Reading via canonical NFC key must hit the exact NFD URL on the non-normalizing server!
      const downloaded = Buffer.from(
        await fsDav.readFile(`.obsidian/themes/${ROSE_NFC}/theme.css`)
      );
      assert.deepEqual(downloaded, themeCss);
    } finally {
      await srv.close();
    }
  });

  it("handles Nextcloud NFC-normalizing PROPFIND (<d:href>) without BFS duplicate/loop or base-path mismatch when config/vault uses NFD or mixed %20 + accents", async () => {
    const now = 1770020000000;
    const userNfc = "Ren\u00e9 Dupont";
    const userNfd = "Rene\u0301 Dupont";
    const vaultNfc = "Notes Ros\u00e9";
    const vaultNfd = "Notes Rose\u0301";
    const basePrefixNfc = `/remote.php/dav/files/${userNfc}`;

    const ncStore = new Map<
      string,
      { isDir: boolean; content: Buffer; mtimeMs: number }
    >();
    for (const d of [
      basePrefixNfc,
      `${basePrefixNfc}/${vaultNfc}`,
      `${basePrefixNfc}/${vaultNfc}/.obsidian`,
      `${basePrefixNfc}/${vaultNfc}/.obsidian/themes`,
      `${basePrefixNfc}/${vaultNfc}/.obsidian/themes/${ROSE_NFC}`,
    ]) {
      ncStore.set(d, { isDir: true, content: Buffer.alloc(0), mtimeMs: now });
    }
    ncStore.set(
      `${basePrefixNfc}/${vaultNfc}/.obsidian/themes/${ROSE_NFC}/theme.css`,
      {
        isDir: false,
        content: Buffer.from("/* Nextcloud NFC */", "utf8"),
        mtimeMs: now,
      }
    );

    let propfindCount = 0;
    const srv = await listenRandomPort(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      // Nextcloud normalizes every incoming WebDAV path to NFC (Normalizer::FORM_C)
      const p = decodeURIComponent(u.pathname)
        .normalize("NFC")
        .replace(/\/+$/, "");

      if (req.method === "OPTIONS") {
        res.writeHead(200, {
          DAV: "1, 3, extended-mkcol, nextcloud-checksum-update",
        });
        res.end();
        return;
      }
      if (req.method === "PROPFIND") {
        propfindCount += 1;
        if (propfindCount > 30) {
          res.writeHead(508);
          res.end("Loop Detected");
          return;
        }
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
        // Nextcloud SabreDAV returns lowercase hex percent-encoding in NFC
        const encodeSabre = (str: string, isDir: boolean) => {
          const enc = str
            .split("/")
            .map((s) =>
              encodeURIComponent(s).replace(/%[0-9A-F]{2}/g, (m) =>
                m.toLowerCase()
              )
            )
            .join("/");
          return isDir ? `${enc}/` : enc;
        };
        const xmlItems = entries
          .map(
            ([k, v]) =>
              `<d:response><d:href>${encodeSabre(k, v.isDir)}</d:href><d:propstat><d:prop><d:getlastmodified>${new Date(
                v.mtimeMs
              ).toUTCString()}</d:getlastmodified>${
                v.isDir
                  ? "<d:resourcetype><d:collection/></d:resourcetype>"
                  : `<d:resourcetype/><d:getcontentlength>${v.content.byteLength}</d:getcontentlength>`
              }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
          )
          .join("");
        res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${xmlItems}</d:multistatus>`
        );
        return;
      }
      res.writeHead(405);
      res.end();
    });

    const deadPrimary = await listenRandomPort((_req, res) => {
      res.writeHead(502);
      res.end();
    });

    try {
      // Address has BOTH raw NFD non-ASCII character AND already-encoded %20 space, on fallbackAddress!
      const cfg: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        address: `${deadPrimary.origin}/remote.php/dav/files/Rene\u0301%20Dupont`,
        fallbackAddress: `${srv.origin}/remote.php/dav/files/${userNfd.replace(" ", "%20")}`,
        username: userNfd,
        password: "secret",
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: vaultNfd,
      };
      const fsDav = new FakeFsWebdav(cfg, vaultNfd, async () => {});
      const items = await fsDav.walk();
      const keys = items.map((i) => i.key).sort();
      assert.deepEqual(keys, [
        ".obsidian/",
        ".obsidian/themes/",
        `.obsidian/themes/${ROSE_NFC}/`,
        `.obsidian/themes/${ROSE_NFC}/theme.css`,
      ]);
    } finally {
      await deadPrimary.close();
      await srv.close();
    }
  });

  it("uploads >10 MiB and streamed >=15 MiB files via Nextcloud chunked upload v2 into accented/special-char paths without double-slash or unencoded #/? Destination bugs", async () => {
    const now = 1770030000000;
    const filesPrefix = "/remote.php/dav/files/alice";
    const uploadsPrefix = "/remote.php/dav/uploads/alice";

    const ncFiles = new Map<
      string,
      { isDir: boolean; content: Buffer; mtimeMs: number }
    >();
    for (const d of [
      filesPrefix,
      `${filesPrefix}/MyVault`,
      `${filesPrefix}/MyVault/.obsidian`,
      `${filesPrefix}/MyVault/.obsidian/themes`,
      `${filesPrefix}/MyVault/.obsidian/themes/${ROSE_NFC}`,
    ]) {
      ncFiles.set(d, { isDir: true, content: Buffer.alloc(0), mtimeMs: now });
    }
    const ncUploadJobs = new Map<string, Map<string, Buffer>>();
    const seenDestinations: string[] = [];
    const seenUploadJobIds: string[] = [];

    const srv = await listenRandomPort(async (req, res) => {
      const rawUrl = req.url || "/";
      const u = new URL(rawUrl, "http://127.0.0.1");
      const body = await readReqBody(req);
      const p = decodeURIComponent(u.pathname).replace(/\/+$/, "");

      if (req.method === "OPTIONS") {
        res.writeHead(200, {
          DAV: "1, 3, extended-mkcol, nextcloud-checksum-update",
        });
        res.end();
        return;
      }

      // Strict Nextcloud Chunking v2 validation on /remote.php/dav/uploads/alice/...
      if (p.startsWith(`${uploadsPrefix}/`)) {
        const destHeader = String(req.headers.destination || "");
        seenDestinations.push(destHeader);
        const destParsed = new URL(destHeader);
        // 1. Reject double slashes in Destination pathname (e.g. /files/alice//MyVault/...)
        if (destParsed.pathname.includes("//")) {
          res.writeHead(400);
          res.end(`Invalid double slash in Destination: ${destHeader}`);
          return;
        }
        // 2. Reject unencoded # or ? that leaked into hash/search of Destination URL
        if (destParsed.hash !== "" || destParsed.search !== "") {
          res.writeHead(400);
          res.end(
            `Unencoded # or ? leaked into Destination hash/search: ${destHeader}`
          );
          return;
        }
        const relUpload = u.pathname
          .slice(`${uploadsPrefix}/`.length)
          .replace(/\/+$/, "");
        const segs = relUpload.split("/");
        const jobId = segs[0];
        // 3. Reject double-encoded or non-ASCII upload job IDs
        if (!/^[A-Za-z0-9._-]+$/.test(jobId) || jobId.includes("%")) {
          res.writeHead(400);
          res.end(`Non-ASCII or percent-encoded upload job ID: ${jobId}`);
          return;
        }

        if (req.method === "MKCOL" && segs.length === 1) {
          seenUploadJobIds.push(jobId);
          ncUploadJobs.set(jobId, new Map());
          res.writeHead(201);
          res.end();
          return;
        }
        if (req.method === "PUT" && segs.length === 2) {
          const job = ncUploadJobs.get(jobId);
          if (!job) {
            res.writeHead(404);
            res.end("Upload job folder does not exist");
            return;
          }
          job.set(segs[1], body);
          res.writeHead(201);
          res.end();
          return;
        }
        if (req.method === "MOVE" && segs.length === 2 && segs[1] === ".file") {
          const job = ncUploadJobs.get(jobId);
          if (!job) {
            res.writeHead(404);
            res.end();
            return;
          }
          const destPath = decodeURIComponent(destParsed.pathname);
          const parentPath = path.posix.dirname(destPath);
          if (!ncFiles.get(parentPath)?.isDir) {
            res.writeHead(409);
            res.end(`Destination parent folder does not exist: ${parentPath}`);
            return;
          }
          const assembled = Buffer.concat(
            [...job.entries()]
              .sort((a, b) => a[0].localeCompare(b[0]))
              .map(([, buf]) => buf)
          );
          ncFiles.set(destPath, {
            isDir: false,
            content: assembled,
            mtimeMs: now,
          });
          ncUploadJobs.delete(jobId);
          res.writeHead(201);
          res.end();
          return;
        }
      }

      if (req.method === "PROPFIND") {
        const target = ncFiles.get(p);
        if (!target) {
          res.writeHead(404);
          res.end();
          return;
        }
        const enc = p
          .split("/")
          .map((s) => encodeURIComponent(s))
          .join("/");
        const href = target.isDir ? `${enc}/` : enc;
        res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getlastmodified>${new Date(
            target.mtimeMs
          ).toUTCString()}</d:getlastmodified>${
            target.isDir
              ? "<d:resourcetype><d:collection/></d:resourcetype>"
              : `<d:resourcetype/><d:getcontentlength>${target.content.byteLength}</d:getcontentlength>`
          }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
        );
        return;
      }

      res.writeHead(405);
      res.end();
    });

    try {
      const cfg: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        // Trailing slash on Nextcloud address exercises double/triple slash edge case
        address: `${srv.origin}${filesPrefix}/`,
        username: "alice",
        password: "app-password",
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "MyVault",
      };
      const fsDav = new FakeFsWebdav(cfg, "MyVault", async () => {});
      assert.equal(await fsDav.supportsChunkedWrite(), true);

      // 1. Whole-file > 10 MiB Nextcloud chunked upload with accent + # + ? + ' + %
      const specialRelKey = `.obsidian/themes/${ROSE_NFC}/Rosé #1 'Moon' 100%.bin`;
      const payload11M = Buffer.alloc(11 * 1024 * 1024, 0x5a);
      const ent1 = await fsDav.writeFile(
        specialRelKey,
        payload11M.buffer.slice(
          payload11M.byteOffset,
          payload11M.byteOffset + payload11M.byteLength
        ),
        now,
        now
      );
      assert.equal(ent1.sizeRaw, payload11M.byteLength);

      // 2. Streaming >= 15 MiB Nextcloud chunked upload
      const streamRelKey = `.obsidian/themes/${ROSE_NFC}/Rosé Stream #2.bin`;
      const totalStreamSize = 15 * 1024 * 1024 + 123;
      async function* genChunks(): AsyncGenerator<Uint8Array> {
        let rem = totalStreamSize;
        while (rem > 0) {
          const n = Math.min(rem, 4 * 1024 * 1024);
          rem -= n;
          yield new Uint8Array(n).fill(0x3c);
        }
      }
      const ent2 = await fsDav.writeFileStream(
        streamRelKey,
        genChunks(),
        totalStreamSize,
        now,
        now
      );
      assert.equal(ent2.sizeRaw, totalStreamSize);
      assert.equal(seenUploadJobIds.length, 2);
      assert.notEqual(
        seenUploadJobIds[0],
        seenUploadJobIds[1],
        "Each Nextcloud chunked upload must use a unique ASCII upload folder ID"
      );
    } finally {
      await srv.close();
    }
  });

  it("adversarial counterfactual: deduplicates simultaneous NFC+NFD sibling files consistently and handles apostrophes, 0-byte files, and mixed NFC/NFD segments", async () => {
    const now = 1770040000000;
    const nfcContent = Buffer.from("EXACT-NFC-CONTENT-100-BYTES".padEnd(100, "!"), "utf8");
    const nfdContent = Buffer.from("NFD-7B!", "utf8");
    const cafeNfc = "Caf\u00e9.md";
    const cafeNfd = "Cafe\u0301.md";
    const apostropheRel = `.obsidian/themes/Ros'e Pine Moon/empty.css`;

    const rawStore = new Map<
      string,
      { isDir: boolean; content: Buffer; mtimeMs: number }
    >();
    for (const d of [
      "/",
      "/MyVault",
      "/MyVault/.obsidian",
      "/MyVault/.obsidian/themes",
      "/MyVault/.obsidian/themes/Ros'e Pine Moon",
    ]) {
      rawStore.set(d, { isDir: true, content: Buffer.alloc(0), mtimeMs: now });
    }
    // Insert NFC first, NFD second so naive map-overwrite would mismatch sizeRaw (7) vs readFile (100)!
    rawStore.set(`/MyVault/${cafeNfc}`, {
      isDir: false,
      content: nfcContent,
      mtimeMs: now,
    });
    rawStore.set(`/MyVault/${cafeNfd}`, {
      isDir: false,
      content: nfdContent,
      mtimeMs: now + 5000,
    });
    rawStore.set(`/MyVault/${apostropheRel}`, {
      isDir: false,
      content: Buffer.alloc(0),
      mtimeMs: now,
    });

    const srv = await listenRandomPort(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const rawDecoded = decodeURIComponent(u.pathname);
      const p =
        rawDecoded === "" || rawDecoded === "/"
          ? "/"
          : rawDecoded.replace(/\/+$/, "");

      if (req.method === "OPTIONS") {
        res.writeHead(200, { DAV: "1, 2" });
        res.end();
        return;
      }
      if (req.method === "PROPFIND") {
        const target = rawStore.get(p);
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
          for (const [k, v] of rawStore.entries()) {
            if (k === p || k === "/") continue;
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
                encodeURIComponent(s).replace(/'/g, "%27")
              )
              .join("/");
            const href = k === "/" ? "/" : v.isDir ? `${enc}/` : enc;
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
      if (req.method === "GET") {
        const item = rawStore.get(p);
        if (!item || item.isDir) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Length": String(item.content.byteLength),
        });
        res.end(item.content);
        return;
      }
      res.writeHead(405);
      res.end();
    });

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rs-1054-mixed-"));
    try {
      const cfg: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        address: srv.origin,
        username: "u",
        password: "p",
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "MyVault",
      };
      const fsDav = new FakeFsWebdav(cfg, "MyVault", async () => {});
      const items = await fsDav.walk();
      const cafeItems = items.filter((i) => i.key === cafeNfc);
      assert.equal(
        cafeItems.length,
        1,
        "Simultaneous NFC+NFD remote siblings must deduplicate to a single canonical NFC Entity"
      );
      assert.equal(
        cafeItems[0].sizeRaw,
        nfcContent.byteLength,
        "Entity metadata must match the exact NFC remote entry"
      );
      const cafeBytes = Buffer.from(await fsDav.readFile(cafeNfc));
      assert.deepEqual(cafeBytes, nfcContent);

      const emptyBytes = Buffer.from(await fsDav.readFile(apostropheRel));
      assert.equal(emptyBytes.byteLength, 0);

      // Mixed multi-segment NFD parent + NFC child on local disk
      const ctx = emulateRealObsidianDesktopHiddenFolderAdapter(
        createDiskBackedObsidianVault(tmpRoot, "MixedVault")
      );
      const mixedDir = path.join(
        tmpRoot,
        ".obsidian",
        "themes",
        ROSE_NFD,
        "Sub Caf\u00e9"
      );
      fs.mkdirSync(mixedDir, { recursive: true });
      fs.writeFileSync(path.join(mixedDir, "part.css"), "h1{}", "utf8");
      const fsLocal = new FakeFsLocal(
        ctx.vault as never,
        true,
        false,
        ".obsidian",
        "remotely-save",
        undefined,
        "obsidian",
        ctx.fileManager as never,
        false
      );
      const walked = await fsLocal.walk();
      const targetKey = `.obsidian/themes/${ROSE_NFC}/Sub Caf\u00e9/part.css`;
      assert.ok(walked.some((e) => e.key === targetKey));
      const readMixed = Buffer.from(await fsLocal.readFile(targetKey)).toString(
        "utf8"
      );
      assert.equal(readMixed, "h1{}");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      await srv.close();
    }
  });
});

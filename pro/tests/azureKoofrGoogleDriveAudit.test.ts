import { obsidianMockModule } from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import http from "http";

import {
  DEFAULT_AZUREBLOBSTORAGE_CONFIG,
  FakeFsAzureBlobStorage,
} from "../src/fsAzureBlobStorage";
import {
  DEFAULT_GOOGLEDRIVE_CONFIG,
  FakeFsGoogleDrive,
} from "../src/fsGoogleDrive";
import { DEFAULT_KOOFR_CONFIG, FakeFsKoofr } from "../src/fsKoofr";

function listenLocalHttp(
  handler: http.RequestListener
): Promise<{ origin: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind port"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => srv.close(() => r())),
      });
    });
  });
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) =>
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    );
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

describe("Azure Blob, Koofr, and Google Drive v3 Protocol Contract Regressions", function () {
  this.timeout(30000);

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

  it("Azure Blob: preserves millisecond metadata.mtime in mtimeSvr (preventing 1s Last-Modified same-size overwrite loss) and stats synthesized folders without 404", async () => {
    const blobs = new Map<
      string,
      { buf: Buffer; meta: Record<string, string>; lastModUtc: string }
    >();
    const fixedHttpSecond = "Sat, 02 Jan 2027 13:51:49 GMT";

    const srv = await listenLocalHttp(async (req, res) => {
      const body = await readBody(req);
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const comp = u.searchParams.get("comp");
      const restype = u.searchParams.get("restype");

      if (req.method === "GET" && restype === "container" && comp === "list") {
        const prefix = u.searchParams.get("prefix") || "";
        const items: string[] = [];
        for (const [name, entry] of blobs.entries()) {
          if (!name.startsWith(prefix)) continue;
          const metaXml = Object.entries(entry.meta)
            .map(([k, v]) => `<${k}>${v}</${k}>`)
            .join("");
          items.push(
            `<Blob><Name>${name}</Name><Properties><Last-Modified>${entry.lastModUtc}</Last-Modified><Content-Length>${entry.buf.byteLength}</Content-Length></Properties><Metadata>${metaXml}</Metadata></Blob>`
          );
        }
        const xml = `<?xml version="1.0" encoding="utf-8"?><EnumerationResults><Blobs>${items.join("")}</Blobs><NextMarker /></EnumerationResults>`;
        res.writeHead(200, { "Content-Type": "application/xml" });
        res.end(xml);
        return;
      }

      // Path is /container/<blobPath>
      const decoded = decodeURIComponent(u.pathname).replace(/^\/+/, "");
      const slash = decoded.indexOf("/");
      const blobName = slash >= 0 ? decoded.slice(slash + 1) : "";

      if (req.method === "PUT" && blobName && !comp) {
        const meta: Record<string, string> = {};
        for (const [hk, hv] of Object.entries(req.headers)) {
          if (
            hk.toLowerCase().startsWith("x-ms-meta-") &&
            typeof hv === "string"
          ) {
            meta[hk.toLowerCase().slice("x-ms-meta-".length)] = hv;
          }
        }
        blobs.set(blobName, {
          buf: body,
          meta,
          // Simulate two rapid writes landing in the EXACT same 1-second HTTP Last-Modified bucket!
          lastModUtc: fixedHttpSecond,
        });
        res.writeHead(201, {
          ETag: '"az-etag"',
          "Last-Modified": fixedHttpSecond,
          "x-ms-request-id": "req-1",
        });
        res.end();
        return;
      }

      if (req.method === "HEAD" && blobName) {
        const entry = blobs.get(blobName);
        if (!entry) {
          res.writeHead(404, { "x-ms-error-code": "BlobNotFound" });
          res.end();
          return;
        }
        const headers: Record<string, string> = {
          "Last-Modified": entry.lastModUtc,
          "Content-Length": String(entry.buf.byteLength),
          ETag: '"az-etag"',
        };
        for (const [mk, mv] of Object.entries(entry.meta)) {
          headers[`x-ms-meta-${mk}`] = mv;
        }
        res.writeHead(200, headers);
        res.end();
        return;
      }

      if (req.method === "DELETE" && blobName) {
        const existed = blobs.delete(blobName);
        res.writeHead(existed ? 202 : 404);
        res.end();
        return;
      }

      res.writeHead(404);
      res.end();
    });

    try {
      const fsAz = new FakeFsAzureBlobStorage(
        {
          ...DEFAULT_AZUREBLOBSTORAGE_CONFIG,
          containerSasUrl: `${srv.origin}/mycontainer?sv=2024-11-04&sr=c&sp=racwdl&sig=fake`,
          containerName: "mycontainer",
          remotePrefix: "team/vault",
          generateFolderObject: false,
        },
        "MyVault"
      );

      // 1. Synthesized folder mkdir + stat must not throw 404 BlobNotFound
      const folderEnt = await fsAz.mkdir("notes/", 1780000001000, 1780000001000);
      assert.equal(folderEnt.synthesizedFolder, true);
      const statFolder = await fsAz.stat("notes/");
      assert.equal(statFolder.key, "notes/");
      assert.equal(statFolder.synthesizedFolder, true);

      // 2. Two rapid same-byte-length writes within the SAME 1-second HTTP Last-Modified window
      const e1 = await fsAz.writeFile(
        "notes/todo.md",
        new Uint8Array(80).buffer,
        1780000002000,
        1780000002000
      );
      const e2 = await fsAz.writeFile(
        "notes/todo.md",
        new Uint8Array(80).buffer,
        1780000006000,
        1780000002000
      );
      assert.equal(e1.mtimeSvr, 1780000002000);
      assert.equal(e2.mtimeSvr, 1780000006000);
      assert.notEqual(
        e1.mtimeSvr,
        e2.mtimeSvr,
        "mtimeSvr must reflect x-ms-meta-mtime so Sync V3 detects sub-second same-size overwrites"
      );

      // 3. Stale synthFoldersCache entries must be cleared on subsequent walk() after deletion
      const walked1 = await fsAz.walk();
      assert.equal(
        walked1.some((x) => x.key === "notes/"),
        true
      );
      await fsAz.rm("notes/todo.md");
      const walked2 = await fsAz.walk();
      assert.deepEqual(walked2, []);
    } finally {
      await srv.close();
    }
  });

  it("Koofr: returns vault-relative Entity keys on stat()/writeFile() (never prepending remoteBaseDir) and initializes multi-segment remoteBaseDir", async () => {
    const folders = new Set<string>(["/"]);
    const files = new Map<string, { buf: Buffer; modified: number }>();

    const srv = await listenLocalHttp(async (req, res) => {
      const body = await readBody(req);
      const u = new URL(req.url || "/", "http://127.0.0.1");

      if (req.method === "GET" && u.pathname === "/api/v2.1/places") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ places: [{ id: "mnt-1", isPrimary: true }] })
        );
        return;
      }
      if (
        req.method === "GET" &&
        u.pathname === "/api/v2.1/mounts/mnt-1/files/list"
      ) {
        const dir = u.searchParams.get("path") || "/";
        const pfx = dir === "/" ? "/" : `${dir}/`;
        const out: unknown[] = [];
        for (const f of folders) {
          if (f !== dir && f.startsWith(pfx) && !f.slice(pfx.length).includes("/")) {
            out.push({
              name: f.slice(pfx.length),
              type: "dir",
              modified: 1780000000000,
              size: 0,
              contentType: "",
              tags: {},
            });
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ files: out }));
        return;
      }
      if (
        req.method === "POST" &&
        u.pathname === "/api/v2.1/mounts/mnt-1/files/folder"
      ) {
        const parent = u.searchParams.get("path") || "/";
        const { name } = JSON.parse(body.toString("utf8"));
        assert.equal(
          name.includes("/"),
          false,
          "Koofr folder creation name must be a single segment without '/'"
        );
        const full = parent === "/" ? `/${name}` : `${parent}/${name}`;
        folders.add(full);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name }));
        return;
      }
      if (
        req.method === "POST" &&
        u.pathname === "/content/api/v2.1/mounts/mnt-1/files/put"
      ) {
        const parent = u.searchParams.get("path") || "/";
        const filename = u.searchParams.get("filename") || "";
        const modified = Number(u.searchParams.get("modified") || Date.now());
        const full = parent === "/" ? `/${filename}` : `${parent}/${filename}`;
        files.set(full, { buf: body, modified });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name: filename,
            type: "file",
            modified,
            size: body.byteLength,
            contentType: "application/octet-stream",
            tags: {},
          })
        );
        return;
      }
      if (
        req.method === "GET" &&
        u.pathname === "/api/v2.1/mounts/mnt-1/files/info"
      ) {
        const p = u.searchParams.get("path") || "/";
        if (folders.has(p)) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              name: p.split("/").pop() || "",
              type: "dir",
              modified: 1780000000000,
              size: 0,
              contentType: "",
              tags: {},
            })
          );
          return;
        }
        const f = files.get(p);
        if (f) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              name: p.split("/").pop() || "",
              type: "file",
              modified: f.modified,
              size: f.buf.byteLength,
              contentType: "application/octet-stream",
              tags: {},
            })
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const koofr = new FakeFsKoofr(
        {
          ...DEFAULT_KOOFR_CONFIG,
          api: srv.origin,
          accessToken: "tok",
          refreshToken: "ref",
          accessTokenExpiresAtTimeMs: Date.now() + 3600000,
          remoteBaseDir: "/org-team/sub-vault/",
        },
        "MyVault",
        async () => {}
      );

      const dirEnt = await koofr.mkdir("docs/");
      assert.equal(dirEnt.key, "docs/");
      assert.equal(dirEnt.keyRaw, "docs/");

      const rootFileEnt = await koofr.writeFile(
        "readme.md",
        new TextEncoder().encode("root").buffer,
        1780000005000,
        1780000005000
      );
      assert.equal(rootFileEnt.key, "readme.md");

      const nestedFileEnt = await koofr.writeFile(
        "docs/spec.md",
        new TextEncoder().encode("nested").buffer,
        1780000006000,
        1780000006000
      );
      assert.equal(nestedFileEnt.key, "docs/spec.md");

      const statNested = await koofr.stat("docs/spec.md");
      assert.equal(statNested.key, "docs/spec.md");
      assert.equal(folders.has("/org-team"), true);
      assert.equal(folders.has("/org-team/sub-vault"), true);
      assert.equal(folders.has("/org-team/sub-vault/docs"), true);
    } finally {
      await srv.close();
    }
  });

  it("Google Drive v3: uses RFC 2387 multipart/related, PATCHes existing fileId without duplicate creation, sends JSON Content-Type on trash, preserves nested stat() key, and awaits token in revokeAuth()", async () => {
    interface StoredGDItem {
      id: string;
      name: string;
      mimeType: string;
      parents: string[];
      trashed: boolean;
      modifiedTime: string;
      buf: Buffer;
    }
    const items = new Map<string, StoredGDItem>();
    let idSeq = 0;
    const recordedUploads: Array<{
      method: string;
      pathname: string;
      contentType: string;
      meta: Record<string, unknown>;
    }> = [];
    const recordedPatches: Array<{
      pathname: string;
      contentType: string;
      body: Record<string, unknown>;
    }> = [];
    let revokedTokenQuery = "";

    const srv = await listenLocalHttp(async (req, res) => {
      const body = await readBody(req);
      const u = new URL(req.url || "/", "http://127.0.0.1");

      if (req.method === "POST" && u.pathname === "/revoke") {
        revokedTokenQuery = u.searchParams.get("token") || "";
        res.writeHead(200);
        res.end();
        return;
      }

      if (req.method === "GET" && u.pathname === "/drive/v3/files") {
        const q = u.searchParams.get("q") || "";
        const parentMatch = q.match(/'([^']+)' in parents/);
        const nameMatch = q.match(/name = '((?:\\'|[^'])*)'/);
        let list = [...items.values()].filter((x) => !x.trashed);
        if (parentMatch) {
          list = list.filter((x) => x.parents.includes(parentMatch[1]));
        }
        if (nameMatch) {
          const nm = nameMatch[1].replace(/\\'/g, "'");
          list = list.filter((x) => x.name === nm);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            kind: "drive#fileList",
            files: list.map((x) => ({
              id: x.id,
              name: x.name,
              mimeType: x.mimeType,
              parents: x.parents,
              trashed: x.trashed,
              modifiedTime: x.modifiedTime,
              size: String(x.buf.byteLength),
              md5Checksum: crypto
                .createHash("md5")
                .update(x.buf)
                .digest("hex"),
            })),
          })
        );
        return;
      }

      if (req.method === "POST" && u.pathname === "/drive/v3/files") {
        const meta = JSON.parse(body.toString("utf8"));
        const id = `gd-${++idSeq}`;
        const rec: StoredGDItem = {
          id,
          name: meta.name,
          mimeType: meta.mimeType,
          parents: meta.parents || [],
          trashed: false,
          modifiedTime: meta.modifiedTime || new Date().toISOString(),
          buf: Buffer.alloc(0),
        };
        items.set(id, rec);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(rec));
        return;
      }

      if (
        (req.method === "POST" || req.method === "PATCH") &&
        u.pathname.startsWith("/upload/drive/v3/files")
      ) {
        const ct = String(req.headers["content-type"] || "");
        assert.match(
          ct,
          /^multipart\/related;\s*boundary=/i,
          `Google Drive multipart upload must use RFC 2387 multipart/related, got ${ct}`
        );
        const boundary = ct.split("boundary=")[1].trim();
        const rawStr = body.toString("latin1");
        const parts = rawStr.split(`--${boundary}`).slice(1, -1);
        const metaPart = parts[0].split("\r\n\r\n")[1].replace(/\r\n$/, "");
        const mediaPartLatin1 = parts[1]
          .split("\r\n\r\n")
          .slice(1)
          .join("\r\n\r\n")
          .replace(/\r\n$/, "");
        const meta = JSON.parse(metaPart);
        const mediaBuf = Buffer.from(mediaPartLatin1, "latin1");
        recordedUploads.push({
          method: req.method,
          pathname: u.pathname,
          contentType: ct,
          meta,
        });

        if (req.method === "POST") {
          const id = `gd-${++idSeq}`;
          const rec: StoredGDItem = {
            id,
            name: meta.name,
            mimeType: "application/octet-stream",
            parents: meta.parents || [],
            trashed: false,
            modifiedTime: meta.modifiedTime || new Date().toISOString(),
            buf: mediaBuf,
          };
          items.set(id, rec);
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ...rec,
              size: String(rec.buf.byteLength),
            })
          );
          return;
        }

        // PATCH /upload/drive/v3/files/:fileId
        assert.equal(
          "parents" in meta,
          false,
          "Google Drive files.update must NOT include non-writable parents field in metadata"
        );
        const targetId = u.pathname.slice("/upload/drive/v3/files/".length);
        const existing = items.get(targetId)!;
        existing.buf = mediaBuf;
        if (meta.modifiedTime) existing.modifiedTime = meta.modifiedTime;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ...existing,
            size: String(existing.buf.byteLength),
          })
        );
        return;
      }

      if (req.method === "GET" && u.pathname.startsWith("/drive/v3/files/")) {
        const id = u.pathname.slice("/drive/v3/files/".length);
        const rec = items.get(id)!;
        if (u.searchParams.get("alt") === "media") {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(rec.buf);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ...rec,
            size: String(rec.buf.byteLength),
          })
        );
        return;
      }

      if (req.method === "PATCH" && u.pathname.startsWith("/drive/v3/files/")) {
        const ct = String(req.headers["content-type"] || "");
        const parsed = JSON.parse(body.toString("utf8"));
        recordedPatches.push({
          pathname: u.pathname,
          contentType: ct,
          body: parsed,
        });
        const id = u.pathname.slice("/drive/v3/files/".length);
        const rec = items.get(id)!;
        if (typeof parsed.trashed === "boolean") rec.trashed = parsed.trashed;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ...rec,
            size: String(rec.buf.byteLength),
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    try {
      const gd = new FakeFsGoogleDrive(
        {
          ...DEFAULT_GOOGLEDRIVE_CONFIG,
          apiBaseUrl: srv.origin,
          oauthBaseUrl: srv.origin,
          accessToken: "gd-real-token-123",
          refreshToken: "gd-refresh-123",
          accessTokenExpiresAtTimeMs: Date.now() + 3600000,
          remoteBaseDir: "VaultRoot",
        },
        "VaultRoot",
        async () => {}
      );

      await gd.mkdir("sub/");
      const created = await gd.writeFile(
        "sub/doc.bin",
        new Uint8Array([0x00, 0xff, 0x80, 0x0a]).buffer,
        1780000001000,
        1780000001000
      );
      assert.equal(created.key, "sub/doc.bin");
      assert.equal(recordedUploads.length, 1);
      assert.equal(recordedUploads[0].method, "POST");

      // Stat on nested file must preserve "sub/doc.bin" key (not strip "sub/")
      const st = await gd.stat("sub/doc.bin");
      assert.equal(st.key, "sub/doc.bin");

      // Overwriting existing file must PATCH the same fileId instead of POSTing a duplicate!
      const updated = await gd.writeFile(
        "sub/doc.bin",
        new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42]).buffer,
        1780000009000,
        1780000001000
      );
      assert.equal(recordedUploads.length, 2);
      assert.equal(recordedUploads[1].method, "PATCH");
      assert.equal((updated as { id?: string }).id, (created as { id?: string }).id);

      const walked = await gd.walk();
      assert.deepEqual(
        walked.map((x) => x.key).sort(),
        ["sub/", "sub/doc.bin"]
      );
      assert.deepEqual(
        new Uint8Array(await gd.readFile("sub/doc.bin")),
        new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42])
      );

      // rm() must send Content-Type: application/json and evict cached ID
      await gd.rm("sub/doc.bin");
      assert.equal(recordedPatches.length, 1);
      assert.match(recordedPatches[0].contentType, /application\/json/i);
      assert.equal(recordedPatches[0].body.trashed, true);

      // revokeAuth() must await token (not send "[object Promise]")
      await gd.revokeAuth();
      assert.equal(revokedTokenQuery, "gd-real-token-123");
    } finally {
      await srv.close();
    }
  });
});

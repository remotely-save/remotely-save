import { obsidianMockModule } from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import http from "http";

import {
  DEFAULT_GOOGLEDRIVE_CONFIG,
  FakeFsGoogleDrive,
} from "../src/fsGoogleDrive";

const FOLDER_MIME = "application/vnd.google-apps.folder";

interface StoredGDItem {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  modifiedTime: string;
  buf: Buffer;
}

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

async function startMockGoogleDriveV3Server(options?: {
  reverseListOrder?: boolean;
}) {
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
      if (options?.reverseListOrder) {
        list = list.reverse();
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
      assert.equal(
        "createdTime" in meta,
        false,
        "Google Drive files.update must NOT include non-writable createdTime field in metadata"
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

  return {
    origin: srv.origin,
    close: srv.close,
    items,
    recordedUploads,
    recordedPatches,
    getRevokedTokenQuery: () => revokedTokenQuery,
  };
}

describe("Google Drive v3: multipart/related, in-place PATCH updates (#1144), duplicate convergence, and lazy folder discovery", function () {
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

  it("uses RFC 2387 multipart/related, PATCHes existing fileId without duplicate creation, sends JSON Content-Type on trash, preserves nested stat() key, and awaits token in revokeAuth()", async () => {
    const srv = await startMockGoogleDriveV3Server();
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
      assert.equal(srv.recordedUploads.length, 1);
      assert.equal(srv.recordedUploads[0].method, "POST");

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
      assert.equal(srv.recordedUploads.length, 2);
      assert.equal(srv.recordedUploads[1].method, "PATCH");
      assert.equal(
        (updated as { id?: string }).id,
        (created as { id?: string }).id
      );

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
      assert.equal(srv.recordedPatches.length, 1);
      assert.match(srv.recordedPatches[0].contentType, /application\/json/i);
      assert.equal(srv.recordedPatches[0].body.trashed, true);

      // revokeAuth() must await token (not send "[object Promise]")
      await gd.revokeAuth();
      assert.equal(srv.getRevokedTokenQuery(), "gd-real-token-123");
    } finally {
      await srv.close();
    }
  });

  it("converges deterministically to the newest copy when pre-existing duplicate files or folders exist on Google Drive (#1144)", async () => {
    for (const reverseListOrder of [false, true]) {
      const srv = await startMockGoogleDriveV3Server({ reverseListOrder });
      try {
        // Seed VaultRoot + historical duplicates created by <= 0.5.25 POST bug
        srv.items.set("vault-root", {
          id: "vault-root",
          name: "DupVault",
          mimeType: FOLDER_MIME,
          parents: [],
          trashed: false,
          modifiedTime: "2027-01-01T00:00:00.000Z",
          buf: Buffer.alloc(0),
        });
        srv.items.set("dup-old", {
          id: "dup-old",
          name: "note.md",
          mimeType: "text/markdown",
          parents: ["vault-root"],
          trashed: false,
          modifiedTime: "2027-01-01T01:00:00.000Z",
          buf: Buffer.from("stale-v1", "utf8"),
        });
        srv.items.set("dup-new", {
          id: "dup-new",
          name: "note.md",
          mimeType: "text/markdown",
          parents: ["vault-root"],
          trashed: false,
          modifiedTime: "2027-01-01T05:00:00.000Z",
          buf: Buffer.from("latest-v3", "utf8"),
        });
        srv.items.set("dup-mid", {
          id: "dup-mid",
          name: "note.md",
          mimeType: "text/markdown",
          parents: ["vault-root"],
          trashed: false,
          modifiedTime: "2027-01-01T03:00:00.000Z",
          buf: Buffer.from("mid-v2", "utf8"),
        });

        // Also seed two duplicate same-named folders each containing child files
        srv.items.set("folder-a", {
          id: "folder-a",
          name: "journal",
          mimeType: FOLDER_MIME,
          parents: ["vault-root"],
          trashed: false,
          modifiedTime: "2027-01-01T01:00:00.000Z",
          buf: Buffer.alloc(0),
        });
        srv.items.set("folder-b", {
          id: "folder-b",
          name: "journal",
          mimeType: FOLDER_MIME,
          parents: ["vault-root"],
          trashed: false,
          modifiedTime: "2027-01-01T02:00:00.000Z",
          buf: Buffer.alloc(0),
        });
        srv.items.set("child-old", {
          id: "child-old",
          name: "2027-01-02.md",
          mimeType: "text/markdown",
          parents: ["folder-a"],
          trashed: false,
          modifiedTime: "2027-01-01T02:00:00.000Z",
          buf: Buffer.from("journal-old", "utf8"),
        });
        srv.items.set("child-new", {
          id: "child-new",
          name: "2027-01-02.md",
          mimeType: "text/markdown",
          parents: ["folder-b"],
          trashed: false,
          modifiedTime: "2027-01-01T06:00:00.000Z",
          buf: Buffer.from("journal-newest", "utf8"),
        });
        srv.items.set("child-unique", {
          id: "child-unique",
          name: "only-in-a.md",
          mimeType: "text/markdown",
          parents: ["folder-a"],
          trashed: false,
          modifiedTime: "2027-01-01T02:30:00.000Z",
          buf: Buffer.from("preserved-from-folder-a", "utf8"),
        });

        const gd = new FakeFsGoogleDrive(
          {
            ...DEFAULT_GOOGLEDRIVE_CONFIG,
            apiBaseUrl: srv.origin,
            oauthBaseUrl: srv.origin,
            accessToken: "gd-tok",
            refreshToken: "gd-ref",
            accessTokenExpiresAtTimeMs: Date.now() + 3600000,
            remoteBaseDir: "DupVault",
          },
          "DupVault",
          async () => {}
        );

        const entities = await gd.walk();
        assert.deepEqual(
          entities.map((e) => e.key).sort(),
          [
            "journal/",
            "journal/2027-01-02.md",
            "journal/only-in-a.md",
            "note.md",
          ],
          `walk() must emit exactly 1 canonical Entity per key (reverseListOrder=${reverseListOrder})`
        );

        const noteContent = Buffer.from(await gd.readFile("note.md")).toString(
          "utf8"
        );
        assert.equal(noteContent, "latest-v3");
        const journalContent = Buffer.from(
          await gd.readFile("journal/2027-01-02.md")
        ).toString("utf8");
        assert.equal(journalContent, "journal-newest");
        const uniqueContent = Buffer.from(
          await gd.readFile("journal/only-in-a.md")
        ).toString("utf8");
        assert.equal(uniqueContent, "preserved-from-folder-a");

        // Subsequent overwrite must PATCH dup-new in place rather than POSTing a 4th copy!
        await gd.writeFile(
          "note.md",
          new TextEncoder().encode("updated-v4").buffer,
          Date.parse("2027-01-01T08:00:00.000Z"),
          Date.parse("2027-01-01T01:00:00.000Z")
        );
        assert.equal(srv.recordedUploads.length, 1);
        assert.equal(srv.recordedUploads[0].method, "PATCH");
        assert.equal(
          srv.recordedUploads[0].pathname,
          "/upload/drive/v3/files/dup-new"
        );
      } finally {
        await srv.close();
      }
    }
  });

  it("reuses existing remote folders and PATCHes existing files in place even when writeFile/mkdir/readFile are called without a prior walk()", async () => {
    const srv = await startMockGoogleDriveV3Server();
    try {
      const makeClient = () =>
        new FakeFsGoogleDrive(
          {
            ...DEFAULT_GOOGLEDRIVE_CONFIG,
            apiBaseUrl: srv.origin,
            oauthBaseUrl: srv.origin,
            accessToken: "gd-tok",
            refreshToken: "gd-ref",
            accessTokenExpiresAtTimeMs: Date.now() + 3600000,
            remoteBaseDir: "LazyVault",
          },
          "LazyVault",
          async () => {}
        );

      // Client 1 creates nested folder + file
      const client1 = makeClient();
      const folder1 = await client1.mkdir("projects/");
      const file1 = await client1.writeFile(
        "projects/roadmap.md",
        new TextEncoder().encode("v1").buffer,
        1780000010000,
        1780000010000
      );

      // Client 2 (fresh instance, NO walk() called!) calls mkdir + writeFile + readFile
      const client2 = makeClient();
      const folder2 = await client2.mkdir("projects/");
      assert.equal(
        (folder2 as { id?: string }).id,
        (folder1 as { id?: string }).id,
        "Fresh FakeFsGoogleDrive.mkdir without walk() must reuse existing remote folder instead of duplicating"
      );

      const file2 = await client2.writeFile(
        "projects/roadmap.md",
        new TextEncoder().encode("v2-in-place").buffer,
        1780000020000,
        1780000010000
      );
      assert.equal(
        (file2 as { id?: string }).id,
        (file1 as { id?: string }).id,
        "Fresh FakeFsGoogleDrive.writeFile without walk() must PATCH existing remote file in place"
      );

      // Client 3 (fresh instance, NO walk() called!) reads and stats nested file directly
      const client3 = makeClient();
      const st3 = await client3.stat("projects/roadmap.md");
      assert.equal(st3.key, "projects/roadmap.md");
      const content3 = Buffer.from(
        await client3.readFile("projects/roadmap.md")
      ).toString("utf8");
      assert.equal(content3, "v2-in-place");
    } finally {
      await srv.close();
    }
  });
});

import {
  clearRecordedObsidianRequests,
  obsidianMockModule,
} from "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import http from "http";
import path from "path";

import type { WebdavConfig } from "../src/baseTypes";
import {
  DEFAULT_WEBDAV_CONFIG,
  FakeFsWebdav,
  buildWebdavClientAuthOptions,
  encodeWebdavBasicAuthCredential,
} from "../src/fsWebdav";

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

function md5HexUtf8(input: string): string {
  return crypto.createHash("md5").update(input, "utf8").digest("hex");
}

function verifyBasicAuthUtf8(
  authHeader: string | undefined,
  expectedUser: string,
  expectedPass: string
): boolean {
  if (!authHeader || !/^Basic /i.test(authHeader)) {
    return false;
  }
  const b64 = authHeader.slice(6).trim();
  const rawBytes = Buffer.from(b64, "base64");
  const expectedBytes = Buffer.from(`${expectedUser}:${expectedPass}`, "utf8");
  return (
    rawBytes.length === expectedBytes.length &&
    crypto.timingSafeEqual(rawBytes, expectedBytes)
  );
}

function parseDigestParams(authHeader: string): Record<string, string> {
  const out: Record<string, string> = {};
  const body = authHeader.replace(/^Digest\s+/i, "");
  const re = /([a-z0-9_-]+)=(?:"([^"]*)"|([^\s,]+))/gi;
  let match: RegExpExecArray | null = re.exec(body);
  while (match !== null) {
    out[match[1]] = match[2] !== undefined ? match[2] : match[3];
    match = re.exec(body);
  }
  return out;
}

function verifyDigestAuthUtf8(
  authHeader: string | undefined,
  method: string,
  expectedUser: string,
  expectedPass: string,
  realm: string,
  expectedNonce: string
): boolean {
  if (!authHeader || !/^Digest /i.test(authHeader)) {
    return false;
  }
  const params = parseDigestParams(authHeader);
  if (
    params.username !== expectedUser ||
    params.realm !== realm ||
    params.nonce !== expectedNonce ||
    !params.uri ||
    !params.response
  ) {
    return false;
  }
  const ha1 = md5HexUtf8(`${expectedUser}:${realm}:${expectedPass}`);
  const ha2 = md5HexUtf8(`${method.toUpperCase()}:${params.uri}`);
  const expectedResponse =
    params.qop === "auth"
      ? md5HexUtf8(
          `${ha1}:${expectedNonce}:${params.nc}:${params.cnonce}:auth:${ha2}`
        )
      : md5HexUtf8(`${ha1}:${expectedNonce}:${ha2}`);
  return params.response === expectedResponse;
}

describe("WebDAV Basic & Digest authentication with special-character credentials (#1038)", function () {
  this.timeout(60000);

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

  it("preserves all pure-ASCII credentials bit-for-bit while UTF-8 encoding Latin-1 Supplement (U+0080..U+00FF) and >U+00FF characters for Basic Auth", () => {
    const asciiSamples = [
      "simplePass123",
      "p@ss$word$1$2$&",
      "user@domain.com",
      "col:on:in:pass!#%^&*()-_=+[]{};',./<>?~`",
    ];
    for (const s of asciiSamples) {
      assert.equal(
        encodeWebdavBasicAuthCredential(s),
        s,
        `Pure ASCII credential must remain 100% untouched: ${s}`
      );
    }

    const nonAsciiSamples = [
      "p§ss$123@äöüß", // German keyboard Latin-1 Supplement (U+00A7, U+00E4..U+00FC, U+00DF)
      "René£¤°µçñ", // French/Spanish Latin-1 Supplement (U+0080..U+00FF)
      "p€ss$密码🔑123", // BMP > U+00FF + CJK + Astral surrogate-pair Emoji
    ];
    for (const s of nonAsciiSamples) {
      // Revert counterfactual: legacy !/[^\u0000-\u00ff]/.test(s) skipped Latin-1 Supplement!
      const encoded = encodeWebdavBasicAuthCredential(s);
      const latin1CodeUnits = Buffer.from(encoded, "latin1");
      const expectedUtf8 = Buffer.from(s, "utf8");
      assert.deepEqual(
        latin1CodeUnits,
        expectedUtf8,
        `Basic Auth binary string code units must equal exact UTF-8 bytes for: ${s}`
      );

      const basicOpts = buildWebdavClientAuthOptions(
        "alice@uni.de",
        s,
        "basic"
      );
      assert.equal(basicOpts.password, encoded);

      // Digest Auth must NOT pre-encode (webdav's internal md5 already UTF-8 encodes)
      const digestOpts = buildWebdavClientAuthOptions(
        "alice@uni.de",
        s,
        "digest"
      );
      assert.equal(
        digestOpts.password,
        s,
        `Digest Auth must receive raw JS Unicode string without double UTF-8 encoding: ${s}`
      );
    }
  });

  it("authenticates end-to-end over RFC 7617 UTF-8 Basic Auth (including Nextcloud chunked uploads) with @, $, :, Latin-1 Supplement (§, ä, é), €, CJK, and Emoji passwords", async () => {
    const now = 1770050000000;
    const filesPrefix = "/remote.php/dav/files/alice@uni-ulm.de";
    const uploadsPrefix = "/remote.php/dav/uploads/alice@uni-ulm.de";

    const expectedUser = "alice@uni-ulm.de";
    const expectedPass = "p@ss$1$2:§£äöüßé€密🔑!";

    const davStore = new Map<
      string,
      { isDir: boolean; content: Buffer; mtimeMs: number }
    >();
    const uploadJobs = new Map<string, Map<string, Buffer>>();

    const resetStore = () => {
      davStore.clear();
      uploadJobs.clear();
      davStore.set(filesPrefix, {
        isDir: true,
        content: Buffer.alloc(0),
        mtimeMs: now,
      });
      davStore.set(`${filesPrefix}/AuthVault`, {
        isDir: true,
        content: Buffer.alloc(0),
        mtimeMs: now,
      });
    };
    resetStore();

    const srv = await listenRandomPort(async (req, res) => {
      const body = await readReqBody(req);
      if (
        !verifyBasicAuthUtf8(
          req.headers.authorization,
          expectedUser,
          expectedPass
        )
      ) {
        res.writeHead(401, {
          "WWW-Authenticate": 'Basic realm="Nextcloud", charset="UTF-8"',
        });
        res.end("Unauthorized");
        return;
      }

      const u = new URL(req.url || "/", "http://127.0.0.1");
      const p = decodeURIComponent(u.pathname).replace(/\/+$/, "");

      if (req.method === "OPTIONS") {
        res.writeHead(200, {
          DAV: "1, 3, extended-mkcol, nextcloud-checksum-update",
        });
        res.end();
        return;
      }

      if (p.startsWith(`${uploadsPrefix}/`)) {
        const rel = u.pathname
          .slice(`${uploadsPrefix}/`.length)
          .replace(/\/+$/, "");
        const segs = rel.split("/");
        const jobId = segs[0];
        if (req.method === "MKCOL" && segs.length === 1) {
          uploadJobs.set(jobId, new Map());
          res.writeHead(201);
          res.end();
          return;
        }
        if (req.method === "PUT" && segs.length === 2) {
          uploadJobs.get(jobId)!.set(segs[1], body);
          res.writeHead(201);
          res.end();
          return;
        }
        if (req.method === "MOVE" && segs.length === 2 && segs[1] === ".file") {
          const destHeader = String(req.headers.destination || "");
          const destPath = decodeURIComponent(
            new URL(destHeader).pathname
          ).replace(/\/+/g, "/");
          const job = uploadJobs.get(jobId)!;
          const assembled = Buffer.concat(
            [...job.entries()]
              .sort((a, b) => a[0].localeCompare(b[0]))
              .map(([, buf]) => buf)
          );
          davStore.set(destPath, {
            isDir: false,
            content: assembled,
            mtimeMs: now,
          });
          uploadJobs.delete(jobId);
          res.writeHead(201);
          res.end();
          return;
        }
      }

      if (req.method === "PROPFIND") {
        const item = davStore.get(p);
        if (!item) {
          res.writeHead(404);
          res.end();
          return;
        }
        const depth = String(req.headers.depth ?? "1");
        const entries: Array<
          [string, { isDir: boolean; content: Buffer; mtimeMs: number }]
        > = [[p, item]];
        if (item.isDir && depth !== "0") {
          for (const [k, v] of davStore.entries()) {
            if (k !== p && path.posix.dirname(k) === p) {
              entries.push([k, v]);
            }
          }
        }
        const xmlItems = entries
          .map(([k, v]) => {
            const href =
              k
                .split("/")
                .map((s) => encodeURIComponent(s))
                .join("/") + (v.isDir ? "/" : "");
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
        davStore.set(p, {
          isDir: true,
          content: Buffer.alloc(0),
          mtimeMs: now,
        });
        res.writeHead(201);
        res.end();
        return;
      }

      if (req.method === "PUT") {
        davStore.set(p, { isDir: false, content: body, mtimeMs: now });
        res.writeHead(201);
        res.end();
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
        address: `${srv.origin}${filesPrefix}`,
        username: expectedUser,
        password: expectedPass,
        authType: "basic",
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "AuthVault",
      };
      const fsDav = new FakeFsWebdav(cfg, "AuthVault", async () => {});

      // 1. checkConnect + regular small file write/read
      assert.equal(await fsDav.checkConnect(), true);
      const smallBytes = Buffer.from("Hello special-char WebDAV!", "utf8");
      await fsDav.writeFile(
        "note.md",
        smallBytes.buffer.slice(
          smallBytes.byteOffset,
          smallBytes.byteOffset + smallBytes.byteLength
        ),
        now,
        now
      );
      const readBack = Buffer.from(await fsDav.readFile("note.md"));
      assert.deepEqual(readBack, smallBytes);

      // 2. Nextcloud chunked upload > 10 MiB (exercises second createClient site)
      const large11M = Buffer.alloc(11 * 1024 * 1024, 0x41);
      const ent11M = await fsDav.writeFile(
        "chunked-11m.bin",
        large11M.buffer.slice(
          large11M.byteOffset,
          large11M.byteOffset + large11M.byteLength
        ),
        now,
        now
      );
      assert.equal(ent11M.sizeRaw, large11M.byteLength);

      // 3. Nextcloud streaming upload >= 15 MiB (exercises third createClient site)
      const streamLen = 15 * 1024 * 1024 + 77;
      async function* streamGen(): AsyncGenerator<Uint8Array> {
        let rem = streamLen;
        while (rem > 0) {
          const n = Math.min(rem, 5 * 1024 * 1024);
          rem -= n;
          yield new Uint8Array(n).fill(0x42);
        }
      }
      const entStream = await fsDav.writeFileStream(
        "streamed-15m.bin",
        streamGen(),
        streamLen,
        now,
        now
      );
      assert.equal(entStream.sizeRaw, streamLen);

      // 4. Negative counterfactual: wrong password must deterministically fail checkConnect (401)
      const badFsDav = new FakeFsWebdav(
        {
          ...cfg,
          password: "p@ss$1$2:§£äöüßé€密🔑?",
        },
        "AuthVault",
        async () => {}
      );
      assert.equal(await badFsDav.checkConnect(), false);
    } finally {
      await srv.close();
    }
  });

  it("authenticates end-to-end over RFC 7616 Digest Auth with ASCII (@, $), Latin-1 Supplement (§, ä, é), and >U+00FF (€, CJK) passwords without double UTF-8 encoding", async () => {
    const now = 1770060000000;
    const realm = "DigestWebDAV";
    const serverNonce = "dcd98b7102dd2f0e8b11d0f600bfb0c093";
    const expectedUser = "bob@domain.org";
    const expectedPass = "d$g@st:§äöüßé€密码!";

    const davStore = new Map<
      string,
      { isDir: boolean; content: Buffer; mtimeMs: number }
    >([
      ["/", { isDir: true, content: Buffer.alloc(0), mtimeMs: now }],
      ["/DigestVault", { isDir: true, content: Buffer.alloc(0), mtimeMs: now }],
    ]);

    const srv = await listenRandomPort(async (req, res) => {
      const body = await readReqBody(req);
      if (
        !verifyDigestAuthUtf8(
          req.headers.authorization,
          req.method || "GET",
          expectedUser,
          expectedPass,
          realm,
          serverNonce
        )
      ) {
        res.writeHead(401, {
          "WWW-Authenticate": `Digest realm="${realm}", qop="auth", nonce="${serverNonce}", opaque="5ccc069c403ebaf9f0171e9517f40e41"`,
        });
        res.end("Digest Auth Required");
        return;
      }

      const u = new URL(req.url || "/", "http://127.0.0.1");
      const p = decodeURIComponent(u.pathname).replace(/\/+$/, "") || "/";

      if (req.method === "OPTIONS") {
        res.writeHead(200, { DAV: "1, 2" });
        res.end();
        return;
      }
      if (req.method === "PROPFIND") {
        const item = davStore.get(p);
        if (!item) {
          res.writeHead(404);
          res.end();
          return;
        }
        const href =
          p === "/"
            ? "/"
            : p
                .split("/")
                .map((s) => encodeURIComponent(s))
                .join("/") + (item.isDir ? "/" : "");
        res.writeHead(207, {
          "Content-Type": "application/xml; charset=utf-8",
        });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getlastmodified>${new Date(
            item.mtimeMs
          ).toUTCString()}</d:getlastmodified>${
            item.isDir
              ? "<d:resourcetype><d:collection/></d:resourcetype>"
              : `<d:resourcetype/><d:getcontentlength>${item.content.byteLength}</d:getcontentlength>`
          }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`
        );
        return;
      }
      if (req.method === "MKCOL") {
        davStore.set(p, {
          isDir: true,
          content: Buffer.alloc(0),
          mtimeMs: now,
        });
        res.writeHead(201);
        res.end();
        return;
      }
      if (req.method === "PUT") {
        davStore.set(p, { isDir: false, content: body, mtimeMs: now });
        res.writeHead(201);
        res.end();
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
        username: expectedUser,
        password: expectedPass,
        authType: "digest",
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "DigestVault",
      };
      const fsDav = new FakeFsWebdav(cfg, "DigestVault", async () => {});
      assert.equal(await fsDav.checkConnect(), true);

      const content = Buffer.from("Digest UTF-8 payload", "utf8");
      await fsDav.writeFile(
        "digest-note.md",
        content.buffer.slice(
          content.byteOffset,
          content.byteOffset + content.byteLength
        ),
        now,
        now
      );
      const downloaded = Buffer.from(await fsDav.readFile("digest-note.md"));
      assert.deepEqual(downloaded, content);

      // Negative counterfactual: mismatched Digest password fails with 401
      const badDigestDav = new FakeFsWebdav(
        {
          ...cfg,
          password: "wrong-password",
        },
        "DigestVault",
        async () => {}
      );
      assert.equal(await badDigestDav.checkConnect(), false);
    } finally {
      await srv.close();
    }
  });
});

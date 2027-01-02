import "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import http from "http";
import type { WebdavConfig } from "../src/baseTypes";
import { FakeFsEncrypt } from "../src/fsEncrypt";
import {
  DEFAULT_WEBDAV_CONFIG,
  FakeFsWebdav,
  WEBDAV_RETRYABLE_STATUS_CODES,
  safeGetReasonPhrase,
} from "../src/fsWebdav";

interface StoredResource {
  isDir: boolean;
  content: Buffer;
  lastmod: string;
  remainingPropfind425: number;
  remainingGet425: number;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function encodeHrefPath(posixPath: string): string {
  return posixPath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

async function startMockOcisWebdavServer(opts?: {
  propfind425AfterPut?: number;
  put425BeforeAccept?: number;
}) {
  const propfind425AfterPut = opts?.propfind425AfterPut ?? 0;
  let remainingPut425 = opts?.put425BeforeAccept ?? 0;
  const basePrefix = "/remote.php/webdav";
  const resources = new Map<string, StoredResource>();

  const ensureDir = (dirPath: string) => {
    const norm = dirPath.endsWith("/") ? dirPath : `${dirPath}/`;
    if (!resources.has(norm)) {
      resources.set(norm, {
        isDir: true,
        content: Buffer.alloc(0),
        lastmod: new Date("2026-04-26T05:20:00Z").toUTCString(),
        remainingPropfind425: 0,
        remainingGet425: 0,
      });
    }
  };

  ensureDir("/");
  ensureDir("/OcisVault/");

  const requestCounts = {
    propfind: 0,
    put: 0,
    get: 0,
  };

  const buildResponseXml = (relPath: string, item: StoredResource): string => {
    const href = `${basePrefix}${encodeHrefPath(relPath)}`;
    let statusLine = "HTTP/1.1 200 OK";
    if (!item.isDir && item.remainingPropfind425 > 0) {
      item.remainingPropfind425 -= 1;
      statusLine = "HTTP/1.1 425 TOO EARLY";
    }
    const resourceTypeXml = item.isDir
      ? "<d:resourcetype><d:collection/></d:resourcetype>"
      : "<d:resourcetype/>";
    const lengthXml = item.isDir
      ? ""
      : `<d:getcontentlength>${item.content.byteLength}</d:getcontentlength>`;
    return `<d:response>
      <d:href>${escapeXml(href)}</d:href>
      <d:propstat>
        <d:prop>
          <d:getlastmodified>${escapeXml(item.lastmod)}</d:getlastmodified>
          ${lengthXml}
          ${resourceTypeXml}
          <d:getetag>&quot;ocis-etag-1&quot;</d:getetag>
        </d:prop>
        <d:status>${statusLine}</d:status>
      </d:propstat>
    </d:response>`;
  };

  const server = http.createServer((req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const urlObj = new URL(req.url || "/", "http://127.0.0.1");
    const decodedPathname = decodeURIComponent(urlObj.pathname);
    if (!decodedPathname.startsWith(basePrefix)) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    let relPath = decodedPathname.slice(basePrefix.length) || "/";
    if (!relPath.startsWith("/")) {
      relPath = `/${relPath}`;
    }

    const bodyChunks: Buffer[] = [];
    req.on("data", (c: Buffer) => bodyChunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(bodyChunks);

      if (method === "OPTIONS") {
        res.writeHead(200, {
          DAV: "1, 2",
          Server: "oCIS/8.0.1",
          Allow: "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, MOVE, PROPFIND",
        });
        res.end();
        return;
      }

      if (method === "MKCOL") {
        const dirKey = relPath.endsWith("/") ? relPath : `${relPath}/`;
        ensureDir(dirKey);
        res.writeHead(201);
        res.end();
        return;
      }

      if (method === "PUT") {
        requestCounts.put += 1;
        if (remainingPut425 > 0) {
          remainingPut425 -= 1;
          res.writeHead(425, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              code: 425,
              detail: "File Processing",
              status: "Too Early",
            })
          );
          return;
        }
        const fileKey = relPath.replace(/\/+$/, "");
        resources.set(fileKey, {
          isDir: false,
          content: body,
          lastmod: new Date("2026-04-26T05:21:00Z").toUTCString(),
          remainingPropfind425: propfind425AfterPut,
          remainingGet425: 0,
        });
        res.writeHead(201);
        res.end();
        return;
      }

      if (method === "PROPFIND") {
        requestCounts.propfind += 1;
        const depth = String(req.headers["depth"] ?? "0");
        const asDirKey = relPath.endsWith("/") ? relPath : `${relPath}/`;
        const asFileKey = relPath.replace(/\/+$/, "");

        if (resources.has(asDirKey)) {
          const entriesXml: string[] = [
            buildResponseXml(asDirKey, resources.get(asDirKey)!),
          ];
          if (depth !== "0") {
            for (const [k, v] of resources.entries()) {
              if (k === asDirKey) {
                continue;
              }
              if (!k.startsWith(asDirKey)) {
                continue;
              }
              const rest = k.slice(asDirKey.length).replace(/\/$/, "");
              if (depth === "1" && rest.includes("/")) {
                continue;
              }
              entriesXml.push(buildResponseXml(k, v));
            }
          }
          const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns">
${entriesXml.join("\n")}
</d:multistatus>`;
          res.writeHead(207, {
            "Content-Type": "application/xml; charset=utf-8",
          });
          res.end(xml);
          return;
        }

        if (resources.has(asFileKey)) {
          const xml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:" xmlns:s="http://sabredav.org/ns" xmlns:oc="http://owncloud.org/ns">
${buildResponseXml(asFileKey, resources.get(asFileKey)!)}
</d:multistatus>`;
          res.writeHead(207, {
            "Content-Type": "application/xml; charset=utf-8",
          });
          res.end(xml);
          return;
        }

        res.writeHead(404);
        res.end("Not Found");
        return;
      }

      if (method === "GET") {
        requestCounts.get += 1;
        const asFileKey = relPath.replace(/\/+$/, "");
        const item = resources.get(asFileKey);
        if (!item || item.isDir) {
          res.writeHead(404);
          res.end("Not Found");
          return;
        }
        if (item.remainingGet425 > 0) {
          item.remainingGet425 -= 1;
          res.writeHead(425, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              code: 425,
              detail: "File Processing",
              status: "Too Early",
            })
          );
          return;
        }

        const rangeHeader = req.headers["range"];
        if (typeof rangeHeader === "string") {
          const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
          if (m) {
            const start = Number.parseInt(m[1], 10);
            const end = Math.min(
              Number.parseInt(m[2], 10),
              item.content.byteLength - 1
            );
            const slice = item.content.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Length": String(slice.byteLength),
              "Content-Range": `bytes ${start}-${end}/${item.content.byteLength}`,
            });
            res.end(slice);
            return;
          }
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
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Unexpected server address");
  }

  return {
    webdavAddress: `http://127.0.0.1:${addr.port}${basePrefix}`,
    resources,
    requestCounts,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function makeWebdavFs(address: string, delays: number[]): FakeFsWebdav {
  const cfg: WebdavConfig = {
    ...DEFAULT_WEBDAV_CONFIG,
    address,
    username: "ocis-user",
    password: "ocis-password",
    authType: "basic",
    depth: "manual_1",
    manualRecursive: true,
    remoteBaseDir: "OcisVault",
  };
  const fsDav = new FakeFsWebdav(cfg, "OcisVault", async () => {});
  fsDav.retrySleep = async (ms: number) => {
    delays.push(ms);
  };
  return fsDav;
}

describe("WebDAV HTTP 425 Too Early handling for oCIS / OpenCloud (#1164)", () => {
  let prevWindow: Window & typeof globalThis;

  beforeEach(() => {
    prevWindow = globalThis.window;
    globalThis.window = {
      crypto: crypto.webcrypto as unknown as Crypto,
      moment: prevWindow?.moment,
    } as unknown as Window & typeof globalThis;
  });

  afterEach(() => {
    globalThis.window = prevWindow;
  });

  it("resolves RFC 8470 425 Too Early and unlisted status codes without throwing", () => {
    assert.deepEqual([...WEBDAV_RETRYABLE_STATUS_CODES], [425, 429]);
    assert.equal(safeGetReasonPhrase(425), "Too Early");
    assert.equal(safeGetReasonPhrase(208), "Already Reported");
    assert.equal(safeGetReasonPhrase(508), "Loop Detected");
    assert.equal(safeGetReasonPhrase(207), "Multi-Status");
    assert.equal(safeGetReasonPhrase(429), "Too Many Requests");
    for (const unknownProxyCode of [499, 520, 522, 524, 599]) {
      assert.equal(safeGetReasonPhrase(unknownProxyCode), "");
    }
  });

  it("retries post-PUT PROPFIND 207 propstat '425 TOO EARLY' with E2EE enabled until post-processing finishes", async () => {
    const srv = await startMockOcisWebdavServer({
      propfind425AfterPut: 2,
      put425BeforeAccept: 1,
    });
    try {
      const delays: number[] = [];
      const fsDav = makeWebdavFs(srv.webdavAddress, delays);
      const fsEnc = new FakeFsEncrypt(
        fsDav,
        "issue-1164-secret",
        "openssl-base64"
      );

      await fsEnc.walk();

      const targetKey =
        "Conflicts (attachments)/Attachment conflict__b2c553d0701a32903fc981df3ffc.md";
      const plainBytes = Buffer.from(
        "# Office Lens Conflict Note\nSynced to oCIS 8.0.1",
        "utf8"
      );
      const plainAb = plainBytes.buffer.slice(
        plainBytes.byteOffset,
        plainBytes.byteOffset + plainBytes.byteLength
      );

      const entity = await fsEnc.writeFile(
        targetKey,
        plainAb,
        1777180800000,
        1777180800000
      );
      assert.equal(entity.key, targetKey);
      // 1 retry on PUT (1000ms) + 2 retries on post-PUT stat PROPFIND (1000ms, 2000ms)
      assert.deepEqual(delays, [1000, 1000, 2000]);
      assert.equal(srv.requestCounts.put, 2);

      const roundTrip = Buffer.from(await fsEnc.readFile(targetKey));
      assert.deepEqual(roundTrip, plainBytes);
    } finally {
      await srv.close();
    }
  });

  it("retries top-level HTTP 425 responses on whole-file GET and chunked Range GET without crashing requestUrl adapter", async () => {
    const srv = await startMockOcisWebdavServer();
    try {
      const payload = Buffer.from("0123456789abcdef".repeat(128), "utf8");
      srv.resources.set("/OcisVault/notes.bin", {
        isDir: false,
        content: payload,
        lastmod: new Date("2026-04-26T05:25:00Z").toUTCString(),
        remainingPropfind425: 0,
        remainingGet425: 2,
      });

      const delays: number[] = [];
      const fsDav = makeWebdavFs(srv.webdavAddress, delays);

      const whole = Buffer.from(await fsDav.readFile("notes.bin"));
      assert.deepEqual(whole, payload);
      assert.deepEqual(delays, [1000, 2000]);

      // Reset transient 425 counter and verify Range streaming readFileChunks
      srv.resources.get("/OcisVault/notes.bin")!.remainingGet425 = 2;
      delays.length = 0;

      const chunks: Uint8Array[] = [];
      for await (const chunk of fsDav.readFileChunks(
        "notes.bin",
        payload.byteLength,
        512
      )) {
        chunks.push(chunk);
      }
      assert.deepEqual(Buffer.concat(chunks), payload);
      assert.deepEqual(delays, [1000, 2000]);
    } finally {
      await srv.close();
    }
  });

  it("exhausts retries and surfaces full 425 error message when oCIS post-processing is permanently stuck", async () => {
    const srv = await startMockOcisWebdavServer();
    try {
      srv.resources.set("/OcisVault/stuck.md", {
        isDir: false,
        content: Buffer.from("stuck", "utf8"),
        lastmod: new Date("2026-04-26T05:30:00Z").toUTCString(),
        remainingPropfind425: 99,
        remainingGet425: 99,
      });

      // 1. Stuck PROPFIND (207 Multi-Status + propstat 425 TOO EARLY)
      const statDelays: number[] = [];
      const fsDavStat = makeWebdavFs(srv.webdavAddress, statDelays);
      await assert.rejects(fsDavStat.stat("stuck.md"), (err: unknown) => {
        const e = err as { status?: number; message?: string };
        return (
          e.status === 425 && e.message === "Invalid response: 425 TOO EARLY"
        );
      });
      assert.deepEqual(statDelays, [1000, 2000, 4000, 8000, 16000]);

      // 2. Stuck GET (top-level HTTP 425 Too Early)
      const getDelays: number[] = [];
      const fsDavGet = makeWebdavFs(srv.webdavAddress, getDelays);
      await assert.rejects(fsDavGet.readFile("stuck.md"), (err: unknown) => {
        const e = err as { status?: number; message?: string };
        return (
          e.status === 425 && e.message === "Invalid response: 425 Too Early"
        );
      });
      assert.deepEqual(getDelays, [1000, 2000, 4000, 8000, 16000]);
    } finally {
      await srv.close();
    }
  });
});

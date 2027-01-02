import "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import http from "http";
import { DEFAULT_WEBDAV_CONFIG, FakeFsWebdav } from "../src/fsWebdav";

describe("WebDAV: nested remoteBaseDir initialization and Dufs PATCH partial upload detection", () => {
  it("creates nested WebDAV remoteBaseDir level-by-level and detects Dufs PATCH partial upload support", async () => {
    const existingDirs = new Set<string>(["/"]);
    const mkcolCalls: string[] = [];

    const server = http.createServer((req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const p = decodeURIComponent(u.pathname).replace(/\/+$/, "") || "/";

      if (req.method === "OPTIONS") {
        // Modern Dufs v0.49+ OPTIONS response: DAV: 1, 2, 3 + Allow with PATCH & CHECKAUTH
        res.writeHead(200, {
          DAV: "1, 2, 3",
          Allow:
            "GET,HEAD,PUT,OPTIONS,DELETE,PATCH,PROPFIND,COPY,MOVE,CHECKAUTH,LOGOUT",
        });
        res.end();
        return;
      }
      if (req.method === "PROPFIND") {
        if (!existingDirs.has(p)) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${encodeURI(
            p === "/" ? "/" : `${p}/`
          )}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype><D:getlastmodified>Sat, 02 Jan 2027 00:00:00 GMT</D:getlastmodified></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`
        );
        return;
      }
      if (req.method === "MKCOL") {
        const parent = p.slice(0, p.lastIndexOf("/")) || "/";
        if (!existingDirs.has(parent)) {
          res.writeHead(409);
          res.end("Conflict: parent does not exist");
          return;
        }
        mkcolCalls.push(p);
        existingDirs.add(p);
        res.writeHead(201);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const addr = server.address() as { port: number };
    try {
      const fsDav = new FakeFsWebdav(
        {
          ...DEFAULT_WEBDAV_CONFIG,
          address: `http://127.0.0.1:${addr.port}`,
          remoteBaseDir: "/org-space/team-a/vault/",
        },
        "Vault",
        async () => {}
      );
      const canChunk = await fsDav.supportsChunkedWrite();
      assert.equal(canChunk, true);
      assert.deepEqual(mkcolCalls, [
        "/org-space",
        "/org-space/team-a",
        "/org-space/team-a/vault",
      ]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

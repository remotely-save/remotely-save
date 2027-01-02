import { obsidianMockModule } from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import http from "http";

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

describe("Koofr: OpenAPI v2.1 vault-relative Entity keys and multi-segment remoteBaseDir", function () {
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

  it("returns vault-relative Entity keys on stat()/writeFile() (never prepending remoteBaseDir) and initializes multi-segment remoteBaseDir", async () => {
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
          if (
            f !== dir &&
            f.startsWith(pfx) &&
            !f.slice(pfx.length).includes("/")
          ) {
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
});

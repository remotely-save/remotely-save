import { obsidianMockModule } from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import http from "http";

import {
  DEFAULT_AZUREBLOBSTORAGE_CONFIG,
  FakeFsAzureBlobStorage,
} from "../src/fsAzureBlobStorage";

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

describe("Azure Blob Storage: inline listBlobsFlat metadata, sub-second mtimeSvr, and synthesized folders", function () {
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

  it("lists Azure blobs using inline listBlobsFlat properties without N getProperties() calls", async () => {
    const fsAzure = new FakeFsAzureBlobStorage(
      {
        containerSasUrl:
          "https://example.blob.core.windows.net/container?sv=2022-11-02",
        containerName: "container",
        remotePrefix: "vault",
        generateFolderObject: false,
        partsConcurrency: 5,
        kind: "azureblobstorage",
      },
      "vault"
    );

    let getPropertiesCalls = 0;
    fsAzure.containerClient = {
      listBlobsFlat: () =>
        (async function* () {
          yield {
            name: "vault/folder/a.md",
            properties: {
              lastModified: new Date("2026-01-01T00:00:00.000Z"),
              contentLength: 123,
              contentMD5: undefined,
            },
            metadata: {
              mtime: "2026-01-01T00:00:00.000Z",
            },
          };
        })(),
      getBlockBlobClient: () => ({
        getProperties: async () => {
          getPropertiesCalls += 1;
          throw new Error("getProperties should not be called during walk()");
        },
      }),
    } as unknown as FakeFsAzureBlobStorage["containerClient"];

    const entities = await fsAzure.walk();
    assert.equal(getPropertiesCalls, 0);
    assert.equal(
      entities.some((e) => e.key === "folder/a.md" && e.size === 123),
      true
    );
  });

  it("preserves millisecond metadata.mtime in mtimeSvr (preventing 1s Last-Modified same-size overwrite loss) and stats synthesized folders without 404", async () => {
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
});

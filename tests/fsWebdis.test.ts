import "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import http from "http";
import { FakeFsWebdis, getOrigPath } from "../src/fsWebdis";

describe("Webdis: key encoding, 0-byte writes, and APPEND/GETRANGE streaming", () => {
  it("extracts Webdis original paths safely for raw Redis keys with % and encoded URL keys", () => {
    assert.equal(
      getOrigPath("rs:fs:v1:库名字/something dev.md:meta", "库名字"),
      "something dev.md"
    );
    // Raw Redis key returned by SCAN containing unencoded '%' must not throw URIError
    assert.equal(
      getOrigPath("rs:fs:v1:库名字/100% 计划 🚀.md:meta", "库名字"),
      "100% 计划 🚀.md"
    );
    // Raw Redis key literally containing '%20' in filename must not double-decode
    assert.equal(
      getOrigPath("rs:fs:v1:MyVault/literal%20name.md:meta", "MyVault"),
      "literal%20name.md"
    );
    // URL-encoded key from getWebdisPath must decode once cleanly
    const encoded = `rs:fs:v1:${encodeURIComponent("team/sub/100% note.md")}:meta`;
    assert.equal(getOrigPath(encoded, "/team/sub/"), "100% note.md");
  });

  it("handles Webdis 0-byte writes and >=5 MiB chunked APPEND/GETRANGE streaming", async () => {
    const kv = new Map<string, Buffer>();
    const hashes = new Map<string, Record<string, string>>();
    let appendCalls = 0;
    let getRangeCalls = 0;
    let emptySetCalls = 0;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) =>
        chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
      );
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const u = new URL(req.url || "/", "http://127.0.0.1");
        const segs = u.pathname.slice(1).split("/").map(decodeURIComponent);
        const cmd = segs[0];

        res.setHeader("Content-Type", "application/json");
        if (cmd === "HSET") {
          const hKey = segs[1];
          const map = hashes.get(hKey) ?? {};
          for (let i = 2; i + 1 < segs.length; i += 2) {
            map[segs[i]] = segs[i + 1];
          }
          hashes.set(hKey, map);
          res.end(JSON.stringify({ HSET: 1 }));
          return;
        }
        if (cmd === "HGETALL") {
          res.end(JSON.stringify({ HGETALL: hashes.get(segs[1]) ?? {} }));
          return;
        }
        if (cmd === "SET") {
          if (req.method === "PUT" && body.byteLength === 0) {
            // Real Webdis behavior: 0-byte PUT /SET/key fails with wrong number of arguments
            res.end(
              JSON.stringify({
                SET: [false, "ERR wrong number of arguments for 'set' command"],
              })
            );
            return;
          }
          if (req.method === "GET") {
            emptySetCalls += 1;
            kv.set(segs[1], Buffer.from(segs[2] ?? "", "utf8"));
          } else {
            kv.set(segs[1], body);
          }
          res.end(JSON.stringify({ SET: [true, "OK"] }));
          return;
        }
        if (cmd === "APPEND") {
          appendCalls += 1;
          const prev = kv.get(segs[1]) ?? Buffer.alloc(0);
          const next = Buffer.concat([prev, body]);
          kv.set(segs[1], next);
          res.end(JSON.stringify({ APPEND: next.byteLength }));
          return;
        }
        if (cmd === "RENAME") {
          const val = kv.get(segs[1]);
          if (!val) {
            res.end(JSON.stringify({ RENAME: [false, "ERR no such key"] }));
            return;
          }
          kv.set(segs[2], val);
          kv.delete(segs[1]);
          res.end(JSON.stringify({ RENAME: [true, "OK"] }));
          return;
        }
        if (cmd === "GET") {
          const val = kv.get(segs[1]);
          if (!val) {
            res.statusCode = 404;
            res.end();
            return;
          }
          res.setHeader("Content-Type", "application/octet-stream");
          res.end(val);
          return;
        }
        if (cmd === "GETRANGE") {
          getRangeCalls += 1;
          const val = kv.get(segs[1]) ?? Buffer.alloc(0);
          const start = Number.parseInt(segs[2], 10);
          const end = Number.parseInt(segs[3], 10);
          res.setHeader("Content-Type", "application/octet-stream");
          res.end(val.subarray(start, end + 1));
          return;
        }
        res.statusCode = 400;
        res.end();
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve())
    );
    const addr = server.address() as { port: number };
    try {
      const fsWebdis = new FakeFsWebdis(
        {
          address: `http://127.0.0.1:${addr.port}`,
          username: "u",
          password: "p€",
          remoteBaseDir: "/nested/base/",
        },
        "Vault",
        async () => {}
      );

      // Overwrite non-empty file with 0-byte empty content
      await fsWebdis.writeFile(
        "100% empty.md",
        new TextEncoder().encode("old").buffer,
        1700000000000,
        1700000000000
      );
      await fsWebdis.writeFile(
        "100% empty.md",
        new ArrayBuffer(0),
        1700000002000,
        1700000002000
      );
      assert.equal(emptySetCalls, 1);
      const emptyRead = await fsWebdis.readFile("100% empty.md");
      assert.equal(emptyRead.byteLength, 0);

      // Stream write & stream read
      const payload = Buffer.alloc(6 * 1024 * 1024 + 123, 0x5a);
      async function* gen() {
        yield new Uint8Array(payload.subarray(0, 3 * 1024 * 1024));
        yield new Uint8Array(payload.subarray(3 * 1024 * 1024));
      }
      await fsWebdis.writeFileStream(
        "large.bin",
        gen(),
        payload.byteLength,
        1700000005000,
        1700000005000
      );
      assert.equal(appendCalls, 2);

      const outChunks: Buffer[] = [];
      for await (const c of fsWebdis.readFileChunks(
        "large.bin",
        payload.byteLength,
        5 * 1024 * 1024
      )) {
        outChunks.push(Buffer.from(c));
      }
      assert.equal(getRangeCalls, 2);
      assert.equal(Buffer.concat(outChunks).equals(payload), true);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

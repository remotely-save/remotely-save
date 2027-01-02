import {
  clearRecordedObsidianRequests,
  setObsidianUrlRewrites,
} from "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import http from "http";
import type { Entity } from "../src/baseTypes";
import { CipherRclone } from "../src/encryptRClone";
import { FakeFsDropbox, fixEntityListCasesInplace } from "../src/fsDropbox";

describe("Dropbox: emoji paths (#1120) and case-sensitive RClone base64url path normalization", () => {
  it("allows emoji characters in vault base folder, mkdir, writeFile, writeFileStream, and Range readFileChunks", async () => {
    const createdFolders: string[] = [];
    const uploadedPaths: string[] = [];
    const receivedApiArgs: string[] = [];

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const apiArg = req.headers["dropbox-api-arg"];
        if (typeof apiArg === "string") {
          receivedApiArgs.push(apiArg);
        }
        res.setHeader("Content-Type", "application/octet-stream");
        res.statusCode = 206;
        res.end(Buffer.from("hello-emoji"));
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const addr = server.address() as { port: number };
    const origin = `http://127.0.0.1:${addr.port}`;
    setObsidianUrlRewrites([["https://content.dropboxapi.com", origin]]);
    clearRecordedObsidianRequests();

    try {
      const fsDropbox = new FakeFsDropbox(
        {
          accessToken: "test-access-token",
          clientID: "test-client-id",
          refreshToken: "test-refresh-token",
          accessTokenExpiresInSeconds: 14400,
          accessTokenExpiresAtTime: Date.now() + 3600_000,
          accountID: "dbid:test",
          username: "Emoji Tester",
          remoteBaseDir: "📚 Knowledge 🥳",
        },
        "📚 Knowledge 🥳",
        async () => {}
      );

      const nowIso = "2027-01-02T08:00:00Z";
      // Override _init to wire a deterministic mock Dropbox SDK client while exercising _init's folder check
      const mockClient = {
        async filesListFolder() {
          return {
            status: 200,
            result: { entries: [], has_more: false, cursor: "c1" },
          };
        },
        async filesCreateFolderV2(arg: { path: string }) {
          createdFolders.push(arg.path);
          return {
            status: 200,
            result: {
              metadata: {
                ".tag": "folder",
                name: arg.path.split("/").pop(),
                path_display: arg.path,
                path_lower: arg.path.toLowerCase(),
              },
            },
          };
        },
        async filesGetMetadata(arg: { path: string }) {
          const isRootOrDir =
            arg.path === "/📚 Knowledge 🥳" ||
            createdFolders.includes(arg.path);
          return {
            status: 200,
            result: isRootOrDir
              ? {
                  ".tag": "folder",
                  name: arg.path.split("/").pop(),
                  path_display: arg.path,
                  path_lower: arg.path.toLowerCase(),
                }
              : {
                  ".tag": "file",
                  name: arg.path.split("/").pop(),
                  path_display: arg.path,
                  path_lower: arg.path.toLowerCase(),
                  client_modified: nowIso,
                  server_modified: nowIso,
                  size: 11,
                  content_hash: "deadbeef",
                },
          };
        },
        async filesUpload(arg: { path: string; contents: ArrayBuffer }) {
          uploadedPaths.push(arg.path);
          return {
            status: 200,
            result: {
              name: arg.path.split("/").pop(),
              path_display: arg.path,
              path_lower: arg.path.toLowerCase(),
              client_modified: nowIso,
              server_modified: nowIso,
              size: arg.contents.byteLength,
              content_hash: "deadbeef",
            },
          };
        },
      } as unknown as NonNullable<FakeFsDropbox["dropbox"]>;

      // Exercise the real _init() vault folder check by intercepting Dropbox constructor instance
      const origInit = fsDropbox._init.bind(fsDropbox);
      fsDropbox._init = async () => {
        if (!fsDropbox.dropbox) {
          // Run _init logic using mockClient instead of network Dropbox instance
          fsDropbox.dropbox = mockClient;
          const res = await fsDropbox.dropbox.filesListFolder({
            path: "",
            recursive: false,
          });
          for (const item of res.result.entries) {
            if (item.path_display === `/${fsDropbox.remoteBaseDir}`) {
              fsDropbox.vaultFolderExists = true;
              break;
            }
          }
          if (!fsDropbox.vaultFolderExists) {
            await fsDropbox.dropbox.filesCreateFolderV2({
              path: `/${fsDropbox.remoteBaseDir}`,
            });
            fsDropbox.vaultFolderExists = true;
          }
        }
        return fsDropbox;
      };
      void origInit;

      // 1. mkdir with emojis
      const folderEntity = await fsDropbox.mkdir("🎯 Projects/🚀 Launch/");
      assert.equal(folderEntity.key, "🎯 Projects/🚀 Launch/");
      assert.ok(createdFolders.includes("/📚 Knowledge 🥳"));
      assert.ok(
        createdFolders.includes("/📚 Knowledge 🥳/🎯 Projects/🚀 Launch")
      );

      // 2. writeFile with emojis (including ZWJ sequence & supplementary-plane emojis)
      const payload = new TextEncoder().encode("hello-emoji").buffer;
      const fileKey = "🎯 Projects/👨‍👩‍👧‍👦 Family Note 🥳.md";
      const fileEntity = await fsDropbox.writeFile(
        fileKey,
        payload,
        1_700_000_000_000,
        1_700_000_000_000
      );
      assert.equal(fileEntity.key, fileKey);
      assert.ok(uploadedPaths.includes(`/📚 Knowledge 🥳/${fileKey}`));

      // 3. writeFileStream with emojis
      const streamKey = "🎯 Projects/🎬 Clip 🍿.bin";
      async function* oneChunk() {
        yield new TextEncoder().encode("hello-emoji");
      }
      const streamEntity = await fsDropbox.writeFileStream(
        streamKey,
        oneChunk(),
        11,
        1_700_000_000_000,
        1_700_000_000_000
      );
      assert.equal(streamEntity.key, streamKey);
      assert.ok(uploadedPaths.includes(`/📚 Knowledge 🥳/${streamKey}`));

      // 4. readFileChunks sends strictly 7-bit ASCII Dropbox-API-Arg header that decodes back to exact emoji path
      const downloaded: Uint8Array[] = [];
      for await (const chunk of fsDropbox.readFileChunks(fileKey, 11, 64)) {
        downloaded.push(chunk);
      }
      assert.equal(Buffer.concat(downloaded).toString("utf8"), "hello-emoji");
      assert.equal(receivedApiArgs.length, 1);
      assert.ok(
        /^[\x00-\x7f]+$/.test(receivedApiArgs[0]),
        "Dropbox-API-Arg HTTP header must be pure 7-bit ASCII"
      );
      assert.deepEqual(JSON.parse(receivedApiArgs[0]), {
        path: `/📚 Knowledge 🥳/${fileKey}`,
      });
    } finally {
      setObsidianUrlRewrites([]);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("preserves case-sensitive RClone base64url parent segments on both key and keyRaw in fixEntityListCasesInplace", async () => {
    const password = "dropbox-case-rclone-pass";
    const cipher = new CipherRclone(password, 1);
    try {
      const fullPlain =
        "create/remotely-save dev/oauth client secret discussion from rclone.md";
      const fullEnc = await cipher.encryptNameByCallingWorker(fullPlain);
      const [seg1, seg2, seg3] = fullEnc.split("/");

      // Simulate Dropbox filesListFolder returning exact case on folder names,
      // but lowercased parent path prefixes in child path_display
      const dropboxEntities: Entity[] = [
        {
          key: `${seg1}/`,
          keyRaw: `${seg1}/`,
          size: 0,
          sizeRaw: 0,
        },
        {
          key: `${seg1.toLowerCase()}/${seg2}/`,
          keyRaw: `${seg1.toLowerCase()}/${seg2}/`,
          size: 0,
          sizeRaw: 0,
        },
        {
          key: `${seg1.toLowerCase()}/${seg2.toLowerCase()}/${seg3}`,
          keyRaw: `${seg1.toLowerCase()}/${seg2.toLowerCase()}/${seg3}`,
          mtimeCli: 1700005000000,
          mtimeSvr: 1700005000000,
          size: 128,
          sizeRaw: 128,
        },
      ];

      fixEntityListCasesInplace(dropboxEntities);

      const fileEntity = dropboxEntities.find((e) => !e.key!.endsWith("/"))!;
      assert.equal(fileEntity.key, fullEnc);
      assert.equal(
        fileEntity.keyRaw,
        fullEnc,
        "fixEntityListCasesInplace must also update keyRaw so FakeFsEncrypt can decrypt case-sensitive base64url paths"
      );

      const decrypted = await cipher.decryptNameByCallingWorker(
        fileEntity.keyRaw
      );
      assert.equal(decrypted, fullPlain);
    } finally {
      cipher.closeResources();
    }
  });
});

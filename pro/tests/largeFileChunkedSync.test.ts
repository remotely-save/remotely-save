import {
  Platform,
  clearRecordedObsidianRequests,
  createDiskBackedObsidianVault,
  createInMemoryInternalDBs,
  obsidianMockModule,
  setObsidianUrlRewrites,
} from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import { Cipher as RawRCloneCipher } from "@fyears/rclone-crypt";

import type {
  DropboxConfig,
  OnedriveConfig,
  RemotelySavePluginSettings,
  S3Config,
  WebdavConfig,
} from "../../src/baseTypes";
import { CipherRclone } from "../../src/encryptRClone";
import { DEFAULT_STREAM_CHUNK_SIZE } from "../../src/fsAll";
import { DEFAULT_DROPBOX_CONFIG, FakeFsDropbox } from "../../src/fsDropbox";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
import { DEFAULT_ONEDRIVE_CONFIG, FakeFsOnedrive } from "../../src/fsOnedrive";
import { DEFAULT_S3_CONFIG, FakeFsS3 } from "../../src/fsS3";
import { DEFAULT_WEBDAV_CONFIG, FakeFsWebdav } from "../../src/fsWebdav";
import { DEFAULT_SETTINGS } from "../../src/main";
import { syncer } from "../src/sync";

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

function xmlEscape(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sha256Hex(buf: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Generates deterministic non-repeating bytes quickly without slow CSPRNG overhead.
 */
function makeDeterministicLargeBuffer(byteLength: number): Buffer {
  const buf = Buffer.allocUnsafe(byteLength);
  let state = 0x9e3779b9;
  const view = new Uint32Array(
    buf.buffer,
    buf.byteOffset,
    Math.floor(byteLength / 4)
  );
  for (let i = 0; i < view.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    view[i] = state >>> 0;
  }
  for (let i = view.length * 4; i < byteLength; i++) {
    buf[i] = (i * 31 + 17) & 0xff;
  }
  return buf;
}

function makeBaseSettings(
  overrides: Partial<RemotelySavePluginSettings>
): RemotelySavePluginSettings {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    enableStatusBarInfo: false,
    syncConfigDir: false,
    syncBookmarks: false,
    protectModifyPercentage: 100,
    concurrency: 2,
    ...overrides,
  };
}

describe("Large File (>=15 MiB) Chunked Streaming Upload & Range Download (Plaintext + RClone Crypt)", function () {
  this.timeout(60000);

  // 16 MiB + 12,345 bytes = 16,789,561 bytes (> 15 MiB default threshold, spans 4 chunks + non-aligned tail)
  const LARGE_SIZE = 16 * 1024 * 1024 + 12345;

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

  afterEach(() => {
    setObsidianUrlRewrites([]);
    clearRecordedObsidianRequests();
    Platform.isMobile = false;
    Platform.isDesktop = true;
  });

  it("maintains 100% bit-for-bit RClone Crypt compatibility & Poly1305 block authentication across streamed chunks", async () => {
    const password = "rclone-stream-compat-pass";
    const plain = makeDeterministicLargeBuffer(LARGE_SIZE);
    const plainHash = sha256Hex(plain);

    const streamCipher = new CipherRclone(password, 2);
    const rawCipher = new RawRCloneCipher("base64");
    await rawCipher.key(password, "");

    try {
      // 1. Stream-encrypt with odd input slice sizes -> verify single-shot @fyears/rclone-crypt decrypts identically
      const oddSlices = async function* (): AsyncGenerator<Uint8Array> {
        let pos = 0;
        const step = 131_001; // deliberately unaligned with 64 KiB
        while (pos < plain.byteLength) {
          const end = Math.min(pos + step, plain.byteLength);
          yield new Uint8Array(plain.buffer, plain.byteOffset + pos, end - pos);
          pos = end;
        }
      };

      const encParts: Buffer[] = [];
      for await (const part of streamCipher.encryptStream(oddSlices())) {
        encParts.push(Buffer.from(part));
      }
      const streamedCiphertext = Buffer.concat(encParts);
      assert.equal(
        streamedCiphertext.subarray(0, 8).toString("latin1"),
        "RCLONE\x00\x00",
        "Streamed ciphertext must start with RCLONE\\0\\0 magic header"
      );

      const singleShotDecrypted = await rawCipher.decryptData(
        new Uint8Array(streamedCiphertext)
      );
      assert.equal(singleShotDecrypted.byteLength, LARGE_SIZE);
      assert.equal(sha256Hex(singleShotDecrypted), plainHash);

      // 2. Single-shot @fyears/rclone-crypt encrypt -> verify stream-decrypt with odd Range slices matches 100%
      const singleShotEncrypted = await rawCipher.encryptData(
        new Uint8Array(plain),
        undefined
      );
      const oddEncSlices = async function* (): AsyncGenerator<Uint8Array> {
        let pos = 0;
        const step = 777_777; // deliberately cuts across 65,552-byte block boundaries and 32-byte header
        while (pos < singleShotEncrypted.byteLength) {
          const end = Math.min(pos + step, singleShotEncrypted.byteLength);
          yield singleShotEncrypted.subarray(pos, end);
          pos = end;
        }
      };
      const decParts: Buffer[] = [];
      for await (const decChunk of streamCipher.decryptStream(oddEncSlices())) {
        decParts.push(Buffer.from(decChunk));
      }
      const streamedDecrypted = Buffer.concat(decParts);
      assert.equal(streamedDecrypted.byteLength, LARGE_SIZE);
      assert.equal(sha256Hex(streamedDecrypted), plainHash);

      // 3. Flip 1 bit in block #150 -> verify Poly1305 authentication immediately rejects
      const tampered = Buffer.from(streamedCiphertext);
      tampered[32 + 150 * 65552 + 100] ^= 0x01;
      const tamperedGen = async function* (): AsyncGenerator<Uint8Array> {
        yield new Uint8Array(tampered);
      };
      await assert.rejects(
        async () => {
          for await (const _ of streamCipher.decryptStream(tamperedGen())) {
            // consume
          }
        },
        /authenticate|bad|error/i,
        "Tampered ciphertext block must fail Poly1305 authentication"
      );
    } finally {
      streamCipher.closeResources();
    }
  });

  it("streams >=15 MiB S3 Multipart Upload & 206 Range Download with 0 readBinary calls (unencrypted & rclone-base64, plus openssl-base64 fallback)", async () => {
    const plain = makeDeterministicLargeBuffer(LARGE_SIZE);
    const plainHash = sha256Hex(plain);

    for (const mode of [
      { label: "plaintext", password: "", method: "openssl-base64" as const },
      {
        label: "rclone-base64",
        password: "s3-rclone-password",
        method: "rclone-base64" as const,
      },
      {
        label: "openssl-base64-fallback",
        password: "s3-openssl-password",
        method: "openssl-base64" as const,
      },
    ]) {
      const s3Objects = new Map<
        string,
        { body: Buffer; mtimeSec: number; meta: Record<string, string> }
      >();
      const multipartSessions = new Map<
        string,
        {
          key: string;
          meta: Record<string, string>;
          parts: Map<number, Buffer>;
        }
      >();
      let multipartUploadCount = 0;
      let maxUploadBodyBytes = 0;
      let maxDownloadBodyBytes = 0;
      let rangeGetCount = 0;

      const srv = await listenRandomPort(async (req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        const pathname = decodeURIComponent(u.pathname);
        const bucketPrefix = "/test-bucket";
        const key = pathname.startsWith(`${bucketPrefix}/`)
          ? pathname.slice(bucketPrefix.length + 1)
          : "";

        // ListObjectsV2
        if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
          const prefix = u.searchParams.get("prefix") || "";
          const items: string[] = [];
          for (const [k, v] of s3Objects.entries()) {
            if (k.startsWith(prefix)) {
              items.push(
                `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${new Date(
                  v.mtimeSec * 1000
                ).toISOString()}</LastModified><ETag>"etag-${
                  v.body.byteLength
                }"</ETag><Size>${v.body.byteLength}</Size></Contents>`
              );
            }
          }
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>test-bucket</Name><IsTruncated>false</IsTruncated>${items.join(
              ""
            )}</ListBucketResult>`
          );
          return;
        }

        // CreateMultipartUpload (?uploads)
        if (req.method === "POST" && u.searchParams.has("uploads")) {
          const uploadId = `mp-${++multipartUploadCount}`;
          const meta: Record<string, string> = {};
          for (const [hk, hv] of Object.entries(req.headers)) {
            if (
              hk.toLowerCase().startsWith("x-amz-meta-") &&
              typeof hv === "string"
            ) {
              meta[hk.toLowerCase().slice("x-amz-meta-".length)] = hv;
            }
          }
          multipartSessions.set(uploadId, {
            key,
            meta,
            parts: new Map(),
          });
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>test-bucket</Bucket><Key>${xmlEscape(
              key
            )}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
          );
          return;
        }

        // UploadPart (?partNumber=...&uploadId=...)
        if (
          req.method === "PUT" &&
          u.searchParams.has("partNumber") &&
          u.searchParams.has("uploadId")
        ) {
          const uploadId = u.searchParams.get("uploadId")!;
          const partNum = Number.parseInt(
            u.searchParams.get("partNumber")!,
            10
          );
          const body = await readReqBody(req);
          maxUploadBodyBytes = Math.max(maxUploadBodyBytes, body.byteLength);
          const sess = multipartSessions.get(uploadId);
          if (!sess) {
            res.writeHead(404);
            res.end();
            return;
          }
          sess.parts.set(partNum, body);
          res.writeHead(200, { ETag: `"part-etag-${partNum}"` });
          res.end();
          return;
        }

        // CompleteMultipartUpload (POST ?uploadId=...)
        if (req.method === "POST" && u.searchParams.has("uploadId")) {
          await readReqBody(req);
          const uploadId = u.searchParams.get("uploadId")!;
          const sess = multipartSessions.get(uploadId);
          if (!sess) {
            res.writeHead(404);
            res.end();
            return;
          }
          const ordered = [...sess.parts.entries()]
            .sort((a, b) => a[0] - b[0])
            .map(([, buf]) => buf);
          const assembled = Buffer.concat(ordered);
          const mtimeSec = sess.meta.mtime
            ? Math.floor(Number.parseFloat(sess.meta.mtime))
            : Math.floor(Date.now() / 1000);
          s3Objects.set(sess.key, {
            body: assembled,
            mtimeSec,
            meta: sess.meta,
          });
          multipartSessions.delete(uploadId);
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>test-bucket</Bucket><Key>${xmlEscape(
              sess.key
            )}</Key><ETag>"mp-complete"</ETag></CompleteMultipartUploadResult>`
          );
          return;
        }

        // Regular PutObject
        if (req.method === "PUT") {
          const body = await readReqBody(req);
          maxUploadBodyBytes = Math.max(maxUploadBodyBytes, body.byteLength);
          const meta: Record<string, string> = {};
          for (const [hk, hv] of Object.entries(req.headers)) {
            if (
              hk.toLowerCase().startsWith("x-amz-meta-") &&
              typeof hv === "string"
            ) {
              meta[hk.toLowerCase().slice("x-amz-meta-".length)] = hv;
            }
          }
          const mtimeSec = meta.mtime
            ? Math.floor(Number.parseFloat(meta.mtime))
            : Math.floor(Date.now() / 1000);
          s3Objects.set(key, { body, mtimeSec, meta });
          res.writeHead(200, { ETag: `"put-${body.byteLength}"` });
          res.end();
          return;
        }

        // HeadObject
        if (req.method === "HEAD") {
          const obj = s3Objects.get(key);
          if (!obj) {
            res.writeHead(404);
            res.end();
            return;
          }
          const hdrs: Record<string, string> = {
            "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
            "Content-Length": String(obj.body.byteLength),
            ETag: `"etag-${obj.body.byteLength}"`,
          };
          for (const [mk, mv] of Object.entries(obj.meta)) {
            hdrs[`x-amz-meta-${mk}`] = mv;
          }
          res.writeHead(200, hdrs);
          res.end();
          return;
        }

        // GetObject (with HTTP Range 206 support)
        if (req.method === "GET") {
          const obj = s3Objects.get(key);
          if (!obj) {
            res.writeHead(404);
            res.end();
            return;
          }
          const rangeHdr = req.headers.range;
          if (typeof rangeHdr === "string" && rangeHdr.startsWith("bytes=")) {
            rangeGetCount += 1;
            const [sStr, eStr] = rangeHdr.slice("bytes=".length).split("-");
            const start = Number.parseInt(sStr, 10);
            const end = Math.min(
              Number.parseInt(eStr, 10),
              obj.body.byteLength - 1
            );
            const slice = obj.body.subarray(start, end + 1);
            maxDownloadBodyBytes = Math.max(
              maxDownloadBodyBytes,
              slice.byteLength
            );
            res.writeHead(206, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(slice.byteLength),
              "Content-Range": `bytes ${start}-${end}/${obj.body.byteLength}`,
            });
            res.end(slice);
            return;
          }
          maxDownloadBodyBytes = Math.max(
            maxDownloadBodyBytes,
            obj.body.byteLength
          );
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(obj.body.byteLength),
          });
          res.end(obj.body);
          return;
        }

        res.writeHead(405);
        res.end();
      });

      const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-s3-a-"));
      const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-s3-b-"));
      try {
        const vaultA = createDiskBackedObsidianVault(tmpA, "S3LargeA");
        const vaultB = createDiskBackedObsidianVault(tmpB, "S3LargeB");
        const baseTime = 1770000000000;

        await vaultA.vault.adapter.writeBinary("media/recording.mp4", plain, {
          mtime: baseTime,
          ctime: baseTime,
        });
        vaultA.adapterStats.readBinaryCalls = 0;
        vaultA.adapterStats.getResourcePathCalls = 0;

        const s3Config: S3Config = {
          ...structuredClone(DEFAULT_S3_CONFIG),
          s3Endpoint: srv.origin,
          s3Region: "us-east-1",
          s3AccessKeyID: "test-ak",
          s3SecretAccessKey: "test-sk",
          s3BucketName: "test-bucket",
          forcePathStyle: true,
          bypassCorsLocally: true,
          useAccurateMTime: true,
          partsConcurrency: 2,
        };
        const settings = makeBaseSettings({
          serviceType: "s3",
          s3: s3Config,
          password: mode.password,
          encryptionMethod: mode.method,
        });

        // 1. Upload from Vault A -> S3
        const fsLocalA = new FakeFsLocal(
          vaultA.vault,
          false,
          false,
          ".obsidian",
          "remotely-save",
          undefined,
          "system",
          vaultA.fileManager,
          true
        );
        const fsRemoteA = new FakeFsS3(s3Config);
        const fsEncA = new FakeFsEncrypt(fsRemoteA, mode.password, mode.method);
        let syncErr: Error | undefined;
        await syncer(
          fsLocalA,
          fsRemoteA,
          fsEncA,
          undefined,
          createInMemoryInternalDBs(),
          "manual",
          "default",
          "vault-s3-a",
          ".obsidian",
          settings,
          "0.5.26",
          async () => {},
          () => "protect error",
          () => {},
          undefined,
          async (_s, err) => {
            syncErr = err;
          }
        );
        await fsEncA.closeResources();
        assert.ifError(syncErr);

        // 2. Download from S3 -> empty Vault B
        const fsLocalB = new FakeFsLocal(
          vaultB.vault,
          false,
          false,
          ".obsidian",
          "remotely-save",
          undefined,
          "system",
          vaultB.fileManager,
          true
        );
        const fsRemoteB = new FakeFsS3(s3Config);
        const fsEncB = new FakeFsEncrypt(fsRemoteB, mode.password, mode.method);
        await syncer(
          fsLocalB,
          fsRemoteB,
          fsEncB,
          undefined,
          createInMemoryInternalDBs(),
          "manual",
          "default",
          "vault-s3-b",
          ".obsidian",
          settings,
          "0.5.26",
          async () => {},
          () => "protect error",
          () => {},
          undefined,
          async (_s, err) => {
            syncErr = err;
          }
        );
        await fsEncB.closeResources();
        assert.ifError(syncErr);

        const downloaded = fs.readFileSync(
          vaultB.toDiskPath("media/recording.mp4")
        );
        assert.equal(downloaded.byteLength, LARGE_SIZE);
        assert.equal(
          sha256Hex(downloaded),
          plainHash,
          `Downloaded file SHA-256 must match in mode=${mode.label}`
        );

        if (mode.label === "plaintext" || mode.label === "rclone-base64") {
          assert.equal(
            vaultA.adapterStats.readBinaryCalls,
            0,
            `[${mode.label}] Large file upload must NOT call vault.adapter.readBinary`
          );
          assert.equal(
            vaultA.adapterStats.getResourcePathCalls,
            1,
            `[${mode.label}] Large file upload must stream via vault.adapter.getResourcePath`
          );
          assert.equal(
            multipartUploadCount,
            1,
            `[${mode.label}] Should use S3 Multipart upload`
          );
          assert.ok(
            maxUploadBodyBytes <= DEFAULT_STREAM_CHUNK_SIZE,
            `[${mode.label}] Max upload chunk (${maxUploadBodyBytes}) must be <= 5 MiB`
          );
          assert.ok(
            rangeGetCount >= 4,
            `[${mode.label}] Download should issue >=4 HTTP Range requests, got ${rangeGetCount}`
          );
          assert.ok(
            maxDownloadBodyBytes <= DEFAULT_STREAM_CHUNK_SIZE,
            `[${mode.label}] Max download chunk (${maxDownloadBodyBytes}) must be <= 5 MiB`
          );
          assert.ok(
            vaultB.adapterStats.appendBinaryCalls >= 3,
            `[${mode.label}] Download must append chunks via DataAdapter.appendBinary`
          );
          if (mode.label === "rclone-base64") {
            const storedEntries = [...s3Objects.values()];
            assert.equal(storedEntries.length, 1);
            assert.equal(
              storedEntries[0].body.subarray(0, 8).toString("latin1"),
              "RCLONE\x00\x00"
            );
          }
        } else {
          // openssl-base64 takes the whole-file path safely
          assert.equal(vaultA.adapterStats.readBinaryCalls, 1);
          assert.equal(rangeGetCount, 0);
        }
      } finally {
        fs.rmSync(tmpA, { recursive: true, force: true });
        fs.rmSync(tmpB, { recursive: true, force: true });
        await srv.close();
      }
    }
  });

  it("enforces OneDrive 320 KiB chunk alignment & Range download for rclone-base64 encrypted >=15 MiB files", async () => {
    const plain = makeDeterministicLargeBuffer(LARGE_SIZE);
    const plainHash = sha256Hex(plain);
    const password = "onedrive-rclone-secret";

    interface GraphEntry {
      isFolder: boolean;
      content: Buffer;
      mtimeMs: number;
      ctimeMs: number;
    }
    const graphStore = new Map<string, GraphEntry>();
    graphStore.set("ODLargeVault", {
      isFolder: true,
      content: Buffer.alloc(0),
      mtimeMs: 1770000000000,
      ctimeMs: 1770000000000,
    });
    const sessions = new Map<
      string,
      {
        targetPath: string;
        mtimeMs: number;
        ctimeMs: number;
        chunks: Buffer[];
      }
    >();
    let rangeDownloads = 0;
    let sessionChunksReceived = 0;
    let serverOrigin = "";

    const makeDriveItem = (fullRelPath: string, entry: GraphEntry) => {
      const idx = fullRelPath.lastIndexOf("/");
      const parentRel = idx >= 0 ? fullRelPath.slice(0, idx) : "";
      const name = idx >= 0 ? fullRelPath.slice(idx + 1) : fullRelPath;
      const parentPath = parentRel
        ? `/drive/root:/Apps/remotely-save/${parentRel}`
        : "/drive/root:/Apps/remotely-save";
      return {
        id: `id-${Buffer.from(fullRelPath).toString("hex").slice(0, 16)}`,
        name,
        size: entry.isFolder ? 0 : entry.content.byteLength,
        parentReference: { path: parentPath },
        fileSystemInfo: {
          createdDateTime: new Date(entry.ctimeMs).toISOString(),
          lastModifiedDateTime: new Date(entry.mtimeMs).toISOString(),
        },
        ...(entry.isFolder
          ? { folder: { childCount: 0 } }
          : {
              file: { mimeType: "application/octet-stream" },
              "@microsoft.graph.downloadUrl": `${serverOrigin}/download/${encodeURIComponent(
                fullRelPath
              )}`,
            }),
      };
    };

    const srv = await listenRandomPort(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = u.pathname;

      if (
        req.method === "GET" &&
        pathname === "/v1.0/drive/special/approot/children"
      ) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            value: [
              makeDriveItem("ODLargeVault", graphStore.get("ODLargeVault")!),
            ],
          })
        );
        return;
      }

      //Upload session PUT enforcing OneDrive's strict 320 KiB (327,680-byte) alignment rule!
      if (req.method === "PUT" && pathname.startsWith("/upload-session/")) {
        const sid = pathname.slice("/upload-session/".length);
        const sess = sessions.get(sid);
        const body = await readReqBody(req);
        const cr = String(req.headers["content-range"] || "");
        const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(cr);
        if (!sess || !m) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: "Missing session or Content-Range" })
          );
          return;
        }
        const start = Number.parseInt(m[1], 10);
        const end = Number.parseInt(m[2], 10);
        const total = Number.parseInt(m[3], 10);
        const isFinalChunk = end + 1 === total;
        if (!isFinalChunk && body.byteLength % 327680 !== 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "invalidRange",
                message: `Non-final OneDrive chunk (${body.byteLength}) must be multiple of 320 KiB`,
              },
            })
          );
          return;
        }
        assert.equal(body.byteLength, end - start + 1);
        sessionChunksReceived += 1;
        sess.chunks.push(body);
        if (isFinalChunk) {
          const entry: GraphEntry = {
            isFolder: false,
            content: Buffer.concat(sess.chunks),
            mtimeMs: sess.mtimeMs,
            ctimeMs: sess.ctimeMs,
          };
          graphStore.set(sess.targetPath, entry);
          sessions.delete(sid);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeDriveItem(sess.targetPath, entry)));
        } else {
          res.writeHead(202, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ nextExpectedRanges: [`${end + 1}-${total - 1}`] })
          );
        }
        return;
      }

      // Download endpoint with HTTP Range 206 support
      if (req.method === "GET" && pathname.startsWith("/download/")) {
        const key = decodeURIComponent(pathname.slice("/download/".length));
        const item = graphStore.get(key);
        if (!item) {
          res.writeHead(404);
          res.end();
          return;
        }
        const rangeHdr = req.headers.range;
        if (typeof rangeHdr === "string" && rangeHdr.startsWith("bytes=")) {
          rangeDownloads += 1;
          const [sStr, eStr] = rangeHdr.slice("bytes=".length).split("-");
          const start = Number.parseInt(sStr, 10);
          const end = Math.min(
            Number.parseInt(eStr, 10),
            item.content.byteLength - 1
          );
          const slice = item.content.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(slice.byteLength),
            "Content-Range": `bytes ${start}-${end}/${item.content.byteLength}`,
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/octet-stream" });
        res.end(item.content);
        return;
      }

      const approotPrefix = "/v1.0/drive/special/approot:/";
      if (pathname.startsWith(approotPrefix)) {
        const rest = decodeURIComponent(pathname.slice(approotPrefix.length));
        if (req.method === "GET" && rest.endsWith(":/delta")) {
          const baseDir = rest.slice(0, -":/delta".length);
          const items: Array<ReturnType<typeof makeDriveItem>> = [];
          for (const [k, v] of graphStore.entries()) {
            if (k === baseDir || k.startsWith(`${baseDir}/`)) {
              items.push(makeDriveItem(k, v));
            }
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              value: items,
              "@odata.deltaLink": `${serverOrigin}/v1.0/delta-token`,
            })
          );
          return;
        }

        if (req.method === "POST" && rest.endsWith(":/createUploadSession")) {
          const targetPath = rest.slice(0, -":/createUploadSession".length);
          const payload = JSON.parse((await readReqBody(req)).toString("utf8"));
          const fsi = payload?.item?.fileSystemInfo;
          const sid = `od-sess-${Date.now()}`;
          sessions.set(sid, {
            targetPath,
            mtimeMs: fsi?.lastModifiedDateTime
              ? Date.parse(fsi.lastModifiedDateTime)
              : Date.now(),
            ctimeMs: fsi?.createdDateTime
              ? Date.parse(fsi.createdDateTime)
              : Date.now(),
            chunks: [],
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              uploadUrl: `${serverOrigin}/upload-session/${sid}`,
            })
          );
          return;
        }

        if (req.method === "PATCH") {
          const payload = JSON.parse((await readReqBody(req)).toString("utf8"));
          const fsi = payload.fileSystemInfo;
          const mtimeMs = fsi?.lastModifiedDateTime
            ? Date.parse(fsi.lastModifiedDateTime)
            : Date.now();
          const entry: GraphEntry = graphStore.get(rest) ?? {
            isFolder: payload.folder !== undefined,
            content: Buffer.alloc(0),
            mtimeMs,
            ctimeMs: mtimeMs,
          };
          graphStore.set(rest, entry);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeDriveItem(rest, entry)));
          return;
        }

        if (req.method === "GET") {
          const item = graphStore.get(rest);
          if (!item) {
            res.writeHead(404, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: { code: "itemNotFound" } }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(makeDriveItem(rest, item)));
          return;
        }
      }

      res.writeHead(404);
      res.end();
    });
    serverOrigin = srv.origin;

    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-od-a-"));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-od-b-"));
    try {
      setObsidianUrlRewrites([
        ["https://graph.microsoft.com/v1.0", `${serverOrigin}/v1.0`],
      ]);
      const vaultA = createDiskBackedObsidianVault(tmpA, "ODLargeVault");
      const vaultB = createDiskBackedObsidianVault(tmpB, "ODLargeVault");
      const baseTime = 1770000000000;

      await vaultA.vault.adapter.writeBinary("books/handbook.pdf", plain, {
        mtime: baseTime,
        ctime: baseTime,
      });
      vaultA.adapterStats.readBinaryCalls = 0;

      const odConfig: OnedriveConfig = {
        ...structuredClone(DEFAULT_ONEDRIVE_CONFIG),
        accessToken: "valid-token",
        refreshToken: "valid-refresh",
        accessTokenExpiresAtTime: Date.now() + 3600_000,
        remoteBaseDir: "ODLargeVault",
      };
      const settings = makeBaseSettings({
        serviceType: "onedrive",
        onedrive: odConfig,
        password,
        encryptionMethod: "rclone-base64",
      });

      // Upload Vault A -> OneDrive
      const fsRemoteA = new FakeFsOnedrive(
        odConfig,
        "ODLargeVault",
        async () => {}
      );
      const fsEncA = new FakeFsEncrypt(fsRemoteA, password, "rclone-base64");
      let syncErr: Error | undefined;
      await syncer(
        new FakeFsLocal(
          vaultA.vault,
          false,
          false,
          ".obsidian",
          "remotely-save",
          undefined,
          "system",
          vaultA.fileManager,
          true
        ),
        fsRemoteA,
        fsEncA,
        undefined,
        createInMemoryInternalDBs(),
        "manual",
        "default",
        "od-lg-a",
        ".obsidian",
        settings,
        "0.5.26",
        async () => {},
        () => "protect",
        () => {},
        undefined,
        async (_s, e) => {
          syncErr = e;
        }
      );
      await fsEncA.closeResources();
      assert.ifError(syncErr);
      assert.equal(vaultA.adapterStats.readBinaryCalls, 0);
      assert.equal(
        sessionChunksReceived,
        4,
        "16.01 MiB encrypted stream must upload in 4 320KiB-aligned chunks"
      );

      // Download OneDrive -> Vault B
      const fsRemoteB = new FakeFsOnedrive(
        odConfig,
        "ODLargeVault",
        async () => {}
      );
      const fsEncB = new FakeFsEncrypt(fsRemoteB, password, "rclone-base64");
      await syncer(
        new FakeFsLocal(
          vaultB.vault,
          false,
          false,
          ".obsidian",
          "remotely-save",
          undefined,
          "system",
          vaultB.fileManager,
          true
        ),
        fsRemoteB,
        fsEncB,
        undefined,
        createInMemoryInternalDBs(),
        "manual",
        "default",
        "od-lg-b",
        ".obsidian",
        settings,
        "0.5.26",
        async () => {},
        () => "protect",
        () => {},
        undefined,
        async (_s, e) => {
          syncErr = e;
        }
      );
      await fsEncB.closeResources();
      assert.ifError(syncErr);
      assert.equal(rangeDownloads, 4);
      assert.equal(
        sha256Hex(fs.readFileSync(vaultB.toDiskPath("books/handbook.pdf"))),
        plainHash
      );
    } finally {
      fs.rmSync(tmpA, { recursive: true, force: true });
      fs.rmSync(tmpB, { recursive: true, force: true });
      await srv.close();
    }
  });

  it("streams WebDAV SabreDAV partial upload & Range download (both 206 Partial Content and 200 legacy server fallback)", async () => {
    const plain = makeDeterministicLargeBuffer(LARGE_SIZE);
    const plainHash = sha256Hex(plain);

    for (const ignoreRangeOnServer of [false, true]) {
      const davFiles = new Map<
        string,
        { isDir: boolean; body: Buffer; mtimeMs: number }
      >();
      davFiles.set("/DavVault", {
        isDir: true,
        body: Buffer.alloc(0),
        mtimeMs: 1770000000000,
      });
      let patchChunks = 0;
      let rangeGets = 0;

      const srv = await listenRandomPort(async (req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        const pathname =
          decodeURIComponent(u.pathname).replace(/\/+$/, "") || "/";

        if (req.method === "OPTIONS") {
          res.writeHead(200, {
            DAV: "1, 3, sabredav-partialupdate",
            Allow: "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND, PATCH",
          });
          res.end();
          return;
        }

        if (req.method === "MKCOL") {
          davFiles.set(pathname, {
            isDir: true,
            body: Buffer.alloc(0),
            mtimeMs: Date.now(),
          });
          res.writeHead(201);
          res.end();
          return;
        }

        if (req.method === "PUT") {
          const body = await readReqBody(req);
          davFiles.set(pathname, {
            isDir: false,
            body,
            mtimeMs: Date.now(),
          });
          res.writeHead(201);
          res.end();
          return;
        }

        if (req.method === "PATCH") {
          const body = await readReqBody(req);
          assert.ok(body.byteLength <= DEFAULT_STREAM_CHUNK_SIZE);
          const cur = davFiles.get(pathname);
          if (!cur) {
            res.writeHead(404);
            res.end();
            return;
          }
          patchChunks += 1;
          cur.body = Buffer.concat([cur.body, body]);
          cur.mtimeMs = Date.now();
          res.writeHead(204);
          res.end();
          return;
        }

        if (req.method === "PROPFIND") {
          await readReqBody(req);
          const depth = req.headers.depth || "0";
          const entry = davFiles.get(pathname);
          if (!entry) {
            res.writeHead(404);
            res.end();
            return;
          }
          const responses: string[] = [];
          const pushXml = (
            p: string,
            e: { isDir: boolean; body: Buffer; mtimeMs: number }
          ) => {
            const href = encodeURI(e.isDir ? `${p}/` : p);
            responses.push(
              `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getlastmodified>${new Date(
                e.mtimeMs
              ).toUTCString()}</d:getlastmodified>${
                e.isDir
                  ? "<d:resourcetype><d:collection/></d:resourcetype>"
                  : `<d:resourcetype/><d:getcontentlength>${e.body.byteLength}</d:getcontentlength>`
              }</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
            );
          };
          pushXml(pathname, entry);
          if (depth !== "0" && entry.isDir) {
            for (const [k, v] of davFiles.entries()) {
              if (k !== pathname && path.posix.dirname(k) === pathname) {
                pushXml(k, v);
              }
            }
          }
          res.writeHead(207, {
            "Content-Type": "application/xml; charset=utf-8",
          });
          res.end(
            `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join(
              ""
            )}</d:multistatus>`
          );
          return;
        }

        if (req.method === "GET") {
          const entry = davFiles.get(pathname);
          if (!entry || entry.isDir) {
            res.writeHead(404);
            res.end();
            return;
          }
          const rangeHdr = req.headers.range;
          if (
            !ignoreRangeOnServer &&
            typeof rangeHdr === "string" &&
            rangeHdr.startsWith("bytes=")
          ) {
            rangeGets += 1;
            const [sStr, eStr] = rangeHdr.slice("bytes=".length).split("-");
            const start = Number.parseInt(sStr, 10);
            const end = Math.min(
              Number.parseInt(eStr, 10),
              entry.body.byteLength - 1
            );
            const slice = entry.body.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(slice.byteLength),
              "Content-Range": `bytes ${start}-${end}/${entry.body.byteLength}`,
            });
            res.end(slice);
            return;
          }
          rangeGets += 1;
          res.writeHead(200, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(entry.body.byteLength),
          });
          res.end(entry.body);
          return;
        }

        res.writeHead(405);
        res.end();
      });

      const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-dav-a-"));
      const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-dav-b-"));
      try {
        const vaultA = createDiskBackedObsidianVault(tmpA, "DavVault");
        const vaultB = createDiskBackedObsidianVault(tmpB, "DavVault");
        await vaultA.vault.adapter.writeBinary("archive.tar", plain, {
          mtime: 1770000000000,
          ctime: 1770000000000,
        });
        vaultA.adapterStats.readBinaryCalls = 0;

        const davConf: WebdavConfig = {
          ...structuredClone(DEFAULT_WEBDAV_CONFIG),
          address: srv.origin,
          username: "u",
          password: "p",
          remoteBaseDir: "DavVault",
        };
        const settings = makeBaseSettings({
          serviceType: "webdav",
          webdav: davConf,
        });

        // Upload
        const fsRemoteA = new FakeFsWebdav(davConf, "DavVault", async () => {});
        const fsEncA = new FakeFsEncrypt(fsRemoteA, "", "openssl-base64");
        let syncErr: Error | undefined;
        await syncer(
          new FakeFsLocal(
            vaultA.vault,
            false,
            false,
            ".obsidian",
            "remotely-save",
            undefined,
            "system",
            vaultA.fileManager,
            true
          ),
          fsRemoteA,
          fsEncA,
          undefined,
          createInMemoryInternalDBs(),
          "manual",
          "default",
          "dav-a",
          ".obsidian",
          settings,
          "0.5.26",
          async () => {},
          () => "protect",
          () => {},
          undefined,
          async (_s, e) => {
            syncErr = e;
          }
        );
        assert.ifError(syncErr);
        assert.equal(vaultA.adapterStats.readBinaryCalls, 0);
        assert.equal(patchChunks, 4);

        // Download
        const fsRemoteB = new FakeFsWebdav(davConf, "DavVault", async () => {});
        const fsEncB = new FakeFsEncrypt(fsRemoteB, "", "openssl-base64");
        await syncer(
          new FakeFsLocal(
            vaultB.vault,
            false,
            false,
            ".obsidian",
            "remotely-save",
            undefined,
            "system",
            vaultB.fileManager,
            true
          ),
          fsRemoteB,
          fsEncB,
          undefined,
          createInMemoryInternalDBs(),
          "manual",
          "default",
          "dav-b",
          ".obsidian",
          settings,
          "0.5.26",
          async () => {},
          () => "protect",
          () => {},
          undefined,
          async (_s, e) => {
            syncErr = e;
          }
        );
        assert.ifError(syncErr);
        assert.equal(rangeGets, ignoreRangeOnServer ? 1 : 4);
        assert.equal(
          sha256Hex(fs.readFileSync(vaultB.toDiskPath("archive.tar"))),
          plainHash
        );
      } finally {
        fs.rmSync(tmpA, { recursive: true, force: true });
        fs.rmSync(tmpB, { recursive: true, force: true });
        await srv.close();
      }
    }
  });

  it("streams Dropbox UploadSession (start/append_v2/finish) & Range download with Unicode paths (#1039, #1190)", async () => {
    const plain = makeDeterministicLargeBuffer(LARGE_SIZE);
    const plainHash = sha256Hex(plain);

    const dbxFiles = new Map<
      string,
      { isDir: boolean; body: Buffer; mtimeStr: string }
    >();
    dbxFiles.set("/DbxVault", {
      isDir: true,
      body: Buffer.alloc(0),
      mtimeStr: "2026-02-02T00:00:00Z",
    });
    const uploadSessions = new Map<string, Buffer[]>();
    let startCount = 0;
    let appendCount = 0;
    let finishCount = 0;
    let rangeDownloadCount = 0;

    const srv = await listenRandomPort(async (req, res) => {
      const u = new URL(req.url || "/", "http://127.0.0.1");
      const p = u.pathname;

      if (p === "/2/files/list_folder") {
        const body = JSON.parse((await readReqBody(req)).toString("utf8"));
        const entries: Array<Record<string, unknown>> = [];
        if (body.path === "") {
          entries.push({
            ".tag": "folder",
            name: "DbxVault",
            path_lower: "/dbxvault",
            path_display: "/DbxVault",
          });
        } else {
          for (const [k, v] of dbxFiles.entries()) {
            if (k === "/DbxVault" || k.startsWith("/DbxVault/")) {
              const name = k.split("/").pop()!;
              entries.push(
                v.isDir
                  ? {
                      ".tag": "folder",
                      name,
                      path_lower: k.toLowerCase(),
                      path_display: k,
                    }
                  : {
                      ".tag": "file",
                      name,
                      path_lower: k.toLowerCase(),
                      path_display: k,
                      client_modified: v.mtimeStr,
                      server_modified: v.mtimeStr,
                      size: v.body.byteLength,
                      content_hash: "0".repeat(64),
                    }
              );
            }
          }
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ entries, cursor: "c1", has_more: false }));
        return;
      }

      if (p === "/2/files/create_folder_v2") {
        const body = JSON.parse((await readReqBody(req)).toString("utf8"));
        dbxFiles.set(body.path, {
          isDir: true,
          body: Buffer.alloc(0),
          mtimeStr: "2026-02-02T00:00:00Z",
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            metadata: {
              ".tag": "folder",
              name: body.path.split("/").pop(),
              path_display: body.path,
            },
          })
        );
        return;
      }

      if (p === "/2/files/get_metadata") {
        const body = JSON.parse((await readReqBody(req)).toString("utf8"));
        const entry = dbxFiles.get(body.path);
        if (!entry) {
          res.writeHead(409, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error_summary: "path/not_found/" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            entry.isDir
              ? {
                  ".tag": "folder",
                  name: body.path.split("/").pop(),
                  path_display: body.path,
                }
              : {
                  ".tag": "file",
                  name: body.path.split("/").pop(),
                  path_display: body.path,
                  client_modified: entry.mtimeStr,
                  server_modified: entry.mtimeStr,
                  size: entry.body.byteLength,
                  content_hash: "0".repeat(64),
                }
          )
        );
        return;
      }

      if (p === "/2/files/upload_session/start") {
        const chunk = await readReqBody(req);
        assert.equal(
          chunk.byteLength % (4 * 1024 * 1024),
          0,
          "Non-final Dropbox upload_session chunk must be a multiple of 4 MiB"
        );
        startCount += 1;
        const sid = `dbx-sess-${startCount}`;
        uploadSessions.set(sid, [chunk]);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ session_id: sid }));
        return;
      }

      if (p === "/2/files/upload_session/append_v2") {
        const chunk = await readReqBody(req);
        assert.equal(
          chunk.byteLength % (4 * 1024 * 1024),
          0,
          "Non-final Dropbox upload_session append_v2 chunk must be a multiple of 4 MiB"
        );
        appendCount += 1;
        const arg = JSON.parse(String(req.headers["dropbox-api-arg"]));
        uploadSessions.get(arg.cursor.session_id)!.push(chunk);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("null");
        return;
      }

      if (p === "/2/files/upload_session/finish") {
        const chunk = await readReqBody(req);
        assert.ok(chunk.byteLength <= 8 * 1024 * 1024);
        finishCount += 1;
        const arg = JSON.parse(String(req.headers["dropbox-api-arg"]));
        const parts = uploadSessions.get(arg.cursor.session_id)!;
        parts.push(chunk);
        const full = Buffer.concat(parts);
        uploadSessions.delete(arg.cursor.session_id);
        dbxFiles.set(arg.commit.path, {
          isDir: false,
          body: full,
          mtimeStr: arg.commit.client_modified,
        });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ".tag": "file",
            name: arg.commit.path.split("/").pop(),
            path_display: arg.commit.path,
            client_modified: arg.commit.client_modified,
            server_modified: arg.commit.client_modified,
            size: full.byteLength,
            content_hash: "0".repeat(64),
          })
        );
        return;
      }

      if (p === "/2/files/download") {
        const rawArg = String(req.headers["dropbox-api-arg"] || "");
        assert.ok(
          !/[^\u0000-\u007f]/.test(rawArg),
          "Dropbox-API-Arg HTTP header must escape non-ASCII chars as \\uXXXX"
        );
        const arg = JSON.parse(rawArg);
        const entry = dbxFiles.get(arg.path);
        if (!entry) {
          res.writeHead(409);
          res.end();
          return;
        }
        const rangeHdr = String(req.headers.range || "");
        rangeDownloadCount += 1;
        const [sStr, eStr] = rangeHdr.slice("bytes=".length).split("-");
        const start = Number.parseInt(sStr, 10);
        const end = Math.min(
          Number.parseInt(eStr, 10),
          entry.body.byteLength - 1
        );
        const slice = entry.body.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(slice.byteLength),
          "Content-Range": `bytes ${start}-${end}/${entry.body.byteLength}`,
          "dropbox-api-result": rawArg,
        });
        res.end(slice);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    const tmpA = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-dbx-a-"));
    const tmpB = fs.mkdtempSync(path.join(os.tmpdir(), "rs-lg-dbx-b-"));
    try {
      setObsidianUrlRewrites([
        ["https://api.dropboxapi.com", srv.origin],
        ["https://content.dropboxapi.com", srv.origin],
      ]);
      const vaultA = createDiskBackedObsidianVault(tmpA, "DbxVault");
      const vaultB = createDiskBackedObsidianVault(tmpB, "DbxVault");
      await vaultA.vault.adapter.writeBinary("资料/大型论文集.pdf", plain, {
        mtime: 1770000000000,
        ctime: 1770000000000,
      });
      vaultA.adapterStats.readBinaryCalls = 0;

      const dbxConf: DropboxConfig = {
        ...structuredClone(DEFAULT_DROPBOX_CONFIG),
        accessToken: "dbx-token",
        refreshToken: "dbx-refresh",
        accessTokenExpiresAtTime: Date.now() + 3600_000,
        remoteBaseDir: "DbxVault",
      };
      const settings = makeBaseSettings({
        serviceType: "dropbox",
        dropbox: dbxConf,
      });

      const fsRemoteA = new FakeFsDropbox(dbxConf, "DbxVault", async () => {});
      const fsEncA = new FakeFsEncrypt(fsRemoteA, "", "openssl-base64");
      let syncErr: Error | undefined;
      await syncer(
        new FakeFsLocal(
          vaultA.vault,
          false,
          false,
          ".obsidian",
          "remotely-save",
          undefined,
          "system",
          vaultA.fileManager,
          true
        ),
        fsRemoteA,
        fsEncA,
        undefined,
        createInMemoryInternalDBs(),
        "manual",
        "default",
        "dbx-a",
        ".obsidian",
        settings,
        "0.5.26",
        async () => {},
        () => "protect",
        () => {},
        undefined,
        async (_s, e) => {
          syncErr = e;
        }
      );
      assert.ifError(syncErr);
      assert.equal(vaultA.adapterStats.readBinaryCalls, 0);
      assert.equal(startCount, 1);
      assert.equal(appendCount, 1);
      assert.equal(finishCount, 1);

      const fsRemoteB = new FakeFsDropbox(dbxConf, "DbxVault", async () => {});
      const fsEncB = new FakeFsEncrypt(fsRemoteB, "", "openssl-base64");
      await syncer(
        new FakeFsLocal(
          vaultB.vault,
          false,
          false,
          ".obsidian",
          "remotely-save",
          undefined,
          "system",
          vaultB.fileManager,
          true
        ),
        fsRemoteB,
        fsEncB,
        undefined,
        createInMemoryInternalDBs(),
        "manual",
        "default",
        "dbx-b",
        ".obsidian",
        settings,
        "0.5.26",
        async () => {},
        () => "protect",
        () => {},
        undefined,
        async (_s, e) => {
          syncErr = e;
        }
      );
      assert.ifError(syncErr);
      assert.equal(rangeDownloadCount, 4);
      assert.equal(
        sha256Hex(fs.readFileSync(vaultB.toDiskPath("资料/大型论文集.pdf"))),
        plainHash
      );
    } finally {
      fs.rmSync(tmpA, { recursive: true, force: true });
      fs.rmSync(tmpB, { recursive: true, force: true });
      await srv.close();
    }
  });
});

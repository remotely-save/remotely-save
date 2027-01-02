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

import type {
  CipherMethodType,
  RemotelySavePluginSettings,
  S3Config,
} from "../../src/baseTypes";
import { DEFAULT_STREAM_CHUNK_SIZE } from "../../src/fsAll";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
import { DEFAULT_S3_CONFIG, FakeFsS3 } from "../../src/fsS3";
import { DEFAULT_SETTINGS } from "../../src/main";
import { bufferToArrayBuffer } from "../../src/misc";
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

function makeSmartConflictSettings(
  overrides: Partial<RemotelySavePluginSettings>
): RemotelySavePluginSettings {
  const expireFuture = Date.now() + 1000 * 60 * 60 * 24 * 180;
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    serviceType: "s3",
    conflictAction: "smart_conflict",
    protectModifyPercentage: 100,
    concurrency: 3,
    syncConfigDir: false,
    syncBookmarks: false,
    pro: {
      refreshToken: "pro-refresh-token",
      accessToken: "pro-access-token",
      accessTokenExpiresInMs: 3600000,
      accessTokenExpiresAtTimeMs: Date.now() + 3600000,
      enabledProFeatures: [
        {
          featureName: "feature-smart_conflict",
          enableAtTimeMs: BigInt(Date.now() - 10000),
          expireAtTimeMs: BigInt(expireFuture),
        },
      ],
    },
    ...overrides,
  } as RemotelySavePluginSettings;
}

describe("S3: End-to-End Sync (Cloudflare R2, Tigris, Backblaze B2, Smart Conflict, and >=15 MiB Multipart/Range)", function () {
  this.timeout(60000);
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

  it("runs full S3 sync against R2/Tigris missing-Content-Length & Backblaze B2 no-CRC32 rules (plaintext & E2EE)", async () => {
    for (const password of ["", "e2ee-secret-pass"]) {
      const s3Objects = new Map<
        string,
        { body: Buffer; mtimeSec: number; meta: Record<string, string> }
      >();
      let putRequests = 0;

      const srv = await listenRandomPort(async (req, res) => {
        // Backblaze B2 rule (#1208): reject unexpected default SDK CRC32 headers
        for (const hk of Object.keys(req.headers)) {
          if (
            hk.toLowerCase().startsWith("x-amz-checksum-") ||
            hk.toLowerCase() === "x-amz-sdk-checksum-algorithm"
          ) {
            res.writeHead(400, { "Content-Type": "application/xml" });
            res.end(
              `<Error><Code>InvalidRequest</Code><Message>Unexpected header ${hk}</Message></Error>`
            );
            return;
          }
        }

        const u = new URL(req.url || "/", "http://127.0.0.1");
        const pathname = decodeURIComponent(u.pathname);
        const bucketPrefix = "/test-bucket";
        const key = pathname.startsWith(`${bucketPrefix}/`)
          ? pathname.slice(bucketPrefix.length + 1)
          : "";
        const body = await readReqBody(req);

        if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
          const prefix = u.searchParams.get("prefix") || "";
          const contentsXml: string[] = [];
          for (const [k, obj] of s3Objects.entries()) {
            if (k.startsWith(prefix)) {
              contentsXml.push(
                `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${new Date(
                  obj.mtimeSec * 1000
                ).toISOString()}</LastModified><ETag>"etag-${
                  obj.body.byteLength
                }"</ETag><Size>${obj.body.byteLength}</Size></Contents>`
              );
            }
          }
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contentsXml.join(
              ""
            )}</ListBucketResult>`
          );
          return;
        }

        if (req.method === "PUT" && key) {
          putRequests += 1;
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
            ? Math.floor(Number(meta.mtime))
            : Math.floor(Date.now() / 1000);
          s3Objects.set(key, { body, mtimeSec, meta });
          res.writeHead(200, { ETag: `"etag-${body.byteLength}"` });
          res.end();
          return;
        }

        if (req.method === "HEAD" && key) {
          const obj = s3Objects.get(key);
          if (!obj) {
            res.writeHead(404);
            res.end();
            return;
          }
          const headers: Record<string, string> = {
            "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
            ETag: `"etag-${obj.body.byteLength}"`,
          };
          for (const [mk, mv] of Object.entries(obj.meta)) {
            headers[`x-amz-meta-${mk}`] = mv;
          }
          // Cloudflare R2 / Tigris quirk (#1214, #1159): omit Content-Length on HEAD!
          res.removeHeader("Content-Length");
          res.writeHead(200, headers);
          res.end();
          return;
        }

        if (req.method === "GET" && key) {
          const obj = s3Objects.get(key);
          if (!obj) {
            res.writeHead(404);
            res.end();
            return;
          }
          const headers: Record<string, string> = {
            "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
            ETag: `"etag-${obj.body.byteLength}"`,
            "Content-Length": String(obj.body.byteLength),
          };
          for (const [mk, mv] of Object.entries(obj.meta)) {
            headers[`x-amz-meta-${mk}`] = mv;
          }
          res.writeHead(200, headers);
          res.end(obj.body);
          return;
        }

        if (req.method === "DELETE" && key) {
          s3Objects.delete(key);
          res.writeHead(204);
          res.end();
          return;
        }

        res.writeHead(404);
        res.end();
      });

      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rs-it-s3-"));
      try {
        const { vault, fileManager } = createDiskBackedObsidianVault(
          tmpRoot,
          "S3Vault"
        );
        const baseSec = 1770001000;
        await vault.adapter.writeBinary(
          "readme.md",
          Buffer.from("# R2 & Tigris HeadObject regression test", "utf8"),
          { mtime: baseSec * 1000, ctime: baseSec * 1000 }
        );
        await vault.adapter.writeBinary(
          "diagram.svg",
          Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>", "utf8"),
          { mtime: baseSec * 1000, ctime: baseSec * 1000 }
        );

        const s3Config: S3Config = {
          ...structuredClone(DEFAULT_S3_CONFIG),
          s3Endpoint: srv.origin,
          s3Region: "auto",
          s3AccessKeyID: "test-ak",
          s3SecretAccessKey: "test-sk",
          s3BucketName: "test-bucket",
          forcePathStyle: true,
          bypassCorsLocally: true,
          remotePrefix: "S3Vault",
          useAccurateMTime: true,
        };
        const settings = makeBaseSettings({
          serviceType: "s3",
          s3: s3Config,
          password,
          encryptionMethod: "openssl-base64",
        });

        const fsLocal = new FakeFsLocal(
          vault,
          false,
          false,
          ".obsidian",
          "remotely-save",
          undefined,
          "obsidian",
          fileManager,
          false
        );
        const fsRemote = new FakeFsS3(s3Config);
        const fsEncrypt = new FakeFsEncrypt(
          fsRemote,
          password,
          "openssl-base64"
        );
        const db = createInMemoryInternalDBs();

        let syncErr: Error | undefined;
        await syncer(
          fsLocal,
          fsRemote,
          fsEncrypt,
          undefined,
          db,
          "manual",
          "default",
          "vault-s3-1",
          ".obsidian",
          settings,
          "0.5.25",
          async () => {},
          () => "protect error",
          () => {},
          undefined,
          async (_s, err) => {
            syncErr = err;
          }
        );
        assert.ifError(syncErr);
        assert.ok(putRequests >= 2, "Initial sync should upload local files");

        const putsAfterRound1 = putRequests;
        await syncer(
          fsLocal,
          fsRemote,
          fsEncrypt,
          undefined,
          db,
          "manual",
          "default",
          "vault-s3-1",
          ".obsidian",
          settings,
          "0.5.25",
          async () => {},
          () => "protect error",
          () => {},
          undefined,
          async (_s, err) => {
            syncErr = err;
          }
        );
        assert.ifError(syncErr);
        assert.equal(
          putRequests,
          putsAfterRound1,
          `Second S3 sync (password="${password}") must NOT re-upload static files when HEAD omits Content-Length (#1214, #1159)`
        );
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
        await srv.close();
      }
    }
  });

  it("runs 4-round Cloudflare R2 (FakeFsS3) + smart_conflict sync across plaintext, rclone-base64, and openssl-base64 (push -> iOS vaultRandomID reset equal -> 3-way merge -> delete)", async () => {
    const modes: Array<{ password: string; method: CipherMethodType }> = [
      { password: "", method: "rclone-base64" },
      { password: "r2-rclone-secret-pass", method: "rclone-base64" },
      { password: "r2-openssl-secret-pass", method: "openssl-base64" },
    ];

    for (const { password, method } of modes) {
      const s3Objects = new Map<
        string,
        { body: Buffer; mtimeSec: number; meta: Record<string, string> }
      >();
      let putRequests = 0;

      const srv = await listenRandomPort(async (req, res) => {
        const u = new URL(req.url || "/", "http://127.0.0.1");
        const pathname = decodeURIComponent(u.pathname);
        const bucketPrefix = "/r2-bucket";
        const key = pathname.startsWith(`${bucketPrefix}/`)
          ? pathname.slice(bucketPrefix.length + 1)
          : "";
        const body = await readReqBody(req);

        if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
          const prefix = u.searchParams.get("prefix") || "";
          const maxKeys = Number(u.searchParams.get("max-keys") || "1000");
          const entries = [...s3Objects.entries()]
            .filter(([k]) => k.startsWith(prefix))
            .slice(0, maxKeys);
          const contentsXml = entries.map(
            ([k, obj]) =>
              `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${new Date(
                obj.mtimeSec * 1000
              ).toISOString()}</LastModified><ETag>"etag-${
                obj.body.byteLength
              }"</ETag><Size>${obj.body.byteLength}</Size></Contents>`
          );
          res.writeHead(200, { "Content-Type": "application/xml" });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contentsXml.join(
              ""
            )}</ListBucketResult>`
          );
          return;
        }

        if (req.method === "PUT" && key) {
          putRequests += 1;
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
            ? Math.floor(Number(meta.mtime))
            : Math.floor(Date.now() / 1000);
          s3Objects.set(key, { body, mtimeSec, meta });
          res.writeHead(200, { ETag: `"etag-${body.byteLength}"` });
          res.end();
          return;
        }

        if (req.method === "HEAD" && key) {
          const obj = s3Objects.get(key);
          if (!obj) {
            res.writeHead(404);
            res.end();
            return;
          }
          const headers: Record<string, string> = {
            "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
            ETag: `"etag-${obj.body.byteLength}"`,
          };
          for (const [mk, mv] of Object.entries(obj.meta)) {
            headers[`x-amz-meta-${mk}`] = mv;
          }
          res.removeHeader("Content-Length");
          res.writeHead(200, headers);
          res.end();
          return;
        }

        if (req.method === "GET" && key) {
          const obj = s3Objects.get(key);
          if (!obj) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, {
            "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
            ETag: `"etag-${obj.body.byteLength}"`,
            "Content-Length": String(obj.body.byteLength),
          });
          res.end(obj.body);
          return;
        }

        if (req.method === "DELETE" && key) {
          s3Objects.delete(key);
          res.writeHead(204);
          res.end();
          return;
        }

        res.writeHead(404);
        res.end();
      });

      const vaultDir = fs.mkdtempSync(
        path.join(
          os.tmpdir(),
          `rs-r2-e2e-${method}-${password ? "enc" : "plain"}-`
        )
      );

      try {
        const { vault, fileManager } = createDiskBackedObsidianVault(
          vaultDir,
          "R2IosVault"
        );
        const targetKey =
          "create/remotely-save dev/oauth client secret discussion from rclone.md";
        const baseText = "Line 1\nLine 2\nLine 3\n";
        const baseSec = 1700010000;

        await vault.adapter.writeBinary(
          targetKey,
          bufferToArrayBuffer(Buffer.from(baseText, "utf8")),
          { mtime: baseSec * 1000, ctime: baseSec * 1000 }
        );
        await vault.adapter.writeBinary(
          "keep.md",
          bufferToArrayBuffer(Buffer.from("stay here", "utf8")),
          { mtime: baseSec * 1000, ctime: baseSec * 1000 }
        );

        const s3Config: S3Config = {
          ...structuredClone(DEFAULT_S3_CONFIG),
          s3Endpoint: srv.origin,
          s3Region: "auto",
          s3AccessKeyID: "r2-ak",
          s3SecretAccessKey: "r2-sk",
          s3BucketName: "r2-bucket",
          forcePathStyle: true,
          bypassCorsLocally: true,
          remotePrefix: "",
          useAccurateMTime: false,
          generateFolderObject: false,
        };
        const settings = makeSmartConflictSettings({
          serviceType: "s3",
          s3: s3Config,
          password,
          encryptionMethod: method,
        });
        const db = createInMemoryInternalDBs();

        const runR2Sync = async (vaultId: string) => {
          const fsLocal = new FakeFsLocal(
            vault,
            false,
            false,
            ".obsidian",
            "remotely-save",
            undefined,
            "obsidian",
            fileManager,
            true
          );
          const fsRemote = new FakeFsS3(s3Config);
          const fsEncrypt = new FakeFsEncrypt(fsRemote, password, method);
          const errs: Error[] = [];
          try {
            await syncer(
              fsLocal,
              fsRemote,
              fsEncrypt,
              undefined,
              db,
              "manual",
              "s3-default-1",
              vaultId,
              ".obsidian",
              settings,
              "0.5.26",
              async () => {},
              () => "protect error",
              () => {},
              async () => {},
              async (_s, err) => errs.push(err)
            );
          } finally {
            await fsEncrypt.closeResources();
          }
          assert.equal(
            errs.length,
            0,
            `R2 (${method}, enc=${password !== ""}) failed: ${errs.map((e) => e.message).join("; ")}`
          );
        };

        // Round 1: Initial push to Cloudflare R2
        await runR2Sync("ios-container-uuid-old");
        const putsAfterRound1 = putRequests;
        assert.ok(putsAfterRound1 >= 2);

        // Round 2: Simulate iOS Obsidian App update changing container path -> new vaultRandomID (empty prevSync, local == R2 equal!)
        await runR2Sync("ios-container-uuid-new");
        assert.equal(
          putRequests,
          putsAfterRound1,
          "Equal alignment after vaultRandomID reset must perform 0 uploads to R2"
        );

        // Round 3: Concurrent non-overlapping edits on iOS local AND R2 remote -> 3-way merge cleanly
        const remoteEditHelper = new FakeFsEncrypt(
          new FakeFsS3(s3Config),
          password,
          method
        );
        try {
          await remoteEditHelper.walk();
          await remoteEditHelper.writeFile(
            targetKey,
            bufferToArrayBuffer(
              Buffer.from("Line 1\nLine 2\nLine 3 edited on R2\n", "utf8")
            ),
            (baseSec + 60) * 1000,
            baseSec * 1000
          );
        } finally {
          await remoteEditHelper.closeResources();
        }
        await vault.adapter.writeBinary(
          targetKey,
          bufferToArrayBuffer(
            Buffer.from("Line 1 edited on iOS\nLine 2\nLine 3\n", "utf8")
          ),
          { mtime: (baseSec + 120) * 1000, ctime: baseSec * 1000 }
        );

        await runR2Sync("ios-container-uuid-new");
        const mergedLocal = Buffer.from(
          await vault.adapter.readBinary(targetKey)
        ).toString("utf8");
        assert.equal(
          mergedLocal,
          "Line 1 edited on iOS\nLine 2\nLine 3 edited on R2\n"
        );

        // Round 4: Delete targetKey on R2 -> next sync deletes it locally without folder resurrection
        const remoteDeleter = new FakeFsEncrypt(
          new FakeFsS3(s3Config),
          password,
          method
        );
        try {
          await remoteDeleter.walk();
          await remoteDeleter.rm(targetKey);
        } finally {
          await remoteDeleter.closeResources();
        }
        await runR2Sync("ios-container-uuid-new");
        assert.equal(await vault.adapter.exists(targetKey), false);
        assert.equal(await vault.adapter.exists("keep.md"), true);
      } finally {
        fs.rmSync(vaultDir, { recursive: true, force: true });
        await srv.close();
      }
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
        assert.equal(sha256Hex(downloaded), plainHash);

        if (mode.label === "plaintext" || mode.label === "rclone-base64") {
          assert.equal(vaultA.adapterStats.readBinaryCalls, 0);
          assert.equal(vaultA.adapterStats.getResourcePathCalls, 1);
          assert.equal(multipartUploadCount, 1);
          assert.ok(maxUploadBodyBytes <= DEFAULT_STREAM_CHUNK_SIZE);
          assert.ok(rangeGetCount >= 4);
          assert.ok(maxDownloadBodyBytes <= DEFAULT_STREAM_CHUNK_SIZE);
          assert.ok(vaultB.adapterStats.appendBinaryCalls >= 3);
          if (mode.label === "rclone-base64") {
            const storedEntries = [...s3Objects.values()];
            assert.equal(storedEntries.length, 1);
            assert.equal(
              storedEntries[0].body.subarray(0, 8).toString("latin1"),
              "RCLONE\x00\x00"
            );
          }
        } else {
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
});

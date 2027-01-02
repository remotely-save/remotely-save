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
  SyncTriggerSourceType,
  WebdavConfig,
} from "../../src/baseTypes";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
import { DEFAULT_S3_CONFIG, FakeFsS3 } from "../../src/fsS3";
import { DEFAULT_WEBDAV_CONFIG, FakeFsWebdav } from "../../src/fsWebdav";
import { getAllPrevSyncRecordsByVaultAndProfile } from "../../src/localdb";
import { DEFAULT_SETTINGS } from "../../src/main";
import { getFileContentHistoryByVaultAndProfile } from "../src/localdb";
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

function makeDeterministicBuffer(
  byteLength: number,
  seed = 0x9e3779b9
): Buffer {
  const buf = Buffer.allocUnsafe(byteLength);
  let state = seed >>> 0;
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
    buf[i] = (i * 31 + (seed & 0xff)) & 0xff;
  }
  return buf;
}

/**
 * Builds settings directly from real DEFAULT_SETTINGS without artificially
 * disabling protectModifyPercentage (50%), concurrency (5), or size thresholds.
 */
function makeRealisticSettings(
  overrides: Partial<RemotelySavePluginSettings>
): RemotelySavePluginSettings {
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    ...overrides,
  };
}

function makeSmartConflictProConfig() {
  const now = Date.now();
  return {
    email: "pro-tester@example.com",
    refreshToken: "pro-refresh-token",
    accessToken: "pro-access-token",
    accessTokenExpiresInMs: 3600_000,
    accessTokenExpiresAtTimeMs: now + 3600_000,
    enabledProFeatures: [
      {
        featureName: "feature-smart_conflict" as const,
        enableAtTimeMs: BigInt(now - 60_000),
        expireAtTimeMs: BigInt(now + 180 * 24 * 3600_000),
      },
    ],
  };
}

interface StrictDavNode {
  isDir: boolean;
  body: Buffer;
  mtimeMs: number;
}

/**
 * Strict RFC-4918 hierarchical WebDAV server:
 * - Enforces parent collection existence on MKCOL and PUT (returns 409 Conflict if missing!)
 * - Recursive DELETE removes subtrees
 * - Supports Depth: 0 / 1 / infinity PROPFIND and HTTP Range 206 GET
 */
async function startStrictWebdavServer() {
  const nodes = new Map<string, StrictDavNode>();
  nodes.set("/", {
    isDir: true,
    body: Buffer.alloc(0),
    mtimeMs: 1770000000000,
  });

  const stats = {
    putCount: 0,
    mkcolCount: 0,
    deleteCount: 0,
    getCount: 0,
    conflict409Count: 0,
  };

  const normPath = (rawPathname: string) => {
    let p = decodeURIComponent(rawPathname);
    if (!p.startsWith("/")) p = `/${p}`;
    if (p.length > 1 && p.endsWith("/")) p = p.slice(0, -1);
    return p;
  };

  const parentOf = (p: string) => {
    if (p === "/") return "/";
    const idx = p.lastIndexOf("/");
    return idx <= 0 ? "/" : p.slice(0, idx);
  };

  const seedDir = (rawDirPath: string, mtimeMs = 1770000000000) => {
    const clean = normPath(rawDirPath);
    const parts = clean.split("/").filter(Boolean);
    let cur = "";
    for (const seg of parts) {
      cur += `/${seg}`;
      if (!nodes.has(cur)) {
        nodes.set(cur, { isDir: true, body: Buffer.alloc(0), mtimeMs });
      }
    }
  };

  const seedFile = (
    rawFilePath: string,
    content: Buffer | string,
    mtimeMs = 1770000000000
  ) => {
    const clean = normPath(rawFilePath);
    seedDir(parentOf(clean), mtimeMs);
    nodes.set(clean, {
      isDir: false,
      body: Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8"),
      mtimeMs: Math.floor(mtimeMs / 1000) * 1000,
    });
  };

  const deleteSubtree = (rawPath: string) => {
    const clean = normPath(rawPath);
    for (const k of [...nodes.keys()]) {
      if (k === clean || k.startsWith(`${clean}/`)) {
        nodes.delete(k);
      }
    }
  };

  const srv = await listenRandomPort(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const p = normPath(u.pathname);

    if (req.method === "OPTIONS") {
      res.writeHead(200, {
        DAV: "1, 2",
        Allow: "OPTIONS, PROPFIND, MKCOL, GET, HEAD, PUT, DELETE",
      });
      res.end();
      return;
    }

    if (req.method === "PROPFIND") {
      await readReqBody(req);
      const entry = nodes.get(p);
      if (!entry) {
        res.writeHead(404);
        res.end();
        return;
      }
      const depth = String(req.headers.depth ?? "1").toLowerCase();
      const matched: Array<[string, StrictDavNode]> = [[p, entry]];
      if (entry.isDir && depth !== "0") {
        for (const [k, v] of nodes.entries()) {
          if (k === p) continue;
          if (depth === "1") {
            if (parentOf(k) === p) matched.push([k, v]);
          } else if (p === "/" ? k.startsWith("/") : k.startsWith(`${p}/`)) {
            matched.push([k, v]);
          }
        }
      }

      const responses = matched
        .map(([k, v]) => {
          const encodedHref =
            k === "/"
              ? "/"
              : k
                  .split("/")
                  .map((seg) => encodeURIComponent(seg))
                  .join("/") + (v.isDir ? "/" : "");
          const lastMod = new Date(v.mtimeMs).toUTCString();
          const resType = v.isDir ? "<d:collection/>" : "";
          const lenXml = v.isDir
            ? ""
            : `<d:getcontentlength>${v.body.byteLength}</d:getcontentlength>`;
          return `<d:response><d:href>${encodedHref}</d:href><d:propstat><d:prop><d:resourcetype>${resType}</d:resourcetype><d:getlastmodified>${lastMod}</d:getlastmodified>${lenXml}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        })
        .join("");

      res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" });
      res.end(
        `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses}</d:multistatus>`
      );
      return;
    }

    if (req.method === "MKCOL") {
      await readReqBody(req);
      stats.mkcolCount += 1;
      if (nodes.has(p)) {
        res.writeHead(405);
        res.end();
        return;
      }
      const parent = nodes.get(parentOf(p));
      if (!parent || !parent.isDir) {
        stats.conflict409Count += 1;
        res.writeHead(409);
        res.end("Parent collection missing");
        return;
      }
      nodes.set(p, { isDir: true, body: Buffer.alloc(0), mtimeMs: Date.now() });
      res.writeHead(201);
      res.end();
      return;
    }

    if (req.method === "PUT") {
      const body = await readReqBody(req);
      stats.putCount += 1;
      const parent = nodes.get(parentOf(p));
      if (!parent || !parent.isDir) {
        stats.conflict409Count += 1;
        res.writeHead(409);
        res.end(`Parent collection missing for ${p}`);
        return;
      }
      const ocMtime = req.headers["x-oc-mtime"];
      const mtimeMs =
        typeof ocMtime === "string" && Number.isFinite(Number(ocMtime))
          ? Math.floor(Number(ocMtime)) * 1000
          : Math.floor(Date.now() / 1000) * 1000;
      nodes.set(p, { isDir: false, body, mtimeMs });
      res.writeHead(201, { ETag: `"etag-${body.byteLength}-${mtimeMs}"` });
      res.end();
      return;
    }

    if (req.method === "HEAD" || req.method === "GET") {
      const entry = nodes.get(p);
      if (!entry) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.method === "HEAD") {
        res.writeHead(200, {
          "Last-Modified": new Date(entry.mtimeMs).toUTCString(),
          "Content-Length": String(entry.body.byteLength),
        });
        res.end();
        return;
      }
      stats.getCount += 1;
      const rangeHdr = req.headers.range;
      if (typeof rangeHdr === "string" && rangeHdr.startsWith("bytes=")) {
        const [sStr, eStr] = rangeHdr.slice("bytes=".length).split("-");
        const start = Number.parseInt(sStr, 10);
        const end = eStr
          ? Math.min(Number.parseInt(eStr, 10), entry.body.byteLength - 1)
          : entry.body.byteLength - 1;
        const slice = entry.body.subarray(start, end + 1);
        res.writeHead(206, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(slice.byteLength),
          "Content-Range": `bytes ${start}-${end}/${entry.body.byteLength}`,
          "Last-Modified": new Date(entry.mtimeMs).toUTCString(),
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(entry.body.byteLength),
        "Last-Modified": new Date(entry.mtimeMs).toUTCString(),
      });
      res.end(entry.body);
      return;
    }

    if (req.method === "DELETE") {
      stats.deleteCount += 1;
      if (!nodes.has(p)) {
        res.writeHead(404);
        res.end();
        return;
      }
      deleteSubtree(p);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });

  return {
    ...srv,
    nodes,
    stats,
    seedDir,
    seedFile,
    deleteSubtree,
  };
}

interface S3Obj {
  body: Buffer;
  mtimeSec: number;
  meta: Record<string, string>;
}

/**
 * Real HTTP S3 server supporting ListObjectsV2, HeadObject, PutObject,
 * DeleteObject, Multipart Upload, HTTP Range 206 GET, concurrency probing,
 * and deterministic fault injection.
 */
async function startInstrumentedS3Server(options?: {
  delayTransferMs?: number;
  failPutPredicate?: (key: string, attempt: number) => boolean;
}) {
  const s3Objects = new Map<string, S3Obj>();
  const multipartSessions = new Map<
    string,
    { key: string; meta: Record<string, string>; parts: Map<number, Buffer> }
  >();
  let mpSeq = 0;
  let activeTransfers = 0;
  let maxConcurrentTransfers = 0;
  let putAttempts = 0;
  const uniquePutKeys = new Set<string>();
  let multipartUploadCount = 0;
  let rangeGetCount = 0;

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
            }-${v.mtimeSec}"</ETag><Size>${v.body.byteLength}</Size></Contents>`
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
      await readReqBody(req);
      const uploadId = `mp-${++mpSeq}`;
      multipartUploadCount += 1;
      const meta: Record<string, string> = {};
      for (const [hk, hv] of Object.entries(req.headers)) {
        if (
          hk.toLowerCase().startsWith("x-amz-meta-") &&
          typeof hv === "string"
        ) {
          meta[hk.toLowerCase().slice("x-amz-meta-".length)] = hv;
        }
      }
      multipartSessions.set(uploadId, { key, meta, parts: new Map() });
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
      activeTransfers += 1;
      maxConcurrentTransfers = Math.max(
        maxConcurrentTransfers,
        activeTransfers
      );
      try {
        const body = await readReqBody(req);
        if (options?.delayTransferMs) {
          await sleep(options.delayTransferMs);
        }
        const uploadId = u.searchParams.get("uploadId")!;
        const partNum = Number.parseInt(u.searchParams.get("partNumber")!, 10);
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
      } finally {
        activeTransfers -= 1;
      }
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
      s3Objects.set(sess.key, { body: assembled, mtimeSec, meta: sess.meta });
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
      activeTransfers += 1;
      maxConcurrentTransfers = Math.max(
        maxConcurrentTransfers,
        activeTransfers
      );
      try {
        const body = await readReqBody(req);
        putAttempts += 1;
        uniquePutKeys.add(key);
        if (options?.delayTransferMs) {
          await sleep(options.delayTransferMs);
        }
        if (options?.failPutPredicate?.(key, putAttempts)) {
          res.writeHead(500, { "Content-Type": "application/xml" });
          res.end(
            `<?xml version="1.0" encoding="UTF-8"?><Error><Code>InternalError</Code><Message>Injected S3 500 failure on ${xmlEscape(
              key
            )}</Message></Error>`
          );
          return;
        }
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
      } finally {
        activeTransfers -= 1;
      }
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
        ETag: `"etag-${obj.body.byteLength}-${obj.mtimeSec}"`,
      };
      for (const [mk, mv] of Object.entries(obj.meta)) {
        hdrs[`x-amz-meta-${mk}`] = mv;
      }
      res.writeHead(200, hdrs);
      res.end();
      return;
    }

    if (req.method === "GET") {
      activeTransfers += 1;
      maxConcurrentTransfers = Math.max(
        maxConcurrentTransfers,
        activeTransfers
      );
      try {
        if (options?.delayTransferMs) {
          await sleep(options.delayTransferMs);
        }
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
          const end = eStr
            ? Math.min(Number.parseInt(eStr, 10), obj.body.byteLength - 1)
            : obj.body.byteLength - 1;
          const slice = obj.body.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Type": "application/octet-stream",
            "Content-Length": String(slice.byteLength),
            "Content-Range": `bytes ${start}-${end}/${obj.body.byteLength}`,
            "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
          });
          res.end(slice);
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(obj.body.byteLength),
          "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
        });
        res.end(obj.body);
        return;
      } finally {
        activeTransfers -= 1;
      }
    }

    if (req.method === "DELETE") {
      s3Objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
    res.end();
  });

  const makeS3Config = (overrides?: Partial<S3Config>): S3Config => ({
    ...structuredClone(DEFAULT_S3_CONFIG),
    s3Endpoint: srv.origin,
    s3Region: "us-east-1",
    s3AccessKeyID: "test-ak",
    s3SecretAccessKey: "test-sk",
    s3BucketName: "test-bucket",
    forcePathStyle: true,
    bypassCorsLocally: false,
    useAccurateMTime: true,
    ...overrides,
  });

  return {
    ...srv,
    s3Objects,
    makeS3Config,
    getMetrics: () => ({
      maxConcurrentTransfers,
      putAttempts,
      uniquePutKeyCount: uniquePutKeys.size,
      multipartUploadCount,
      rangeGetCount,
    }),
    resetMaxConcurrency: () => {
      maxConcurrentTransfers = 0;
    },
  };
}

describe("Sync V3 State Machine & Smart Conflict Complete Branch Verification", function () {
  this.timeout(120_000);

  const tmpDirs: string[] = [];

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
    while (tmpDirs.length > 0) {
      const dir = tmpDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const makeTempVault = (vaultName: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rs-sm-${vaultName}-`));
    tmpDirs.push(dir);
    return { dir, ...createDiskBackedObsidianVault(dir, vaultName) };
  };

  async function runWebdavSync(params: {
    vaultCtx: ReturnType<typeof createDiskBackedObsidianVault>;
    db: ReturnType<typeof createInMemoryInternalDBs>;
    webdavConfig: WebdavConfig;
    settings: RemotelySavePluginSettings;
    vaultName?: string;
    vaultRandomID?: string;
    profileID?: string;
    triggerSource?: SyncTriggerSourceType;
    isMobile?: boolean;
  }): Promise<Error[]> {
    const vaultName = params.vaultName ?? "SmVault";
    const fsLocal = new FakeFsLocal(
      params.vaultCtx.vault,
      params.settings.syncConfigDir ?? false,
      params.settings.syncBookmarks ?? false,
      ".obsidian",
      "remotely-save",
      undefined,
      params.settings.deleteToWhere ?? "system",
      params.vaultCtx.fileManager,
      params.isMobile ?? false
    );
    const fsRemote = new FakeFsWebdav(
      params.webdavConfig,
      vaultName,
      async () => {}
    );
    const fsEncrypt = new FakeFsEncrypt(
      fsRemote,
      params.settings.password ?? "",
      params.settings.encryptionMethod ?? "unknown"
    );
    const errs: Error[] = [];
    try {
      await syncer(
        fsLocal,
        fsRemote,
        fsEncrypt,
        undefined,
        params.db,
        params.triggerSource ?? "manual",
        params.profileID ?? "default",
        params.vaultRandomID ?? "vault-sm-1",
        ".obsidian",
        params.settings,
        "0.5.27",
        async () => {},
        (pct, modDel, total) => `PROTECT_ABORT:${pct}%:${modDel}/${total}`,
        () => {},
        undefined,
        async (_s, e) => {
          errs.push(e);
        }
      );
    } finally {
      await fsEncrypt.closeResources();
    }
    return errs;
  }

  async function runS3Sync(params: {
    vaultCtx: ReturnType<typeof createDiskBackedObsidianVault>;
    db: ReturnType<typeof createInMemoryInternalDBs>;
    s3Config: S3Config;
    settings: RemotelySavePluginSettings;
    vaultRandomID?: string;
    profileID?: string;
    triggerSource?: SyncTriggerSourceType;
    isMobile?: boolean;
  }): Promise<Error[]> {
    const fsLocal = new FakeFsLocal(
      params.vaultCtx.vault,
      params.settings.syncConfigDir ?? false,
      params.settings.syncBookmarks ?? false,
      ".obsidian",
      "remotely-save",
      undefined,
      params.settings.deleteToWhere ?? "system",
      params.vaultCtx.fileManager,
      params.isMobile ?? false
    );
    const fsRemote = new FakeFsS3(params.s3Config);
    const fsEncrypt = new FakeFsEncrypt(
      fsRemote,
      params.settings.password ?? "",
      params.settings.encryptionMethod ?? "unknown"
    );
    const errs: Error[] = [];
    try {
      await syncer(
        fsLocal,
        fsRemote,
        fsEncrypt,
        undefined,
        params.db,
        params.triggerSource ?? "manual",
        params.profileID ?? "default",
        params.vaultRandomID ?? "vault-s3-1",
        ".obsidian",
        params.settings,
        "0.5.27",
        async () => {},
        (pct, modDel, total) => `PROTECT_ABORT:${pct}%:${modDel}/${total}`,
        () => {},
        undefined,
        async (_s, e) => {
          errs.push(e);
        }
      );
    } finally {
      await fsEncrypt.closeResources();
    }
    return errs;
  }

  it("enforces default protectModifyPercentage=50% circuit breaker before touching local/remote, and allows <50% or explicit 100%", async () => {
    const s3Srv = await startInstrumentedS3Server();
    try {
      const s3Config = s3Srv.makeS3Config();
      // Keep DEFAULT_SETTINGS.protectModifyPercentage (50%) untouched!
      const settings = makeRealisticSettings({
        serviceType: "s3",
        s3: s3Config,
      });
      assert.equal(
        settings.protectModifyPercentage,
        50,
        "Must test real default protectModifyPercentage=50"
      );

      const clientA = makeTempVault("ProtectVault");
      const dbA = createInMemoryInternalDBs();

      // 1. Initial sync of 4 newly created files (0% modify/delete) passes under default 50%
      for (const idx of [1, 2, 3, 4]) {
        await clientA.vault.adapter.writeBinary(
          `notes/n${idx}.md`,
          Buffer.from(`Initial note ${idx}\n`, "utf8"),
          { mtime: 1770001000000, ctime: 1770001000000 }
        );
      }
      assert.deepEqual(
        await runS3Sync({ vaultCtx: clientA, db: dbA, s3Config, settings }),
        []
      );
      assert.equal(s3Srv.s3Objects.size, 4);

      // 2. Modifying 1 of 4 files (25% < 50%) succeeds under default 50%
      await clientA.vault.adapter.writeBinary(
        "notes/n1.md",
        Buffer.from("Modified note 1 (<50% allowed)\n", "utf8"),
        { mtime: 1770002000000, ctime: 1770001000000 }
      );
      assert.deepEqual(
        await runS3Sync({ vaultCtx: clientA, db: dbA, s3Config, settings }),
        []
      );
      assert.equal(
        s3Srv.s3Objects.get("notes/n1.md")?.body.toString("utf8"),
        "Modified note 1 (<50% allowed)\n"
      );

      // 3. Deleting 1 file + modifying 1 file = 2 of 4 files (50% >= 50%) MUST abort with zero remote/local mutations!
      await clientA.vault.adapter.remove("notes/n2.md");
      await clientA.vault.adapter.writeBinary(
        "notes/n3.md",
        Buffer.from("Modified note 3 should not upload when aborted\n", "utf8"),
        { mtime: 1770003000000, ctime: 1770001000000 }
      );
      const errsAt50 = await runS3Sync({
        vaultCtx: clientA,
        db: dbA,
        s3Config,
        settings,
      });
      assert.equal(errsAt50.length, 1);
      assert.match(errsAt50[0].message, /PROTECT_ABORT:50%:2\/4/);
      // Verify zero remote deletions or overwrites occurred
      assert.equal(
        s3Srv.s3Objects.get("notes/n2.md")?.body.toString("utf8"),
        "Initial note 2\n",
        "Aborted sync must not delete remote n2.md"
      );
      assert.equal(
        s3Srv.s3Objects.get("notes/n3.md")?.body.toString("utf8"),
        "Initial note 3\n",
        "Aborted sync must not overwrite remote n3.md"
      );

      // 4. Even 3 of 4 deletions (75% >= 50%) aborts; explicit protectModifyPercentage=100 allows 4/4 (100%)
      await clientA.vault.adapter.remove("notes/n3.md");
      await clientA.vault.adapter.writeBinary(
        "notes/n1.md",
        Buffer.from("Rewritten 1\n", "utf8"),
        { mtime: 1770004000000, ctime: 1770001000000 }
      );
      await clientA.vault.adapter.writeBinary(
        "notes/n4.md",
        Buffer.from("Rewritten 4\n", "utf8"),
        { mtime: 1770004000000, ctime: 1770001000000 }
      );
      const errsAt100With50Limit = await runS3Sync({
        vaultCtx: clientA,
        db: dbA,
        s3Config,
        settings,
      });
      assert.equal(errsAt100With50Limit.length, 1);
      assert.match(errsAt100With50Limit[0].message, /PROTECT_ABORT:50%:4\/4/);

      const optOutSettings = makeRealisticSettings({
        serviceType: "s3",
        s3: s3Config,
        protectModifyPercentage: 100,
      });
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientA,
          db: dbA,
          s3Config,
          settings: optOutSettings,
        }),
        []
      );
      assert.equal(s3Srv.s3Objects.has("notes/n2.md"), false);
      assert.equal(s3Srv.s3Objects.has("notes/n3.md"), false);
      assert.equal(
        s3Srv.s3Objects.get("notes/n1.md")?.body.toString("utf8"),
        "Rewritten 1\n"
      );
    } finally {
      await s3Srv.close();
    }
  });

  it("preserves modified data on Delete-Modify conflicts (Branch 5 & Branch 8) including missing parent folder recreation", async () => {
    const dav = await startStrictWebdavServer();
    try {
      const webdavConfig: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        address: dav.origin,
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "DelModVault",
      };
      // Real default protectModifyPercentage=50% (2 changes out of 6 files = 33.3% < 50%)
      const settings = makeRealisticSettings({
        serviceType: "webdav",
        webdav: webdavConfig,
      });

      const clientA = makeTempVault("DelModVault");
      const dbA = createInMemoryInternalDBs();
      for (const i of [1, 2, 3, 4]) {
        await clientA.vault.adapter.writeBinary(
          `stable/keep-${i}.md`,
          Buffer.from(`Stable ${i}\n`, "utf8"),
          { mtime: 1770010000000, ctime: 1770010000000 }
        );
      }
      await clientA.vault.adapter.writeBinary(
        "branch5-dir/doc5.md",
        Buffer.from("v1 original 5\n", "utf8"),
        { mtime: 1770010000000, ctime: 1770010000000 }
      );
      await clientA.vault.adapter.writeBinary(
        "branch8-dir/doc8.md",
        Buffer.from("v1 original 8\n", "utf8"),
        { mtime: 1770010000000, ctime: 1770010000000 }
      );

      assert.deepEqual(
        await runWebdavSync({
          vaultCtx: clientA,
          db: dbA,
          webdavConfig,
          settings,
          vaultName: "DelModVault",
        }),
        []
      );

      // Branch 5 setup: Local deletes branch5-dir/doc5.md AND branch5-dir/, while Remote modifies branch5-dir/doc5.md
      await clientA.vault.adapter.remove("branch5-dir/doc5.md");
      await clientA.vault.adapter.remove("branch5-dir");
      dav.seedFile(
        "/DelModVault/branch5-dir/doc5.md",
        "v2 modified on remote while deleted locally\n",
        1770020000000
      );

      // Branch 8 setup: Remote deletes branch8-dir/ subtree, while Local modifies branch8-dir/doc8.md
      dav.deleteSubtree("/DelModVault/branch8-dir");
      await clientA.vault.adapter.writeBinary(
        "branch8-dir/doc8.md",
        Buffer.from("v2 modified locally while deleted on remote\n", "utf8"),
        { mtime: 1770025000000, ctime: 1770010000000 }
      );

      assert.deepEqual(
        await runWebdavSync({
          vaultCtx: clientA,
          db: dbA,
          webdavConfig,
          settings,
          vaultName: "DelModVault",
        }),
        []
      );
      assert.equal(
        dav.stats.conflict409Count,
        0,
        "Strict WebDAV server must never hit 409 missing parent directory"
      );

      // Both modified files must survive on both sides!
      assert.equal(
        fs.readFileSync(clientA.toDiskPath("branch5-dir/doc5.md"), "utf8"),
        "v2 modified on remote while deleted locally\n"
      );
      assert.equal(
        dav.nodes
          .get("/DelModVault/branch8-dir/doc8.md")
          ?.body.toString("utf8"),
        "v2 modified locally while deleted on remote\n"
      );

      // Follow-up sync must be 100% idempotent (0 PUTs, 0 GETs, 0 DELETEs)
      const beforePuts = dav.stats.putCount;
      const beforeGets = dav.stats.getCount;
      const beforeDeletes = dav.stats.deleteCount;
      assert.deepEqual(
        await runWebdavSync({
          vaultCtx: clientA,
          db: dbA,
          webdavConfig,
          settings,
          vaultName: "DelModVault",
        }),
        []
      );
      assert.equal(dav.stats.putCount, beforePuts);
      assert.equal(dav.stats.getCount, beforeGets);
      assert.equal(dav.stats.deleteCount, beforeDeletes);
    } finally {
      await dav.close();
    }
  });

  it("executes all 4 unidirectional incremental sync modes (push_only, push_and_delete_only, pull_only, pull_and_delete_only) against strict WebDAV", async () => {
    const dav = await startStrictWebdavServer();
    try {
      const webdavConfig: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        address: dav.origin,
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "DirModeVault",
      };

      const vaultCtx = makeTempVault("DirModeVault");
      const db = createInMemoryInternalDBs();

      // Seed 8 baseline files so default protectModifyPercentage=50% remains active and satisfied
      for (let i = 1; i <= 8; i++) {
        await vaultCtx.vault.adapter.writeBinary(
          `base/b${i}.md`,
          Buffer.from(`Base ${i}\n`, "utf8"),
          { mtime: 1770100000000, ctime: 1770100000000 }
        );
      }
      await vaultCtx.vault.adapter.writeBinary(
        "remote-wiped-dir/survive-push.md",
        Buffer.from(
          "Must be re-uploaded with parent folder on push_only\n",
          "utf8"
        ),
        { mtime: 1770100000000, ctime: 1770100000000 }
      );
      await vaultCtx.vault.adapter.writeBinary(
        "local-del-dir/del-me.md",
        Buffer.from("Deleted locally\n", "utf8"),
        { mtime: 1770100000000, ctime: 1770100000000 }
      );

      // Initial bidirectional baseline
      assert.deepEqual(
        await runWebdavSync({
          vaultCtx,
          db,
          webdavConfig,
          settings: makeRealisticSettings({
            serviceType: "webdav",
            webdav: webdavConfig,
          }),
          vaultName: "DirModeVault",
        }),
        []
      );

      // --- 1. incremental_push_only ---
      // - Remote adds unsynced `remote-only/new.md` (Branch 28 -> must NOT pull or delete)
      // - Remote deletes `remote-wiped-dir/` subtree (Branch 32 + Branch 102 -> must recreate dir & re-upload!)
      // - Remote modifies `base/b1.md` (Branch 26 -> push_only keeps local version!)
      // - Local deletes `local-del-dir/del-me.md` (Branch 29 -> push_only must NOT delete on remote!)
      // - Local creates `local-new/pushed.md` (Branch 6 -> pushed to remote)
      dav.seedFile(
        "/DirModeVault/remote-only/new.md",
        "Remote only note\n",
        1770110000000
      );
      dav.deleteSubtree("/DirModeVault/remote-wiped-dir");
      dav.seedFile(
        "/DirModeVault/base/b1.md",
        "Remote edit ignored by push_only\n",
        1770115000000
      );
      await vaultCtx.vault.adapter.remove("local-del-dir/del-me.md");
      await vaultCtx.vault.adapter.remove("local-del-dir");
      await vaultCtx.vault.adapter.writeBinary(
        "local-new/pushed.md",
        Buffer.from("Created locally in push_only\n", "utf8"),
        { mtime: 1770120000000, ctime: 1770120000000 }
      );

      assert.deepEqual(
        await runWebdavSync({
          vaultCtx,
          db,
          webdavConfig,
          settings: makeRealisticSettings({
            serviceType: "webdav",
            webdav: webdavConfig,
            syncDirection: "incremental_push_only",
          }),
          vaultName: "DirModeVault",
        }),
        []
      );
      assert.equal(
        dav.stats.conflict409Count,
        0,
        "Branch 32 must recreate deleted parent folder on remote without 409 Conflict"
      );
      assert.equal(
        dav.nodes
          .get("/DirModeVault/remote-wiped-dir/survive-push.md")
          ?.body.toString("utf8"),
        "Must be re-uploaded with parent folder on push_only\n"
      );
      assert.equal(
        dav.nodes.get("/DirModeVault/base/b1.md")?.body.toString("utf8"),
        "Base 1\n",
        "incremental_push_only must overwrite remote modification with local version"
      );
      assert.equal(
        dav.nodes.has("/DirModeVault/local-del-dir/del-me.md"),
        true,
        "incremental_push_only must not propagate local deletions to remote"
      );
      assert.equal(
        dav.nodes.has("/DirModeVault/remote-only/new.md"),
        true,
        "incremental_push_only must leave remote-only files untouched"
      );
      assert.equal(
        await vaultCtx.vault.adapter.exists("remote-only/new.md"),
        false,
        "incremental_push_only must not pull remote-only files"
      );
      assert.equal(
        dav.nodes
          .get("/DirModeVault/local-new/pushed.md")
          ?.body.toString("utf8"),
        "Created locally in push_only\n"
      );

      // --- 2. incremental_push_and_delete_only ---
      // Local deletion of `local-del-dir/del-me.md` NOW propagates to remote (Branch 38 + Branch 136),
      // while unsynced `remote-only/new.md` (prevSync === undefined, Branch 28) still survives on remote!
      assert.deepEqual(
        await runWebdavSync({
          vaultCtx,
          db,
          webdavConfig,
          settings: makeRealisticSettings({
            serviceType: "webdav",
            webdav: webdavConfig,
            syncDirection: "incremental_push_and_delete_only",
          }),
          vaultName: "DirModeVault",
        }),
        []
      );
      assert.equal(
        dav.nodes.has("/DirModeVault/local-del-dir/del-me.md"),
        false
      );
      assert.equal(dav.nodes.has("/DirModeVault/local-del-dir"), false);
      assert.equal(
        dav.nodes.has("/DirModeVault/remote-only/new.md"),
        true,
        "Unsynced remote-only file must survive incremental_push_and_delete_only"
      );

      // --- 3. incremental_pull_only ---
      // - Pulls `remote-only/new.md` (Branch 3)
      // - Local deletes `base/b2.md` -> re-pulled from remote (Branch 35)
      // - Local modifies `base/b3.md` -> overwritten by remote version (Branch 27)
      // - Remote deletes `base/b4.md` -> kept locally without deletion (Branch 33)
      // - Local creates `local-unpushed/draft.md` -> kept locally without pushing (Branch 31)
      await vaultCtx.vault.adapter.remove("base/b2.md");
      await vaultCtx.vault.adapter.writeBinary(
        "base/b3.md",
        Buffer.from("Local edit discarded in pull_only\n", "utf8"),
        { mtime: 1770130000000, ctime: 1770100000000 }
      );
      dav.deleteSubtree("/DirModeVault/base/b4.md");
      await vaultCtx.vault.adapter.writeBinary(
        "local-unpushed/draft.md",
        Buffer.from("Local draft never pushed in pull modes\n", "utf8"),
        { mtime: 1770130000000, ctime: 1770130000000 }
      );

      const putsBeforePullOnly = dav.stats.putCount;
      assert.deepEqual(
        await runWebdavSync({
          vaultCtx,
          db,
          webdavConfig,
          settings: makeRealisticSettings({
            serviceType: "webdav",
            webdav: webdavConfig,
            syncDirection: "incremental_pull_only",
          }),
          vaultName: "DirModeVault",
        }),
        []
      );
      assert.equal(
        dav.stats.putCount,
        putsBeforePullOnly,
        "incremental_pull_only must send 0 PUTs to remote"
      );
      assert.equal(
        fs.readFileSync(vaultCtx.toDiskPath("remote-only/new.md"), "utf8"),
        "Remote only note\n"
      );
      assert.equal(
        fs.readFileSync(vaultCtx.toDiskPath("base/b2.md"), "utf8"),
        "Base 2\n",
        "incremental_pull_only must restore locally deleted synced file from remote"
      );
      assert.equal(
        fs.readFileSync(vaultCtx.toDiskPath("base/b3.md"), "utf8"),
        "Base 3\n",
        "incremental_pull_only must revert local modification back to remote version"
      );
      assert.equal(
        await vaultCtx.vault.adapter.exists("base/b4.md"),
        true,
        "incremental_pull_only must NOT delete locally when remote deleted file"
      );
      assert.equal(
        dav.nodes.has("/DirModeVault/local-unpushed/draft.md"),
        false
      );

      // --- 4. incremental_pull_and_delete_only ---
      // Remote deletion of `base/b4.md` NOW deletes local `base/b4.md` (Branch 39),
      // while unsynced `local-unpushed/draft.md` (Branch 31) still survives locally!
      const putsBeforePullDel = dav.stats.putCount;
      assert.deepEqual(
        await runWebdavSync({
          vaultCtx,
          db,
          webdavConfig,
          settings: makeRealisticSettings({
            serviceType: "webdav",
            webdav: webdavConfig,
            syncDirection: "incremental_pull_and_delete_only",
          }),
          vaultName: "DirModeVault",
        }),
        []
      );
      assert.equal(
        dav.stats.putCount,
        putsBeforePullDel,
        "incremental_pull_and_delete_only must send 0 PUTs to remote"
      );
      assert.equal(await vaultCtx.vault.adapter.exists("base/b4.md"), false);
      assert.equal(
        fs.readFileSync(vaultCtx.toDiskPath("local-unpushed/draft.md"), "utf8"),
        "Local draft never pushed in pull modes\n"
      );
    } finally {
      await dav.close();
    }
  });

  it("syncs bookmarks-only mode and enforces hard deletion protection on .obsidian/ and .obsidian/bookmarks.json (Branches 137-140)", async () => {
    const dav = await startStrictWebdavServer();
    try {
      const webdavConfig: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        address: dav.origin,
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "BookmarksVault",
      };
      const bookmarksSettings = makeRealisticSettings({
        serviceType: "webdav",
        webdav: webdavConfig,
        syncConfigDir: false,
        syncBookmarks: true,
      });

      const vaultCtx = makeTempVault("BookmarksVault");
      const db = createInMemoryInternalDBs();

      // Seed 4 notes + .obsidian/bookmarks.json + .obsidian/app.json (app.json must NOT sync!)
      for (const i of [1, 2, 3, 4]) {
        await vaultCtx.vault.adapter.writeBinary(
          `note-${i}.md`,
          Buffer.from(`Note ${i}\n`, "utf8"),
          { mtime: 1770200000000, ctime: 1770200000000 }
        );
      }
      fs.mkdirSync(path.join(vaultCtx.dir, ".obsidian"), { recursive: true });
      await vaultCtx.vault.adapter.writeBinary(
        ".obsidian/bookmarks.json",
        Buffer.from('{"items":[{"type":"file","path":"note-1.md"}]}', "utf8"),
        { mtime: 1770200000000, ctime: 1770200000000 }
      );
      await vaultCtx.vault.adapter.writeBinary(
        ".obsidian/app.json",
        Buffer.from('{"vimMode":true}', "utf8"),
        { mtime: 1770200000000, ctime: 1770200000000 }
      );

      assert.deepEqual(
        await runWebdavSync({
          vaultCtx,
          db,
          webdavConfig,
          settings: bookmarksSettings,
          vaultName: "BookmarksVault",
        }),
        []
      );
      assert.equal(
        dav.nodes.has("/BookmarksVault/.obsidian/bookmarks.json"),
        true,
        "bookmarks.json must sync when syncBookmarks=true"
      );
      assert.equal(
        dav.nodes.has("/BookmarksVault/.obsidian/app.json"),
        false,
        "Other .obsidian files must stay ignored when syncConfigDir=false"
      );

      // 1. Bidirectional protection (Branch 140 + Branch 102):
      // Remote wipes `.obsidian/` & `.obsidian/bookmarks.json` -> Local refuses to delete bookmarks.json and re-pushes it!
      dav.deleteSubtree("/BookmarksVault/.obsidian");
      assert.deepEqual(
        await runWebdavSync({
          vaultCtx,
          db,
          webdavConfig,
          settings: bookmarksSettings,
          vaultName: "BookmarksVault",
        }),
        []
      );
      assert.equal(dav.stats.conflict409Count, 0);
      assert.equal(
        fs.existsSync(path.join(vaultCtx.dir, ".obsidian", "bookmarks.json")),
        true,
        "Branch 140 must never delete local .obsidian/bookmarks.json"
      );
      assert.equal(
        dav.nodes.has("/BookmarksVault/.obsidian/bookmarks.json"),
        true,
        "Branch 140 in bidirectional mode must restore .obsidian/bookmarks.json on remote"
      );

      // 2. Pull-and-delete-only protection (Branch 137 & Branch 139):
      // Remote wipes `.obsidian/` AND `note-1.md`.
      // `note-1.md` is deleted locally (Branch 39), while `.obsidian/` and `.obsidian/bookmarks.json`
      // survive locally AND 0 PUT/MKCOL requests are sent to remote!
      dav.deleteSubtree("/BookmarksVault/.obsidian");
      dav.deleteSubtree("/BookmarksVault/note-1.md");
      const putsBefore = dav.stats.putCount;
      const mkcolsBefore = dav.stats.mkcolCount;

      assert.deepEqual(
        await runWebdavSync({
          vaultCtx,
          db,
          webdavConfig,
          settings: {
            ...bookmarksSettings,
            syncDirection: "incremental_pull_and_delete_only",
          },
          vaultName: "BookmarksVault",
        }),
        []
      );
      assert.equal(dav.stats.conflict409Count, 0);
      assert.equal(
        dav.stats.putCount,
        putsBefore,
        "Pull mode must send 0 PUTs"
      );
      assert.equal(
        dav.stats.mkcolCount,
        mkcolsBefore,
        "Pull mode must send 0 MKCOLs"
      );
      assert.equal(
        await vaultCtx.vault.adapter.exists("note-1.md"),
        false,
        "Normal file deleted on remote must be deleted locally"
      );
      assert.equal(
        fs.existsSync(path.join(vaultCtx.dir, ".obsidian", "bookmarks.json")),
        true,
        "Branch 139 must preserve local .obsidian/bookmarks.json without pushing"
      );
    } finally {
      await dav.close();
    }
  });

  it("propagates onlyAllowPaths + ignorePaths parent/child rules end-to-end through syncer()", async () => {
    const dav = await startStrictWebdavServer();
    try {
      const webdavConfig: WebdavConfig = {
        ...structuredClone(DEFAULT_WEBDAV_CONFIG),
        address: dav.origin,
        depth: "manual_1",
        manualRecursive: true,
        remoteBaseDir: "FilterVault",
      };
      const settings = makeRealisticSettings({
        serviceType: "webdav",
        webdav: webdavConfig,
        ignorePaths: ["^projects/secret/$"],
        onlyAllowPaths: ["\\.md$"],
      });

      const clientA = makeTempVault("FilterVault");
      const dbA = createInMemoryInternalDBs();

      await clientA.vault.adapter.writeBinary(
        "projects/public/deep/guide.md",
        Buffer.from("# Public Guide\n", "utf8"),
        { mtime: 1770300000000, ctime: 1770300000000 }
      );
      await clientA.vault.adapter.writeBinary(
        "projects/public/deep/raw.bin",
        Buffer.from([1, 2, 3, 4]),
        { mtime: 1770300000000, ctime: 1770300000000 }
      );
      await clientA.vault.adapter.writeBinary(
        "projects/secret/classified.md",
        Buffer.from("# Top Secret\n", "utf8"),
        { mtime: 1770300000000, ctime: 1770300000000 }
      );

      assert.deepEqual(
        await runWebdavSync({
          vaultCtx: clientA,
          db: dbA,
          webdavConfig,
          settings,
          vaultName: "FilterVault",
        }),
        []
      );
      assert.equal(dav.stats.conflict409Count, 0);
      assert.equal(
        dav.nodes.has("/FilterVault/projects/public/deep/guide.md"),
        true,
        "Allowed deep .md file and its ancestor folders must sync"
      );
      assert.equal(
        dav.nodes.has("/FilterVault/projects/public/deep/raw.bin"),
        false,
        "Non-matching .bin sibling must be skipped by onlyAllowPaths"
      );
      assert.equal(
        dav.nodes.has("/FilterVault/projects/secret/classified.md"),
        false,
        "Explicitly ignored parent folder (^projects/secret/$) must block child .md even when onlyAllowPaths allows \\.md$"
      );
      assert.equal(dav.nodes.has("/FilterVault/projects/secret"), false);
    } finally {
      await dav.close();
    }
  });

  it("handles Smart Conflict Branch 302 (twoWayMerge on concurrent creation), .obsidian fallback to keep_newer, and missing-PRO rejection", async () => {
    const s3Srv = await startInstrumentedS3Server();
    try {
      const s3Config = s3Srv.makeS3Config();

      // 1. Verify smart_conflict without PRO entitlement is rejected cleanly (never silently bypassed)
      const unlicensedVault = makeTempVault("UnlicensedPro");
      const unlicensedErrs = await runS3Sync({
        vaultCtx: unlicensedVault,
        db: createInMemoryInternalDBs(),
        s3Config,
        settings: makeRealisticSettings({
          serviceType: "s3",
          s3: s3Config,
          conflictAction: "smart_conflict",
        }),
      });
      assert.equal(unlicensedErrs.length, 1);
      assert.match(unlicensedErrs[0].message, /smart conflict/i);

      // 2. Licensed smart_conflict with syncConfigDir=true and default protectModifyPercentage=50%
      const settings = makeRealisticSettings({
        serviceType: "s3",
        s3: s3Config,
        password: "smart-branch302-rclone-pass",
        encryptionMethod: "rclone-base64",
        conflictAction: "smart_conflict",
        syncConfigDir: true,
        pro: makeSmartConflictProConfig(),
      });

      const clientA = makeTempVault("Smart302Vault");
      const clientB = makeTempVault("Smart302Vault");
      const dbA = createInMemoryInternalDBs();
      const dbB = createInMemoryInternalDBs();

      // Seed 6 baseline notes via Client A -> Server -> Client B so protectModifyPercentage=50% is respected
      for (let i = 1; i <= 6; i++) {
        await clientA.vault.adapter.writeBinary(
          `base/doc-${i}.md`,
          Buffer.from(`Baseline ${i}\n`, "utf8"),
          { mtime: 1770400000000, ctime: 1770400000000 }
        );
      }
      fs.mkdirSync(path.join(clientA.dir, ".obsidian"), { recursive: true });
      fs.mkdirSync(path.join(clientB.dir, ".obsidian"), { recursive: true });
      await clientA.vault.adapter.writeBinary(
        ".obsidian/app.json",
        Buffer.from('{"theme":"moonstone"}', "utf8"),
        { mtime: 1770400000000, ctime: 1770400000000 }
      );

      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientA,
          db: dbA,
          s3Config,
          settings,
          vaultRandomID: "va",
        }),
        []
      );
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientB,
          db: dbB,
          s3Config,
          settings,
          vaultRandomID: "vb",
        }),
        []
      );

      // Concurrent creation of `plans/launch.md` on Client A and Client B (no prevSync / no origContent -> Branch 302 twoWayMerge!)
      // AND concurrent edit of `.obsidian/app.json` (inside configDir -> must fall back to keep_newer, NEVER merge markers!)
      await clientB.vault.adapter.writeBinary(
        "plans/launch.md",
        Buffer.from(
          "# Launch Plan\nRemote intro line\nShared milestone: GA\n",
          "utf8"
        ),
        { mtime: 1770410000000, ctime: 1770410000000 }
      );
      await clientB.vault.adapter.writeBinary(
        ".obsidian/app.json",
        Buffer.from('{"theme":"obsidian-dark","newer":true}', "utf8"),
        { mtime: 1770420000000, ctime: 1770400000000 }
      );
      // Client B pushes first
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientB,
          db: dbB,
          s3Config,
          settings,
          vaultRandomID: "vb",
        }),
        []
      );

      // Client A independently created `plans/launch.md` and edited `.obsidian/app.json` with older mtime
      await clientA.vault.adapter.writeBinary(
        "plans/launch.md",
        Buffer.from(
          "# Launch Plan\nLocal intro line\nShared milestone: GA\n",
          "utf8"
        ),
        { mtime: 1770415000000, ctime: 1770415000000 }
      );
      await clientA.vault.adapter.writeBinary(
        ".obsidian/app.json",
        Buffer.from('{"theme":"legacy-older"}', "utf8"),
        { mtime: 1770405000000, ctime: 1770400000000 }
      );

      // Client A syncs -> hits Branch 302 on `plans/launch.md` (twoWayMerge) and Branch 17 on `.obsidian/app.json` (keep_newer -> remote wins)
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientA,
          db: dbA,
          s3Config,
          settings,
          vaultRandomID: "va",
        }),
        []
      );

      const mergedLaunch = fs.readFileSync(
        clientA.toDiskPath("plans/launch.md"),
        "utf8"
      );
      assert.ok(mergedLaunch.includes("# Launch Plan"));
      assert.ok(mergedLaunch.includes("Local intro line"));
      assert.ok(mergedLaunch.includes("Remote intro line"));
      assert.ok(mergedLaunch.includes("`<<<<<<<`"));
      assert.ok(mergedLaunch.includes("Shared milestone: GA"));

      // `.obsidian/app.json` must remain valid JSON from the newer remote edit (zero conflict markers, zero .dup!)
      const syncedAppJson = fs.readFileSync(
        path.join(clientA.dir, ".obsidian", "app.json"),
        "utf8"
      );
      assert.deepEqual(JSON.parse(syncedAppJson), {
        theme: "obsidian-dark",
        newer: true,
      });
      assert.equal(
        fs.existsSync(path.join(clientA.dir, ".obsidian", "app.dup.json")),
        false
      );

      // Merge base must now be recorded in fileContentHistoryTbl, and Client B pulls the merged note cleanly
      const savedBase = await getFileContentHistoryByVaultAndProfile(
        dbA,
        "va",
        "default",
        { key: "plans/launch.md", keyRaw: "plans/launch.md", sizeRaw: 0 }
      );
      assert.ok(
        savedBase,
        "Branch 302 twoWayMerge must persist new merge base"
      );

      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientB,
          db: dbB,
          s3Config,
          settings,
          vaultRandomID: "vb",
        }),
        []
      );
      assert.equal(
        fs.readFileSync(clientB.toDiskPath("plans/launch.md"), "utf8"),
        mergedLaunch
      );
    } finally {
      await s3Srv.close();
    }
  });

  it("handles same-size different-content .dup conflicts across plaintext, rclone-base64, and openssl-base64 without .dup multiplication", async () => {
    const modes: Array<{ password: string; method: CipherMethodType }> = [
      { password: "", method: "unknown" },
      { password: "same-size-rclone-pass", method: "rclone-base64" },
      { password: "same-size-openssl-pass", method: "openssl-base64" },
    ];

    for (const mode of modes) {
      const s3Srv = await startInstrumentedS3Server();
      try {
        const s3Config = s3Srv.makeS3Config();
        const settings = makeRealisticSettings({
          serviceType: "s3",
          s3: s3Config,
          password: mode.password,
          encryptionMethod: mode.method,
          conflictAction: "smart_conflict",
          pro: makeSmartConflictProConfig(),
        });

        const clientA = makeTempVault("SameSizeDup");
        const clientB = makeTempVault("SameSizeDup");
        const dbA = createInMemoryInternalDBs();
        const dbB = createInMemoryInternalDBs();

        // 4 baseline files so 1 conflict = 20% < default 50% protectModifyPercentage
        for (const i of [1, 2, 3, 4]) {
          await clientA.vault.adapter.writeBinary(
            `keep-${i}.md`,
            Buffer.from(`Keep ${i}\n`, "utf8"),
            { mtime: 1770500000000, ctime: 1770500000000 }
          );
        }
        assert.deepEqual(
          await runS3Sync({
            vaultCtx: clientA,
            db: dbA,
            s3Config,
            settings,
            vaultRandomID: "va",
          }),
          []
        );
        assert.deepEqual(
          await runS3Sync({
            vaultCtx: clientB,
            db: dbB,
            s3Config,
            settings,
            vaultRandomID: "vb",
          }),
          []
        );

        // Both clients create `img/icon.bin` with the EXACT SAME byte length (32 bytes) but different bytes!
        const localBytes = Buffer.from(
          "LOCAL_EXACT_32_BYTES_PAYLOAD_AAA",
          "utf8"
        );
        const remoteBytes = Buffer.from(
          "REMOT_EXACT_32_BYTES_PAYLOAD_BBB",
          "utf8"
        );
        assert.equal(localBytes.byteLength, 32);
        assert.equal(remoteBytes.byteLength, 32);

        await clientB.vault.adapter.writeBinary("img/icon.bin", remoteBytes, {
          mtime: 1770510000000,
          ctime: 1770510000000,
        });
        assert.deepEqual(
          await runS3Sync({
            vaultCtx: clientB,
            db: dbB,
            s3Config,
            settings,
            vaultRandomID: "vb",
          }),
          []
        );

        await clientA.vault.adapter.writeBinary("img/icon.bin", localBytes, {
          mtime: 1770515000000,
          ctime: 1770515000000,
        });
        // Sync 1 on Client A -> tryDuplicateFileForSameSizes detects byte difference and spawns img/icon.dup.bin
        assert.deepEqual(
          await runS3Sync({
            vaultCtx: clientA,
            db: dbA,
            s3Config,
            settings,
            vaultRandomID: "va",
          }),
          []
        );

        assert.deepEqual(
          fs.readFileSync(clientA.toDiskPath("img/icon.bin")),
          remoteBytes
        );
        assert.deepEqual(
          fs.readFileSync(clientA.toDiskPath("img/icon.dup.bin")),
          localBytes
        );

        // Sync 2 on Client A without changes -> must be 100% equal (0 .dup.dup!)
        const putsBeforeSecond = s3Srv.getMetrics().putAttempts;
        assert.deepEqual(
          await runS3Sync({
            vaultCtx: clientA,
            db: dbA,
            s3Config,
            settings,
            vaultRandomID: "va",
          }),
          []
        );
        assert.equal(s3Srv.getMetrics().putAttempts, putsBeforeSecond);
        assert.equal(
          await clientA.vault.adapter.exists("img/icon.dup.dup.bin"),
          false
        );

        // Client B pulls `img/icon.dup.bin` so both vaults converge identically
        assert.deepEqual(
          await runS3Sync({
            vaultCtx: clientB,
            db: dbB,
            s3Config,
            settings,
            vaultRandomID: "vb",
          }),
          []
        );
        assert.deepEqual(
          fs.readFileSync(clientB.toDiskPath("img/icon.dup.bin")),
          localBytes
        );
      } finally {
        await s3Srv.close();
      }
    }
  });

  it("streams >= 15 MiB same-size smart_conflict files (both equal-content and differing-content) with 0 readBinary calls", async () => {
    const REAL_15_5_MIB = 15 * 1024 * 1024 + 512 * 1024; // 16,252,928 bytes (> real 15 MiB threshold)
    const bufA = makeDeterministicBuffer(REAL_15_5_MIB, 0x11223344);
    const bufB = makeDeterministicBuffer(REAL_15_5_MIB, 0x55667788);
    const hashA = sha256Hex(bufA);
    const hashB = sha256Hex(bufB);

    const s3Srv = await startInstrumentedS3Server();
    try {
      const s3Config = s3Srv.makeS3Config();
      const settings = makeRealisticSettings({
        serviceType: "s3",
        s3: s3Config,
        password: "large-samesize-rclone-pass",
        encryptionMethod: "rclone-base64",
        conflictAction: "smart_conflict",
        pro: makeSmartConflictProConfig(),
      });

      const clientA = makeTempVault("LargeSameSize");
      const clientB = makeTempVault("LargeSameSize");
      const dbA = createInMemoryInternalDBs();
      const dbB = createInMemoryInternalDBs();

      // Seed 4 baseline notes to keep default protectModifyPercentage=50% happy
      for (const i of [1, 2, 3, 4]) {
        await clientA.vault.adapter.writeBinary(
          `base-${i}.md`,
          Buffer.from(`Base ${i}\n`, "utf8"),
          { mtime: 1770600000000, ctime: 1770600000000 }
        );
      }
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientA,
          db: dbA,
          s3Config,
          settings,
          vaultRandomID: "va",
        }),
        []
      );
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientB,
          db: dbB,
          s3Config,
          settings,
          vaultRandomID: "vb",
        }),
        []
      );

      // Case 1: Both sides have identical 15.5 MiB binary with differing timestamps -> 0 uploads, 0 .dup, 0 readBinaryCalls!
      await clientB.vault.adapter.writeBinary("media/archive.bin", bufA, {
        mtime: 1770610000000,
        ctime: 1770610000000,
      });
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientB,
          db: dbB,
          s3Config,
          settings,
          vaultRandomID: "vb",
        }),
        []
      );

      await clientA.vault.adapter.writeBinary("media/archive.bin", bufA, {
        mtime: 1770620000000,
        ctime: 1770620000000,
      });
      clientA.adapterStats.readBinaryCalls = 0;
      const mpBeforeEqual = s3Srv.getMetrics().multipartUploadCount;

      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientA,
          db: dbA,
          s3Config,
          settings,
          vaultRandomID: "va",
        }),
        []
      );
      assert.equal(
        clientA.adapterStats.readBinaryCalls,
        0,
        "15.5 MiB same-size equal comparison must make 0 monolithic readBinary calls"
      );
      assert.equal(
        s3Srv.getMetrics().multipartUploadCount,
        mpBeforeEqual,
        "Identical 15.5 MiB conflict must not re-upload to S3"
      );
      assert.equal(
        await clientA.vault.adapter.exists("media/archive.dup.bin"),
        false
      );

      // Case 2: Both sides modify `media/archive.bin` to DIFFERENT 15.5 MiB payloads of exact same byte size!
      await clientB.vault.adapter.writeBinary("media/archive.bin", bufB, {
        mtime: 1770630000000,
        ctime: 1770610000000,
      });
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientB,
          db: dbB,
          s3Config,
          settings,
          vaultRandomID: "vb",
        }),
        []
      );

      // Mutate Client A's timestamp with bufA (still 15.5 MiB, different content from bufB)
      await clientA.vault.adapter.writeBinary("media/archive.bin", bufA, {
        mtime: 1770635000000,
        ctime: 1770610000000,
      });
      clientA.adapterStats.readBinaryCalls = 0;
      const mpBeforeDiff = s3Srv.getMetrics().multipartUploadCount;

      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientA,
          db: dbA,
          s3Config,
          settings,
          vaultRandomID: "va",
        }),
        []
      );
      assert.equal(
        clientA.adapterStats.readBinaryCalls,
        0,
        "15.5 MiB same-size differing conflict must stream comparison, upload, and download with 0 readBinary calls"
      );
      assert.equal(
        s3Srv.getMetrics().multipartUploadCount,
        mpBeforeDiff + 1,
        "Local 15.5 MiB .dup must upload via S3 Multipart streaming"
      );
      assert.equal(
        sha256Hex(fs.readFileSync(clientA.toDiskPath("media/archive.bin"))),
        hashB
      );
      assert.equal(
        sha256Hex(fs.readFileSync(clientA.toDiskPath("media/archive.dup.bin"))),
        hashA
      );
    } finally {
      await s3Srv.close();
    }
  });

  it("Covers keep_larger (Branches 13/14/18/19), skipSizeLargerThan (Branches 36/37 & modified oversize errors), and dry-run mode", async () => {
    const s3Srv = await startInstrumentedS3Server();
    try {
      const s3Config = s3Srv.makeS3Config();

      // --- Part A: conflictAction = "keep_larger" ---
      const largerSettings = makeRealisticSettings({
        serviceType: "s3",
        s3: s3Config,
        conflictAction: "keep_larger",
      });
      const clientA = makeTempVault("LargerVault");
      const clientB = makeTempVault("LargerVault");
      const dbA = createInMemoryInternalDBs();
      const dbB = createInMemoryInternalDBs();

      for (let i = 1; i <= 6; i++) {
        await clientA.vault.adapter.writeBinary(
          `seed-${i}.md`,
          Buffer.from(`Seed ${i}\n`, "utf8"),
          { mtime: 1770700000000, ctime: 1770700000000 }
        );
      }
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientA,
          db: dbA,
          s3Config,
          settings: largerSettings,
          vaultRandomID: "va",
        }),
        []
      );
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientB,
          db: dbB,
          s3Config,
          settings: largerSettings,
          vaultRandomID: "vb",
        }),
        []
      );

      // Branch 13/14 (conflict_created):
      // - `created-local-bigger.md`: Local is OLDER in mtime, but LARGER in bytes -> Local MUST win (Branch 13)
      // - `created-remote-bigger.md`: Remote is OLDER in mtime, but LARGER in bytes -> Remote MUST win (Branch 14)
      // Branch 18/19 (conflict_modified):
      // - `seed-1.md`: Local is OLDER, LARGER -> Local wins (Branch 18)
      // - `seed-2.md`: Remote is OLDER, LARGER -> Remote wins (Branch 19)
      await clientB.vault.adapter.writeBinary(
        "created-local-bigger.md",
        Buffer.from("short newer remote", "utf8"),
        { mtime: 1770750000000, ctime: 1770750000000 }
      );
      await clientB.vault.adapter.writeBinary(
        "created-remote-bigger.md",
        Buffer.from(
          "much larger older remote payload wins keep_larger!",
          "utf8"
        ),
        { mtime: 1770710000000, ctime: 1770710000000 }
      );
      await clientB.vault.adapter.writeBinary(
        "seed-1.md",
        Buffer.from("tiny newer remote", "utf8"),
        { mtime: 1770750000000, ctime: 1770700000000 }
      );
      await clientB.vault.adapter.writeBinary(
        "seed-2.md",
        Buffer.from(
          "very large older remote edit on seed-2 wins keep_larger!",
          "utf8"
        ),
        { mtime: 1770710000000, ctime: 1770700000000 }
      );
      // Note: 2 modified out of 8 total files on B = 25% < 50%
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientB,
          db: dbB,
          s3Config,
          settings: largerSettings,
          vaultRandomID: "vb",
        }),
        []
      );

      await clientA.vault.adapter.writeBinary(
        "created-local-bigger.md",
        Buffer.from(
          "much larger older local payload wins keep_larger!",
          "utf8"
        ),
        { mtime: 1770710000000, ctime: 1770710000000 }
      );
      await clientA.vault.adapter.writeBinary(
        "created-remote-bigger.md",
        Buffer.from("short newer local", "utf8"),
        { mtime: 1770750000000, ctime: 1770750000000 }
      );
      await clientA.vault.adapter.writeBinary(
        "seed-1.md",
        Buffer.from(
          "very large older local edit on seed-1 wins keep_larger!",
          "utf8"
        ),
        { mtime: 1770710000000, ctime: 1770700000000 }
      );
      await clientA.vault.adapter.writeBinary(
        "seed-2.md",
        Buffer.from("tiny newer local", "utf8"),
        { mtime: 1770750000000, ctime: 1770700000000 }
      );
      // Note: 4 conflicts out of 8 files = 50% -> add 2 new files so 4/10 = 40% < 50% default!
      await clientA.vault.adapter.writeBinary(
        "extra-1.md",
        Buffer.from("extra 1", "utf8"),
        { mtime: 1770710000000, ctime: 1770710000000 }
      );
      await clientA.vault.adapter.writeBinary(
        "extra-2.md",
        Buffer.from("extra 2", "utf8"),
        { mtime: 1770710000000, ctime: 1770710000000 }
      );

      // --- Part B: Dry-Run check right before executing! ---
      const putsBeforeDry = s3Srv.getMetrics().putAttempts;
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientA,
          db: dbA,
          s3Config,
          settings: largerSettings,
          vaultRandomID: "va",
          triggerSource: "dry",
        }),
        []
      );
      assert.equal(
        s3Srv.getMetrics().putAttempts,
        putsBeforeDry,
        "Dry-run must make 0 remote writes"
      );
      assert.equal(
        fs.readFileSync(clientA.toDiskPath("seed-2.md"), "utf8"),
        "tiny newer local",
        "Dry-run must make 0 local disk writes"
      );
      const planKeys = await dbA.syncPlansTbl.keys();
      assert.ok(
        planKeys.length >= 1,
        "Dry-run must persist generated sync plan"
      );

      // Now execute real sync for keep_larger
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientA,
          db: dbA,
          s3Config,
          settings: largerSettings,
          vaultRandomID: "va",
        }),
        []
      );
      assert.equal(
        fs.readFileSync(clientA.toDiskPath("created-local-bigger.md"), "utf8"),
        "much larger older local payload wins keep_larger!"
      );
      assert.equal(
        fs.readFileSync(clientA.toDiskPath("created-remote-bigger.md"), "utf8"),
        "much larger older remote payload wins keep_larger!"
      );
      assert.equal(
        fs.readFileSync(clientA.toDiskPath("seed-1.md"), "utf8"),
        "very large older local edit on seed-1 wins keep_larger!"
      );
      assert.equal(
        fs.readFileSync(clientA.toDiskPath("seed-2.md"), "utf8"),
        "very large older remote edit on seed-2 wins keep_larger!"
      );

      // --- Part C: skipSizeLargerThan (Branches 36 & 37 + oversize modification error) ---
      const sizeCapSettings = makeRealisticSettings({
        serviceType: "s3",
        s3: s3Config,
        skipSizeLargerThan: 1024, // 1 KiB cap
      });
      await clientA.vault.adapter.writeBinary(
        "too-big-local.bin",
        Buffer.alloc(2048, 0x41),
        { mtime: 1770760000000, ctime: 1770760000000 }
      );
      s3Srv.s3Objects.set("too-big-remote.bin", {
        body: Buffer.alloc(2048, 0x42),
        mtimeSec: 1770760000,
        meta: { mtime: "1770760000" },
      });

      assert.deepEqual(
        await runS3Sync({
          vaultCtx: clientA,
          db: dbA,
          s3Config,
          settings: sizeCapSettings,
          vaultRandomID: "va",
        }),
        []
      );
      assert.equal(
        s3Srv.s3Objects.has("too-big-local.bin"),
        false,
        "Branch 37 must skip uploading new local file exceeding skipSizeLargerThan"
      );
      assert.equal(
        await clientA.vault.adapter.exists("too-big-remote.bin"),
        false,
        "Branch 36 must skip downloading new remote file exceeding skipSizeLargerThan"
      );
      const prevRecords = await getAllPrevSyncRecordsByVaultAndProfile(
        dbA,
        "va",
        "default"
      );
      assert.equal(
        prevRecords.some(
          (r) => r.key === "too-big-local.bin" || r.key === "too-big-remote.bin"
        ),
        false,
        "Skipped oversized creations must never be recorded in prevSync"
      );

      // Modifying an ALREADY synced file (`seed-3.md`) to exceed skipSizeLargerThan must throw Branch 10 error
      await clientA.vault.adapter.writeBinary(
        "seed-3.md",
        Buffer.alloc(2048, 0x43),
        { mtime: 1770770000000, ctime: 1770700000000 }
      );
      const oversizeModErrs = await runS3Sync({
        vaultCtx: clientA,
        db: dbA,
        s3Config,
        settings: sizeCapSettings,
        vaultRandomID: "va",
      });
      assert.equal(oversizeModErrs.length, 1);
      assert.match(oversizeModErrs[0].message, /branch 10.*larger than 1024/);
    } finally {
      await s3Srv.close();
    }
  });

  it("throttles concurrency to 1 on mobile when transferring >= 15 MiB files (vs parallel on desktop) and aborts batch after >= 3 errors", async () => {
    const REAL_15_MIB = 15 * 1024 * 1024;
    const largePayload = makeDeterministicBuffer(REAL_15_MIB, 0xabcdef01);

    // 1. Mobile concurrency throttling check (DEFAULT_SETTINGS.concurrency === 5)
    const mobileSrv = await startInstrumentedS3Server({ delayTransferMs: 25 });
    try {
      const s3Config = mobileSrv.makeS3Config({ partsConcurrency: 1 });
      const settings = makeRealisticSettings({
        serviceType: "s3",
        s3: s3Config,
      });
      assert.equal(settings.concurrency, 5);

      const mobileVault = makeTempVault("MobileThrottle");
      for (let i = 1; i <= 5; i++) {
        await mobileVault.vault.adapter.writeBinary(
          `small-${i}.md`,
          Buffer.from(`Small ${i}\n`, "utf8"),
          { mtime: 1770800000000, ctime: 1770800000000 }
        );
      }
      await mobileVault.vault.adapter.writeBinary("big.bin", largePayload, {
        mtime: 1770800000000,
        ctime: 1770800000000,
      });

      mobileSrv.resetMaxConcurrency();
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: mobileVault,
          db: createInMemoryInternalDBs(),
          s3Config,
          settings,
          isMobile: true,
        }),
        []
      );
      assert.equal(
        mobileSrv.getMetrics().maxConcurrentTransfers,
        1,
        "Mobile transfer batch containing >= 15 MiB file must strictly throttle in-flight file concurrency to 1"
      );
    } finally {
      await mobileSrv.close();
    }

    // Compare against Desktop (`isMobile: false`) with identical settings -> runs concurrently (> 1)
    const desktopSrv = await startInstrumentedS3Server({ delayTransferMs: 25 });
    try {
      const s3Config = desktopSrv.makeS3Config({ partsConcurrency: 1 });
      const settings = makeRealisticSettings({
        serviceType: "s3",
        s3: s3Config,
      });
      const desktopVault = makeTempVault("DesktopParallel");
      for (let i = 1; i <= 5; i++) {
        await desktopVault.vault.adapter.writeBinary(
          `small-${i}.md`,
          Buffer.from(`Small ${i}\n`, "utf8"),
          { mtime: 1770800000000, ctime: 1770800000000 }
        );
      }
      await desktopVault.vault.adapter.writeBinary("big.bin", largePayload, {
        mtime: 1770800000000,
        ctime: 1770800000000,
      });

      desktopSrv.resetMaxConcurrency();
      assert.deepEqual(
        await runS3Sync({
          vaultCtx: desktopVault,
          db: createInMemoryInternalDBs(),
          s3Config,
          settings,
          isMobile: false,
        }),
        []
      );
      assert.ok(
        desktopSrv.getMetrics().maxConcurrentTransfers > 1,
        `Desktop should execute parallel transfers (>1), got ${desktopSrv.getMetrics().maxConcurrentTransfers}`
      );
    } finally {
      await desktopSrv.close();
    }

    // 2. PQueue >= 3 errors early-stop circuit breaker (`AggregateError`)
    const errSrv = await startInstrumentedS3Server({
      failPutPredicate: () => true,
    });
    try {
      const s3Config = errSrv.makeS3Config();
      const settings = makeRealisticSettings({
        serviceType: "s3",
        s3: s3Config,
        concurrency: 1, // deterministic sequential queue so task 4..10 are cleared right after error #3
      });
      const errVault = makeTempVault("CircuitBreakerVault");
      for (let i = 1; i <= 10; i++) {
        await errVault.vault.adapter.writeBinary(
          `fail-${i}.md`,
          Buffer.from(`Payload ${i}\n`, "utf8"),
          { mtime: 1770810000000, ctime: 1770810000000 }
        );
      }

      const errs = await runS3Sync({
        vaultCtx: errVault,
        db: createInMemoryInternalDBs(),
        s3Config,
        settings,
      });
      assert.equal(errs.length, 1);
      assert.match(
        errs[0].message,
        /too many errors, stop the remaining tasks/
      );
      assert.ok(
        errSrv.getMetrics().uniquePutKeyCount <= 4,
        `Queue must abort remaining queued tasks after 3 failures instead of attempting all 10 files (uniqueKeys=${errSrv.getMetrics().uniquePutKeyCount})`
      );
    } finally {
      await errSrv.close();
    }
  });
});

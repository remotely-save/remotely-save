import {
  createDiskBackedObsidianVault,
  createInMemoryInternalDBs,
  obsidianMockModule,
} from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

import type {
  ConflictActionType,
  Entity,
  RemotelySavePluginSettings,
} from "../../src/baseTypes";
import { copyFile } from "../../src/copyLogic";
import { FakeFs } from "../../src/fsAll";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
import { DEFAULT_SETTINGS } from "../../src/main";
import { DEFAULT_KOOFR_CONFIG, FakeFsKoofr } from "../src/fsKoofr";
import { syncer } from "../src/sync";

interface MockKoofrEntry {
  type: "dir" | "file";
  modified: number;
  content: Buffer;
}

interface RecordedKoofrRequest {
  method: string;
  pathname: string;
  search: string;
  headers: http.IncomingHttpHeaders;
  bodyLength: number;
}

function startMockKoofrServer(options?: {
  emptyListRecursive?: boolean;
  emptyFileGetStatus?: 200 | 204;
  placesErrorStatus?: number;
  rootListErrorStatus?: number;
}) {
  const store = new Map<string, MockKoofrEntry>();
  store.set("/", {
    type: "dir",
    modified: 1700000000000,
    content: Buffer.alloc(0),
  });
  const requests: RecordedKoofrRequest[] = [];

  const normPath = (raw: string) => {
    let clean = raw.trim();
    if (!clean.startsWith("/")) {
      clean = `/${clean}`;
    }
    if (clean.length > 1 && clean.endsWith("/")) {
      clean = clean.slice(0, -1);
    }
    return clean;
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = Buffer.concat(chunks);
    const url = new URL(req.url || "/", "http://127.0.0.1");

    requests.push({
      method: req.method || "GET",
      pathname: url.pathname,
      search: url.search,
      headers: req.headers,
      bodyLength: body.byteLength,
    });

    if (req.method === "GET" && url.pathname === "/api/v2.1/places") {
      if (options?.placesErrorStatus !== undefined) {
        const errJson = JSON.stringify({
          error: { code: "AuthFailed", message: "Invalid token" },
        });
        res.writeHead(options.placesErrorStatus, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(errJson)),
        });
        res.end(errJson);
        return;
      }
      const json = JSON.stringify({
        places: [{ id: "mount-primary", isPrimary: true }],
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(json)),
      });
      res.end(json);
      return;
    }

    if (
      req.method === "GET" &&
      url.pathname === "/api/v2.1/mounts/mount-primary/files/list"
    ) {
      if (
        options?.rootListErrorStatus !== undefined &&
        normPath(url.searchParams.get("path") || "/") === "/"
      ) {
        const errJson = JSON.stringify({
          error: { code: "ServerError", message: "Upstream unavailable" },
        });
        res.writeHead(options.rootListErrorStatus, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(errJson)),
        });
        res.end(errJson);
        return;
      }
      const dirPath = normPath(url.searchParams.get("path") || "/");
      const files: Array<{
        name: string;
        type: "dir" | "file";
        modified: number;
        size: number;
        hash: string;
      }> = [];
      const prefix = dirPath === "/" ? "/" : `${dirPath}/`;
      for (const [k, v] of store.entries()) {
        if (k === dirPath || !k.startsWith(prefix)) {
          continue;
        }
        const rest = k.slice(prefix.length);
        if (rest.includes("/")) {
          continue;
        }
        files.push({
          name: rest,
          type: v.type,
          modified: v.modified,
          size: v.type === "dir" ? 0 : v.content.byteLength,
          hash:
            v.type === "dir"
              ? ""
              : crypto.createHash("md5").update(v.content).digest("hex"),
        });
      }
      const json = JSON.stringify({ files });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(json)),
      });
      res.end(json);
      return;
    }

    if (
      req.method === "POST" &&
      url.pathname === "/api/v2.1/mounts/mount-primary/files/folder"
    ) {
      const parentPath = normPath(url.searchParams.get("path") || "/");
      const payload = JSON.parse(body.toString("utf8")) as { name: string };
      const fullPath =
        parentPath === "/"
          ? `/${payload.name}`
          : `${parentPath}/${payload.name}`;
      store.set(fullPath, {
        type: "dir",
        modified: Date.now(),
        content: Buffer.alloc(0),
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": "0",
      });
      res.end();
      return;
    }

    if (
      req.method === "GET" &&
      url.pathname ===
        "/content/api/v2.1/mounts/mount-primary/files/listrecursive"
    ) {
      if (options?.emptyListRecursive) {
        res.writeHead(200, {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Content-Length": "0",
        });
        res.end();
        return;
      }

      const basePath = normPath(url.searchParams.get("path") || "/");
      const baseEntry = store.get(basePath);
      if (!baseEntry) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NotFound" } }));
        return;
      }

      const lines: string[] = [
        JSON.stringify({
          type: "file",
          path: "/",
          file: {
            name: "",
            type: "dir",
            modified: baseEntry.modified,
            size: 0,
            hash: "",
          },
        }),
      ];
      const prefix = basePath === "/" ? "/" : `${basePath}/`;
      for (const [k, v] of [...store.entries()].sort((a, b) =>
        a[0].localeCompare(b[0])
      )) {
        if (!k.startsWith(prefix)) {
          continue;
        }
        const rel = `/${k.slice(prefix.length)}`;
        const name = k.split("/").pop()!;
        lines.push(
          JSON.stringify({
            type: "file",
            path: rel,
            file: {
              name,
              type: v.type,
              modified: v.modified,
              size: v.type === "dir" ? 0 : v.content.byteLength,
              hash:
                v.type === "dir"
                  ? ""
                  : crypto.createHash("md5").update(v.content).digest("hex"),
            },
          })
        );
      }
      // Include trailing blank lines to verify NDJSON parser resilience
      const ndjson = `${lines.join("\n")}\n\n`;
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(ndjson)),
      });
      res.end(ndjson);
      return;
    }

    if (
      req.method === "GET" &&
      url.pathname === "/api/v2.1/mounts/mount-primary/files/info"
    ) {
      const targetPath = normPath(url.searchParams.get("path") || "/");
      const entry = store.get(targetPath);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NotFound" } }));
        return;
      }
      const json = JSON.stringify({
        name: targetPath.split("/").pop() || "",
        type: entry.type,
        modified: entry.modified,
        size: entry.type === "dir" ? 0 : entry.content.byteLength,
        hash:
          entry.type === "dir"
            ? ""
            : crypto.createHash("md5").update(entry.content).digest("hex"),
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(json)),
      });
      res.end(json);
      return;
    }

    if (
      req.method === "POST" &&
      url.pathname === "/content/api/v2.1/mounts/mount-primary/files/put"
    ) {
      const parentPath = normPath(url.searchParams.get("path") || "/");
      const filename = url.searchParams.get("filename") || "";
      const modified = Number(url.searchParams.get("modified") || Date.now());
      const fullPath =
        parentPath === "/" ? `/${filename}` : `${parentPath}/${filename}`;
      store.set(fullPath, {
        type: "file",
        modified,
        content: body,
      });
      const json = JSON.stringify({
        name: filename,
        type: "file",
        modified,
        size: body.byteLength,
        hash: crypto.createHash("md5").update(body).digest("hex"),
      });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(json)),
      });
      res.end(json);
      return;
    }

    if (
      req.method === "GET" &&
      url.pathname === "/content/api/v2.1/mounts/mount-primary/files/get"
    ) {
      const targetPath = normPath(url.searchParams.get("path") || "/");
      const entry = store.get(targetPath);
      if (!entry || entry.type !== "file") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NotFound" } }));
        return;
      }
      if (
        entry.content.byteLength === 0 &&
        options?.emptyFileGetStatus === 204
      ) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(entry.content.byteLength),
      });
      res.end(entry.content);
      return;
    }

    if (
      req.method === "DELETE" &&
      url.pathname === "/api/v2.1/mounts/mount-primary/files/remove"
    ) {
      const targetPath = normPath(url.searchParams.get("path") || "/");
      for (const k of [...store.keys()]) {
        if (k === targetPath || k.startsWith(`${targetPath}/`)) {
          store.delete(k);
        }
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": "0",
      });
      res.end();
      return;
    }

    res.writeHead(404);
    res.end(`Unhandled ${req.method} ${url.pathname}`);
  });

  return new Promise<{
    origin: string;
    store: Map<string, MockKoofrEntry>;
    requests: RecordedKoofrRequest[];
    close: () => Promise<void>;
  }>((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind mock Koofr server"));
        return;
      }
      resolve({
        origin: `http://127.0.0.1:${addr.port}`,
        store,
        requests,
        close: () =>
          new Promise<void>((res) => {
            server.close(() => res());
          }),
      });
    });
  });
}

function makeKoofrSettings(
  origin: string,
  overrides?: {
    password?: string;
    encryptionMethod?: "rclone-base64" | "openssl-base64";
    conflictAction?: ConflictActionType;
  }
): RemotelySavePluginSettings {
  const enableAtTimeMs = Date.now();
  const expireAtTimeMs = enableAtTimeMs + 86_400_000 * 30;
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    serviceType: "koofr",
    koofr: {
      ...structuredClone(DEFAULT_KOOFR_CONFIG),
      api: origin,
      accessToken: "koofr-test-access-token",
      refreshToken: "koofr-test-refresh-token",
      accessTokenExpiresAtTimeMs: Date.now() + 3_600_000,
      remoteBaseDir: "TestVault",
    },
    pro: {
      ...structuredClone(DEFAULT_SETTINGS.pro!),
      refreshToken: "pro-refresh-token",
      accessToken: "pro-access-token",
      accessTokenExpiresAtTimeMs: Date.now() + 3_600_000,
      enabledProFeatures: [
        { featureName: "feature-koofr", enableAtTimeMs, expireAtTimeMs },
        {
          featureName: "feature-smart_conflict",
          enableAtTimeMs,
          expireAtTimeMs,
        },
      ],
    },
    password: overrides?.password ?? "",
    encryptionMethod: overrides?.encryptionMethod ?? "rclone-base64",
    conflictAction: overrides?.conflictAction ?? "keep_newer",
    agreeToUseSyncV3: true,
    protectModifyPercentage: 100,
    enableStatusBarInfo: false,
    syncConfigDir: false,
    syncBookmarks: false,
  };
}

async function runKoofrSync(
  vaultRoot: string,
  vaultRandomID: string,
  settings: RemotelySavePluginSettings,
  db = createInMemoryInternalDBs()
) {
  const diskVault = createDiskBackedObsidianVault(vaultRoot, "TestVault");
  const fsLocal = new FakeFsLocal(
    diskVault.vault as never,
    false,
    false,
    ".obsidian",
    "remotely-save",
    undefined,
    "obsidian",
    diskVault.fileManager as never
  );
  const fsRemote = new FakeFsKoofr(
    settings.koofr!,
    "TestVault",
    async () => {}
  );
  const fsEncrypt = new FakeFsEncrypt(
    fsRemote,
    settings.password ?? "",
    settings.encryptionMethod ?? "rclone-base64"
  );
  let capturedError: Error | undefined;
  try {
    await syncer(
      fsLocal,
      fsRemote,
      fsEncrypt,
      undefined,
      db as never,
      "manual",
      "koofr-default",
      vaultRandomID,
      ".obsidian",
      settings,
      "0.5.27",
      async () => {},
      () => "protect error",
      () => {},
      undefined,
      (_source, err) => {
        capturedError = err;
      }
    );
  } finally {
    await fsEncrypt.closeResources();
  }
  if (capturedError !== undefined) {
    throw capturedError;
  }
  return { db, diskVault };
}

describe("Koofr 0-byte empty note sync & openapi-fetch empty-body handling (#1132)", function () {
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

  it("uploads and pulls 0-byte empty notes alongside non-empty notes in plaintext mode without Buffer.from({}) crash", async () => {
    const srv = await startMockKoofrServer();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "koofr-1132-plain-"));
    try {
      const settings = makeKoofrSettings(srv.origin);
      const vaultA = path.join(tmpDir, "vaultA");
      const vaultB = path.join(tmpDir, "vaultB");

      fs.mkdirSync(path.join(vaultA, "Folder1/Folder2"), { recursive: true });
      fs.writeFileSync(
        path.join(vaultA, "Folder1/Folder2/NameOfEmptyNote.md"),
        Buffer.alloc(0)
      );
      fs.writeFileSync(
        path.join(vaultA, "Folder1/RegularNote.md"),
        "Hello Koofr",
        "utf8"
      );

      await runKoofrSync(vaultA, "vault-a", settings);

      const putRequests = srv.requests.filter(
        (r) =>
          r.method === "POST" &&
          r.pathname === "/content/api/v2.1/mounts/mount-primary/files/put"
      );
      assert.equal(putRequests.length, 2);
      for (const req of putRequests) {
        assert.equal(req.headers["content-type"], "application/octet-stream");
      }
      const emptyPut = putRequests.find((r) =>
        r.search.includes("NameOfEmptyNote.md")
      );
      assert.ok(emptyPut, "Expected PUT request for NameOfEmptyNote.md");
      assert.equal(emptyPut.bodyLength, 0);

      await runKoofrSync(vaultB, "vault-b", settings);

      const pulledEmptyPath = path.join(
        vaultB,
        "Folder1/Folder2/NameOfEmptyNote.md"
      );
      assert.equal(fs.existsSync(pulledEmptyPath), true);
      assert.equal(fs.statSync(pulledEmptyPath).size, 0);
      assert.equal(
        fs.readFileSync(path.join(vaultB, "Folder1/RegularNote.md"), "utf8"),
        "Hello Koofr"
      );
    } finally {
      await srv.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles keep_newer, keep_larger, and smart_conflict (markdown merge & non-markdown duplicate fallback) when both local and Koofr hold 0-byte files", async () => {
    for (const conflictAction of [
      "keep_newer",
      "keep_larger",
      "smart_conflict",
    ] as const) {
      const srv = await startMockKoofrServer();
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), `koofr-1132-${conflictAction}-`)
      );
      try {
        const settings = makeKoofrSettings(srv.origin, { conflictAction });
        const vaultA = path.join(tmpDir, "vaultA");
        const vaultB = path.join(tmpDir, "vaultB");

        fs.mkdirSync(path.join(vaultA, "Folder1/Folder2"), { recursive: true });
        fs.writeFileSync(
          path.join(vaultA, "Folder1/Folder2/NameOfEmptyNote.md"),
          Buffer.alloc(0)
        );
        fs.writeFileSync(
          path.join(vaultA, "Folder1/Folder2/EmptyAttachment.bin"),
          Buffer.alloc(0)
        );
        await runKoofrSync(vaultA, "vault-a", settings);

        // Pre-populate Vault B with older 0-byte files at the same paths without prevSync
        fs.mkdirSync(path.join(vaultB, "Folder1/Folder2"), { recursive: true });
        const localEmptyMd = path.join(
          vaultB,
          "Folder1/Folder2/NameOfEmptyNote.md"
        );
        const localEmptyBin = path.join(
          vaultB,
          "Folder1/Folder2/EmptyAttachment.bin"
        );
        fs.writeFileSync(localEmptyMd, Buffer.alloc(0));
        fs.writeFileSync(localEmptyBin, Buffer.alloc(0));
        const olderSec = (Date.now() - 60_000) / 1000;
        fs.utimesSync(localEmptyMd, olderSec, olderSec);
        fs.utimesSync(localEmptyBin, olderSec, olderSec);

        await runKoofrSync(vaultB, "vault-b", settings);

        assert.equal(fs.existsSync(localEmptyMd), true);
        assert.equal(fs.statSync(localEmptyMd).size, 0);
        assert.equal(fs.existsSync(localEmptyBin), true);
        assert.equal(fs.statSync(localEmptyBin).size, 0);
        // Identical 0-byte files under smart_conflict non-markdown tryDuplicateFileForSameSizes must not produce spurious .dup copies
        assert.equal(
          fs.existsSync(
            path.join(vaultB, "Folder1/Folder2/EmptyAttachment.dup.bin")
          ),
          false,
          `Unexpected .dup.bin created for identical 0-byte file under ${conflictAction}`
        );
      } finally {
        await srv.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it("round-trips 0-byte empty notes and empty folders under rclone-base64 and openssl-base64 encryption", async () => {
    for (const encryptionMethod of [
      "rclone-base64",
      "openssl-base64",
    ] as const) {
      const srv = await startMockKoofrServer();
      const tmpDir = fs.mkdtempSync(
        path.join(os.tmpdir(), `koofr-1132-${encryptionMethod}-`)
      );
      try {
        const settings = makeKoofrSettings(srv.origin, {
          password: "koofr-e2ee-password",
          encryptionMethod,
        });
        const vaultA = path.join(tmpDir, "vaultA");
        const vaultB = path.join(tmpDir, "vaultB");

        fs.mkdirSync(path.join(vaultA, "Folder1/Folder2"), { recursive: true });
        fs.mkdirSync(path.join(vaultA, "EmptyOnlyFolder"), { recursive: true });
        fs.writeFileSync(
          path.join(vaultA, "Folder1/Folder2/NameOfEmptyNote.md"),
          Buffer.alloc(0)
        );

        await runKoofrSync(vaultA, "vault-a", settings);
        await runKoofrSync(vaultB, "vault-b", settings);

        const pulledEmpty = path.join(
          vaultB,
          "Folder1/Folder2/NameOfEmptyNote.md"
        );
        assert.equal(fs.existsSync(pulledEmpty), true);
        assert.equal(fs.statSync(pulledEmpty).size, 0);
        assert.equal(fs.existsSync(path.join(vaultB, "EmptyOnlyFolder")), true);
      } finally {
        await srv.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  });

  it("handles HTTP 204 empty file responses, empty listrecursive responses, and _init() upstream errors cleanly", async () => {
    // 1. 204 No Content on files/get + Content-Length: 0 on listrecursive
    const srv204 = await startMockKoofrServer({
      emptyListRecursive: true,
      emptyFileGetStatus: 204,
    });
    try {
      const koofrConfig = {
        ...structuredClone(DEFAULT_KOOFR_CONFIG),
        api: srv204.origin,
        accessToken: "token",
        refreshToken: "refresh",
        accessTokenExpiresAtTimeMs: Date.now() + 3_600_000,
        remoteBaseDir: "TestVault",
      };
      const fsKoofr = new FakeFsKoofr(koofrConfig, "TestVault", async () => {});
      const walked = await fsKoofr.walk();
      assert.deepEqual(walked, []);

      await fsKoofr.writeFile(
        "empty.md",
        new ArrayBuffer(0),
        1700000000000,
        1700000000000
      );
      const buf = await fsKoofr.readFile("empty.md");
      assert.equal(buf instanceof ArrayBuffer, true);
      assert.equal(buf.byteLength, 0);
    } finally {
      await srv204.close();
    }

    // 2. _init() error on /api/v2.1/places does not throw TypeError reading [0].id
    const srvPlacesErr = await startMockKoofrServer({ placesErrorStatus: 401 });
    try {
      const fsKoofr = new FakeFsKoofr(
        {
          ...structuredClone(DEFAULT_KOOFR_CONFIG),
          api: srvPlacesErr.origin,
          accessToken: "bad-token",
          refreshToken: "refresh",
          accessTokenExpiresAtTimeMs: Date.now() + 3_600_000,
          remoteBaseDir: "TestVault",
        },
        "TestVault",
        async () => {}
      );
      await assert.rejects(fsKoofr.walk(), /AuthFailed/);
    } finally {
      await srvPlacesErr.close();
    }

    // 3. _init() error on /files/list does not fall through to POST /files/folder
    const srvListErr = await startMockKoofrServer({ rootListErrorStatus: 503 });
    try {
      const fsKoofr = new FakeFsKoofr(
        {
          ...structuredClone(DEFAULT_KOOFR_CONFIG),
          api: srvListErr.origin,
          accessToken: "token",
          refreshToken: "refresh",
          accessTokenExpiresAtTimeMs: Date.now() + 3_600_000,
          remoteBaseDir: "TestVault",
        },
        "TestVault",
        async () => {}
      );
      await assert.rejects(fsKoofr.walk(), /ServerError/);
      assert.equal(
        srvListErr.requests.some((r) => r.pathname.endsWith("/files/folder")),
        false,
        "Must not attempt to create vault folder when root /files/list fails"
      );
    } finally {
      await srvListErr.close();
    }
  });

  it("rejects non-ArrayBuffer readFile() payloads in copyFile() even when stat().size is 0", async () => {
    class BrokenZeroByteFs extends FakeFs {
      kind = "broken-remote";
      writeCalled = false;
      async walk(): Promise<Entity[]> {
        return [];
      }
      async walkPartial(): Promise<Entity[]> {
        return [];
      }
      async stat(key: string): Promise<Entity> {
        return {
          key,
          keyRaw: key,
          size: 0,
          sizeRaw: 0,
          mtimeCli: 1700000000000,
          mtimeSvr: 1700000000000,
        };
      }
      async mkdir(): Promise<Entity> {
        throw new Error("not implemented");
      }
      async writeFile(key: string): Promise<Entity> {
        this.writeCalled = true;
        return await this.stat(key);
      }
      async readFile(): Promise<ArrayBuffer> {
        return {} as unknown as ArrayBuffer;
      }
      async rename(): Promise<void> {}
      async rm(): Promise<void> {}
      async checkConnect(): Promise<boolean> {
        return true;
      }
      async getUserDisplayName(): Promise<string> {
        return "broken";
      }
      async revokeAuth(): Promise<void> {}
      allowEmptyFile(): boolean {
        return true;
      }
    }

    const src = new BrokenZeroByteFs();
    const dst = new BrokenZeroByteFs();
    await assert.rejects(
      copyFile("empty.md", src, dst),
      /did not return an ArrayBuffer/
    );
    assert.equal(
      dst.writeCalled,
      false,
      "Destination writeFile() must never be invoked with a non-ArrayBuffer payload"
    );
  });
});

import { strict as assert } from "assert";
import { spawn } from "child_process";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

function xmlEscape(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function readReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Local Cloudflare R2-compatible S3 server (including R2's omission of Content-Length on HEAD).
 */
async function startLocalR2Server() {
  const buckets = new Map();
  const getBucket = (b) => {
    if (!buckets.has(b)) buckets.set(b, new Map());
    return buckets.get(b);
  };
  const metrics = {
    putCountByBucket: new Map(),
    deleteCountByBucket: new Map(),
  };
  const incMetric = (map, bucket) => {
    map.set(bucket, (map.get(bucket) || 0) + 1);
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const decodedPath = decodeURIComponent(u.pathname).replace(/^\/+/, "");
    const slashIdx = decodedPath.indexOf("/");
    const bucketName =
      slashIdx >= 0 ? decodedPath.slice(0, slashIdx) : decodedPath;
    const key = slashIdx >= 0 ? decodedPath.slice(slashIdx + 1) : "";
    const store = getBucket(bucketName);
    const body = await readReqBody(req);

    if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
      const prefix = u.searchParams.get("prefix") || "";
      const maxKeys = Number(u.searchParams.get("max-keys") || "1000");
      const items = [...store.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .slice(0, maxKeys)
        .map(
          ([k, v]) =>
            `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${new Date(
              v.mtimeSec * 1000
            ).toISOString()}</LastModified><ETag>"etag-${
              v.body.byteLength
            }"</ETag><Size>${v.body.byteLength}</Size></Contents>`
        );
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${xmlEscape(
          bucketName
        )}</Name><IsTruncated>false</IsTruncated>${items.join(
          ""
        )}</ListBucketResult>`
      );
      return;
    }

    if (req.method === "PUT" && key) {
      incMetric(metrics.putCountByBucket, bucketName);
      const meta = {};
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
      store.set(key, { body, mtimeSec, meta });
      res.writeHead(200, { ETag: `"etag-${body.byteLength}"` });
      res.end();
      return;
    }

    if (req.method === "HEAD" && key) {
      const obj = store.get(key);
      if (!obj) {
        res.writeHead(404);
        res.end();
        return;
      }
      const headers = {
        "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
        ETag: `"etag-${obj.body.byteLength}"`,
      };
      for (const [mk, mv] of Object.entries(obj.meta)) {
        headers[`x-amz-meta-${mk}`] = mv;
      }
      // Simulate Cloudflare R2 omitting Content-Length on HEAD
      res.removeHeader("Content-Length");
      res.writeHead(200, headers);
      res.end();
      return;
    }

    if (req.method === "GET" && key) {
      const obj = store.get(key);
      if (!obj) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Last-Modified": new Date(obj.mtimeSec * 1000).toUTCString(),
        ETag: `"etag-${obj.body.byteLength}"`,
        "Content-Length": String(obj.body.byteLength),
      });
      res.end(obj.body);
      return;
    }

    if (req.method === "DELETE" && key) {
      incMetric(metrics.deleteCountByBucket, bucketName);
      store.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    getBucket,
    metrics,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (e) => reject(e), { once: true });
    });
    this.ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) {
          reject(new Error(JSON.stringify(msg.error)));
        } else {
          resolve(msg.result);
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, retries = 5) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await this.send("Runtime.evaluate", {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        if (res.exceptionDetails) {
          throw new Error(
            `Obsidian renderer exception: ${JSON.stringify(res.exceptionDetails)}`
          );
        }
        return res.result?.value;
      } catch (err) {
        if (
          attempt < retries &&
          String(err?.message || err).includes(
            "Execution context was destroyed"
          )
        ) {
          await new Promise((r) => setTimeout(r, 400));
          continue;
        }
        throw err;
      }
    }
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function waitForVaultCdpTarget(port, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let lastTargets = [];
  while (Date.now() < deadline) {
    try {
      const rsp = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (rsp.ok) {
        const targets = await rsp.json();
        lastTargets = targets;
        const page = targets.find(
          (t) =>
            t.type === "page" &&
            typeof t.webSocketDebuggerUrl === "string" &&
            (String(t.url).includes("index.html") ||
              String(t.url).startsWith("app://"))
        );
        if (page) {
          return page;
        }
      }
    } catch {
      // still starting
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(
    `Timed out waiting for Obsidian CDP target; lastTargets=${JSON.stringify(
      lastTargets
    )}`
  );
}

async function main() {
  const repoRoot = process.cwd();
  const obsidianBin =
    process.env.OBSIDIAN_BINARY ||
    (fs.existsSync("/opt/Obsidian/obsidian")
      ? "/opt/Obsidian/obsidian"
      : "obsidian");

  for (const asset of ["main.js", "manifest.json", "styles.css"]) {
    assert.ok(
      fs.existsSync(path.join(repoRoot, asset)),
      `Missing built plugin asset ${asset} in ${repoRoot}`
    );
  }

  const r2 = await startLocalR2Server();
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-enc-e2e-"));
  const xdgConfigDir = path.join(tmpBase, "xdg-config");
  const vaultDir = path.join(tmpBase, "EncryptedR2Vault");
  const pluginDir = path.join(
    vaultDir,
    ".obsidian",
    "plugins",
    "remotely-save"
  );
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(path.join(xdgConfigDir, "obsidian"), { recursive: true });

  for (const asset of ["main.js", "manifest.json", "styles.css"]) {
    fs.copyFileSync(path.join(repoRoot, asset), path.join(pluginDir, asset));
  }

  const targetRelPath =
    "create/remotely-save dev/oauth client secret discussion from rclone.md";
  const targetDiskPath = path.join(vaultDir, targetRelPath);
  const deletableRelPath = "projects/to-be-deleted-remotely.md";
  const deletableDiskPath = path.join(vaultDir, deletableRelPath);

  fs.mkdirSync(path.dirname(targetDiskPath), { recursive: true });
  fs.mkdirSync(path.dirname(deletableDiskPath), { recursive: true });

  const initialText = "Line 1\nLine 2\nLine 3\n";
  fs.writeFileSync(targetDiskPath, initialText, "utf8");
  fs.writeFileSync(deletableDiskPath, "Temporary project note\n", "utf8");
  const fixedDate = new Date(1700010000 * 1000);
  fs.utimesSync(targetDiskPath, fixedDate, fixedDate);
  fs.utimesSync(deletableDiskPath, fixedDate, fixedDate);

  fs.writeFileSync(
    path.join(vaultDir, ".obsidian", "community-plugins.json"),
    JSON.stringify(["remotely-save"])
  );
  fs.writeFileSync(
    path.join(pluginDir, "data.json"),
    JSON.stringify(
      {
        s3: {
          s3Endpoint: r2.origin,
          s3Region: "auto",
          s3AccessKeyID: "r2-e2e-ak",
          s3SecretAccessKey: "r2-e2e-sk",
          s3BucketName: "rclone-r2-bucket",
          bypassCorsLocally: true,
          partsConcurrency: 3,
          forcePathStyle: true,
          remotePrefix: "",
          useAccurateMTime: false,
          generateFolderObject: false,
        },
        serviceType: "s3",
        password: "e2e-rclone-secret-password",
        encryptionMethod: "rclone-base64",
        conflictAction: "smart_conflict",
        protectModifyPercentage: 100,
        agreeToUseSyncV3: true,
        concurrency: 3,
        syncConfigDir: false,
        syncBookmarks: false,
        enableStatusBarInfo: true,
      },
      null,
      2
    )
  );

  const vaultId = "e2eencvault12345";
  fs.writeFileSync(
    path.join(xdgConfigDir, "obsidian", "obsidian.json"),
    JSON.stringify({
      vaults: {
        [vaultId]: {
          path: vaultDir,
          ts: Date.now(),
          open: true,
        },
      },
    })
  );

  const debugPort = 9234;
  console.log(
    `Launching real Obsidian binary (${obsidianBin}) on CDP port ${debugPort}...`
  );
  const obsProc = spawn(
    obsidianBin,
    [
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--no-first-run",
      `--remote-debugging-port=${debugPort}`,
      "--remote-allow-origins=*",
    ],
    {
      env: {
        ...process.env,
        XDG_CONFIG_HOME: xdgConfigDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  obsProc.stdout.on("data", (d) => process.stdout.write(`[obsidian:out] ${d}`));
  obsProc.stderr.on("data", (d) => process.stderr.write(`[obsidian:err] ${d}`));

  let cdp;
  try {
    const target = await waitForVaultCdpTarget(debugPort, 45000);
    console.log(
      `Connected to Obsidian target: ${target.title} (${target.url})`
    );
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();

    // Initialize plugin, inject offline PRO smart_conflict entitlement, and hook error capture
    await cdp.evaluate(`
      (async () => {
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
          if (window.app && window.app.vault && window.app.plugins) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        if (!window.app) throw new Error("window.app did not initialize");
        await new Promise((resolve) => window.app.workspace.onLayoutReady(resolve));

        await window.app.plugins.setEnable(true);
        await window.app.plugins.loadManifests();
        if (!window.app.plugins.plugins["remotely-save"]) {
          await window.app.plugins.enablePluginAndSave("remotely-save");
        }
        const plugin = window.app.plugins.plugins["remotely-save"];
        if (!plugin) throw new Error("Failed to load remotely-save inside Obsidian");

        plugin.settings.pro = {
          refreshToken: "e2e-pro-refresh",
          accessToken: "e2e-pro-access",
          accessTokenExpiresInMs: 3600000,
          accessTokenExpiresAtTimeMs: Date.now() + 3600000,
          enabledProFeatures: [
            {
              featureName: "feature-smart_conflict",
              enableAtTimeMs: Date.now() - 60000,
              expireAtTimeMs: Date.now() + 1000 * 60 * 60 * 24 * 180,
            },
          ],
        };

        window.__e2eCapturedErrors = [];
        const origConsoleError = console.error.bind(console);
        console.error = (...args) => {
          window.__e2eCapturedErrors.push(
            args
              .map((a) =>
                a instanceof Error
                  ? a.message + (a.errors ? " :: " + a.errors.map((x) => x.message).join(" | ") : "")
                  : String(a)
              )
              .join(" ")
          );
          origConsoleError(...args);
        };
      })()
    `);

    // =========================================================================
    // E2E Scenario 1: rclone-base64 + smart_conflict on R2 (Push -> vaultRandomID reset equal!)
    // =========================================================================
    const rcloneRound1 = await cdp.evaluate(`
      (async () => {
        window.__e2eCapturedErrors = [];
        const plugin = window.app.plugins.plugins["remotely-save"];
        plugin.vaultRandomID = "e2e-rclone-uuid-1";
        await plugin.syncRun("manual");
        return {
          errors: [...window.__e2eCapturedErrors],
          notices: [...document.querySelectorAll(".notice")].map((el) => el.textContent || ""),
        };
      })()
    `);
    assert.equal(
      rcloneRound1.errors.length,
      0,
      `Scenario 1 Round 1 (rclone push) failed: ${rcloneRound1.errors.join("; ")}`
    );
    const rcloneBucketAfterPush = r2.getBucket("rclone-r2-bucket");
    assert.equal(
      rcloneBucketAfterPush.size,
      2,
      "R2 rclone bucket must contain 2 encrypted objects"
    );
    const putsBeforeEqualRclone =
      r2.metrics.putCountByBucket.get("rclone-r2-bucket") || 0;

    // Simulate iOS container UUID rotation / empty prevSync while local == R2 equal!
    const rcloneRound2Equal = await cdp.evaluate(`
      (async () => {
        window.__e2eCapturedErrors = [];
        document.querySelectorAll(".notice").forEach((el) => el.remove());
        const plugin = window.app.plugins.plugins["remotely-save"];
        plugin.vaultRandomID = "e2e-rclone-uuid-rotated-empty-prevsync";
        await plugin.syncRun("manual");
        const profileID = plugin.getCurrProfileID();
        const savedBase = await plugin.db.fileContentHistoryTbl.getItem(
          plugin.vaultRandomID + "\\t" + profileID + "\\t${targetRelPath}"
        );
        return {
          errors: [...window.__e2eCapturedErrors],
          notices: [...document.querySelectorAll(".notice")].map((el) => el.textContent || ""),
          savedBaseText: savedBase ? new TextDecoder().decode(savedBase) : null,
        };
      })()
    `);
    console.log(
      "Scenario 1 Round 2 (rclone equal alignment):",
      rcloneRound2Equal
    );
    assert.equal(
      rcloneRound2Equal.errors.length,
      0,
      `Scenario 1 Round 2 (rclone equal without prevSync) threw sync errors: ${rcloneRound2Equal.errors.join(
        "; "
      )} | Notices: ${rcloneRound2Equal.notices.join(" | ")}`
    );
    assert.equal(
      r2.metrics.putCountByBucket.get("rclone-r2-bucket") || 0,
      putsBeforeEqualRclone,
      "Equal alignment must perform 0 PUT requests to R2"
    );
    assert.equal(
      rcloneRound2Equal.savedBaseText,
      initialText,
      "Real Obsidian IndexedDB fileContentHistoryTbl must store decrypted note base text"
    );

    // =========================================================================
    // E2E Scenario 2: Remote folder+file deletion syncs cleanly in rclone-base64 (FakeFsEncrypt.mkdir fix)
    // =========================================================================
    // Find the R2 object inside projects/ (not matching targetRelPath's 3-segment path; projects/to-be-deleted-remotely.md has 2 segments!)
    for (const encKey of [...rcloneBucketAfterPush.keys()]) {
      if (encKey.split("/").length === 2) {
        rcloneBucketAfterPush.delete(encKey);
      }
    }
    const rcloneRound3Delete = await cdp.evaluate(`
      (async () => {
        window.__e2eCapturedErrors = [];
        const plugin = window.app.plugins.plugins["remotely-save"];
        // Re-use e2e-rclone-uuid-1 where mkdir("projects/") originally stored prevSync during push!
        plugin.vaultRandomID = "e2e-rclone-uuid-1";
        await plugin.syncRun("manual");
        return {
          errors: [...window.__e2eCapturedErrors],
          fileExists: await window.app.vault.adapter.exists("${deletableRelPath}"),
          folderExists: await window.app.vault.adapter.exists("projects"),
        };
      })()
    `);
    console.log(
      "Scenario 2 (rclone remote folder+file deletion):",
      rcloneRound3Delete
    );
    assert.equal(rcloneRound3Delete.errors.length, 0);
    assert.equal(
      rcloneRound3Delete.fileExists,
      false,
      "Remotely deleted rclone-encrypted file must be deleted locally in Obsidian"
    );
    assert.equal(
      rcloneRound3Delete.folderExists,
      false,
      "Remotely deleted rclone-encrypted folder must be deleted locally (requires decrypted folder key in prevSync!)"
    );

    // =========================================================================
    // E2E Scenario 3: openssl-base64 + smart_conflict on R2 (Push -> vaultRandomID reset equal!)
    // =========================================================================
    const opensslResult = await cdp.evaluate(`
      (async () => {
        window.__e2eCapturedErrors = [];
        document.querySelectorAll(".notice").forEach((el) => el.remove());
        const plugin = window.app.plugins.plugins["remotely-save"];
        plugin.settings.s3.s3BucketName = "openssl-r2-bucket";
        plugin.settings.password = "e2e-openssl-secret-password";
        plugin.settings.encryptionMethod = "openssl-base64";
        plugin.vaultRandomID = "e2e-openssl-uuid-1";
        await plugin.syncRun("manual");
        const pushErrors = [...window.__e2eCapturedErrors];

        window.__e2eCapturedErrors = [];
        document.querySelectorAll(".notice").forEach((el) => el.remove());
        plugin.vaultRandomID = "e2e-openssl-uuid-rotated-empty-prevsync";
        await plugin.syncRun("manual");
        const equalErrors = [...window.__e2eCapturedErrors];
        const profileID = plugin.getCurrProfileID();
        const savedBase = await plugin.db.fileContentHistoryTbl.getItem(
          plugin.vaultRandomID + "\\t" + profileID + "\\t${targetRelPath}"
        );
        return {
          pushErrors,
          equalErrors,
          notices: [...document.querySelectorAll(".notice")].map((el) => el.textContent || ""),
          savedBaseText: savedBase ? new TextDecoder().decode(savedBase) : null,
        };
      })()
    `);
    console.log("Scenario 3 (openssl-base64 push + equal):", opensslResult);
    assert.equal(opensslResult.pushErrors.length, 0);
    assert.equal(
      opensslResult.equalErrors.length,
      0,
      `Scenario 3 (openssl-base64 equal without prevSync) failed: ${opensslResult.equalErrors.join(
        "; "
      )}`
    );
    assert.equal(opensslResult.savedBaseText, initialText);

    // =========================================================================
    // E2E Scenario 4: iOS Container UUID Rotation & Already-Errored Device Self-Healing in Real Obsidian IndexedDB
    // =========================================================================
    const iosSelfHealResult = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        const db = plugin.db;
        const oldIosPath =
          "capacitor://localhost/_capacitor_file_/var/mobile/Containers/Data/Application/11111111-2222-3333-4444-555555555555/Documents/EncryptedR2Vault";
        const newIosPath =
          "capacitor://localhost/_capacitor_file_/private/var/mobile/Containers/Data/Application/99999999-AAAA-BBBB-CCCC-DDDDDDDDDDDD/Documents/EncryptedR2Vault/";

        // Seed pre-update healthy vaultRandomID ("ios-healthy-id") + post-update crashed & dry-run ID ("ios-crashed-id")
        await db.vaultRandomIDMappingTbl.setItem("path2id\\t" + oldIosPath, "ios-healthy-id");
        await db.vaultRandomIDMappingTbl.setItem("id2path\\tios-healthy-id", oldIosPath);
        await db.simpleKVForMiscTbl.setItem("ios-healthy-id-lastSuccessSyncMillis", 1798700000000);
        await db.prevSyncRecordsTbl.setItem("ios-healthy-id\\tp1\\tnote.md", {
          key: "note.md",
          keyRaw: "enc",
          sizeEnc: 64,
          mtimeCli: 1798700000000,
          mtimeSvr: 1798700000000,
        });
        await db.fileContentHistoryTbl.setItem(
          "ios-healthy-id\\tp1\\tnote.md",
          new TextEncoder().encode("healthy base").buffer
        );

        await db.vaultRandomIDMappingTbl.setItem("path2id\\t" + newIosPath, "ios-crashed-id");
        await db.vaultRandomIDMappingTbl.setItem("id2path\\tios-crashed-id", newIosPath);
        await db.prevSyncRecordsTbl.setItem("ios-crashed-id\\tp1\\tcreate/", {
          key: "create/",
          keyRaw: "enc/",
          size: 0,
        });
        await db.simpleKVForMiscTbl.setItem("ios-crashed-id-lastFailedSyncMillis", 1798870000000);
        await db.simpleKVForMiscTbl.setItem("ios-crashed-id-lastSuccessSyncMillis", 1798875000000);

        // Simulate mobile adapter returning newIosPath
        const origGetVaultBasePath = plugin.getVaultBasePath.bind(plugin);
        plugin.getRawVaultBasePath = () => newIosPath;
        if (typeof plugin.saveVaultRandomIDToLocalStorage === "function") {
          plugin.saveVaultRandomIDToLocalStorage(null);
        }

        const normalizedOrRaw = plugin.getVaultBasePath();
        await plugin.prepareDBAndVaultRandomID(
          normalizedOrRaw,
          "",
          plugin.getCurrProfileID(),
          newIosPath
        );

        const localStorageSaved =
          typeof window.app.loadLocalStorage === "function"
            ? window.app.loadLocalStorage("remotely-save-vault-random-id")
            : null;
        const orphanPrevAfter = (await db.prevSyncRecordsTbl.keys()).filter((k) =>
          k.startsWith("ios-crashed-id\\t")
        );

        return {
          normalizedPath: normalizedOrRaw,
          resolvedVaultRandomID: plugin.vaultRandomID,
          localStorageSaved,
          orphanCount: orphanPrevAfter.length,
        };
      })()
    `);
    console.log(
      "Scenario 4 (Real Obsidian IndexedDB iOS self-healing):",
      iosSelfHealResult
    );
    assert.equal(
      iosSelfHealResult.resolvedVaultRandomID,
      "ios-healthy-id",
      "Real Obsidian IndexedDB must self-heal to ios-healthy-id across rotated iOS container UUID"
    );
    assert.equal(
      iosSelfHealResult.localStorageSaved,
      "ios-healthy-id",
      "Real Obsidian app.loadLocalStorage must anchor ios-healthy-id per vault"
    );
    assert.equal(
      iosSelfHealResult.orphanCount,
      0,
      "Aborted ios-crashed-id orphan records must be cleaned from IndexedDB"
    );

    // =========================================================================
    // E2E Scenario 5: Issue #1022 Fine-Grained `.obsidian/snippets`-Only Sync
    // (including nested & empty snippet directories and directory deletions)
    // in Real Obsidian Desktop over Strict RFC 4918 WebDAV
    // =========================================================================
    const davNodes = new Map([
      ["/", { isDir: true, body: Buffer.alloc(0), mtimeMs: 1770600000000 }],
    ]);
    let dav409Count = 0;
    const normDavPath = (u) => {
      const clean = decodeURIComponent(String(u).split("?")[0]).replace(
        /\/+$/,
        ""
      );
      return clean === "" ? "/" : clean;
    };
    const parentDavPath = (p) => {
      if (p === "/") return "/";
      const idx = p.lastIndexOf("/");
      return idx <= 0 ? "/" : p.slice(0, idx);
    };
    const dav1022Server = http.createServer(async (req, res) => {
      const method = (req.method || "GET").toUpperCase();
      const p = normDavPath(req.url || "/");
      const body = await readReqBody(req);

      if (method === "OPTIONS") {
        res.writeHead(200, {
          DAV: "1, 2",
          Allow: "OPTIONS, PROPFIND, MKCOL, GET, HEAD, PUT, DELETE",
        });
        res.end();
        return;
      }
      if (method === "PROPFIND") {
        const entry = davNodes.get(p);
        if (!entry) {
          res.writeHead(404);
          res.end();
          return;
        }
        const depth = String(req.headers.depth ?? "1");
        const items = [[p, entry]];
        if (entry.isDir && depth !== "0") {
          for (const [k, v] of davNodes.entries()) {
            if (k !== p && parentDavPath(k) === p) {
              items.push([k, v]);
            }
          }
        }
        const xmlResponses = items
          .map(([k, v]) => {
            const href =
              k === "/"
                ? "/"
                : `${k
                    .split("/")
                    .map((seg) => encodeURIComponent(seg))
                    .join("/")}${v.isDir ? "/" : ""}`;
            const rt = v.isDir ? "<d:collection/>" : "";
            const len = v.isDir
              ? ""
              : `<d:getcontentlength>${v.body.byteLength}</d:getcontentlength>`;
            return `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype>${rt}</d:resourcetype>${len}<d:getlastmodified>${new Date(
              v.mtimeMs
            ).toUTCString()}</d:getlastmodified></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
          })
          .join("");
        res.writeHead(207, {
          "Content-Type": "application/xml; charset=utf-8",
        });
        res.end(
          `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${xmlResponses}</d:multistatus>`
        );
        return;
      }
      if (method === "MKCOL") {
        const parent = davNodes.get(parentDavPath(p));
        if (!parent || !parent.isDir) {
          dav409Count += 1;
          res.writeHead(409);
          res.end("Missing parent collection");
          return;
        }
        if (davNodes.has(p)) {
          res.writeHead(405);
          res.end();
          return;
        }
        davNodes.set(p, {
          isDir: true,
          body: Buffer.alloc(0),
          mtimeMs: Date.now(),
        });
        res.writeHead(201);
        res.end();
        return;
      }
      if (method === "PUT") {
        const parent = davNodes.get(parentDavPath(p));
        if (!parent || !parent.isDir) {
          dav409Count += 1;
          res.writeHead(409);
          res.end("Missing parent collection");
          return;
        }
        const existed = davNodes.has(p);
        davNodes.set(p, { isDir: false, body, mtimeMs: Date.now() });
        res.writeHead(existed ? 204 : 201);
        res.end();
        return;
      }
      if (method === "GET" || method === "HEAD") {
        const entry = davNodes.get(p);
        if (!entry || entry.isDir) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(entry.body.byteLength),
          "Last-Modified": new Date(entry.mtimeMs).toUTCString(),
        });
        res.end(method === "HEAD" ? undefined : entry.body);
        return;
      }
      if (method === "DELETE") {
        if (!davNodes.has(p)) {
          res.writeHead(404);
          res.end();
          return;
        }
        for (const k of [...davNodes.keys()]) {
          if (k === p || k.startsWith(`${p}/`)) {
            davNodes.delete(k);
          }
        }
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(405);
      res.end();
    });
    await new Promise((resolve, reject) => {
      dav1022Server.once("error", reject);
      dav1022Server.listen(0, "127.0.0.1", () => resolve());
    });
    const dav1022Origin = `http://127.0.0.1:${dav1022Server.address().port}`;

    try {
      // Seed Desktop .obsidian files (plugins, themes, app.json, bookmarks.json) + .obsidian/snippets (files, nested dir, empty dir) + normal vault note
      const note1022Path = path.join(vaultDir, "SnippetsGuide", "usage.md");
      fs.mkdirSync(path.dirname(note1022Path), { recursive: true });
      fs.writeFileSync(note1022Path, "# Snippets Guide\n", "utf8");

      fs.writeFileSync(
        path.join(vaultDir, ".obsidian", "app.json"),
        '{"vimMode":true,"device":"desktop"}',
        "utf8"
      );
      fs.writeFileSync(
        path.join(vaultDir, ".obsidian", "bookmarks.json"),
        '{"items":[{"type":"file","path":"SnippetsGuide/usage.md"}]}',
        "utf8"
      );
      const desktopOnlyPluginDir = path.join(
        vaultDir,
        ".obsidian",
        "plugins",
        "desktop-only-plugin"
      );
      fs.mkdirSync(desktopOnlyPluginDir, { recursive: true });
      fs.writeFileSync(
        path.join(desktopOnlyPluginDir, "main.js"),
        "console.log('desktop-only');\n",
        "utf8"
      );
      const desktopThemeDir = path.join(
        vaultDir,
        ".obsidian",
        "themes",
        "DesktopTheme"
      );
      fs.mkdirSync(desktopThemeDir, { recursive: true });
      fs.writeFileSync(
        path.join(desktopThemeDir, "theme.css"),
        "body { background: #fafafa; }\n",
        "utf8"
      );

      const snippetsRoot = path.join(vaultDir, ".obsidian", "snippets");
      fs.mkdirSync(path.join(snippetsRoot, "ipad"), { recursive: true });
      fs.mkdirSync(path.join(snippetsRoot, "empty-folder"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(snippetsRoot, "callout.css"),
        ".callout { border-radius: 10px; }\n",
        "utf8"
      );
      fs.writeFileSync(
        path.join(snippetsRoot, "ipad", "layout.css"),
        ".workspace-leaf { padding: 8px; }\n",
        "utf8"
      );

      // Wait for Obsidian's file watcher to index SnippetsGuide/usage.md
      const indexed1022 = await cdp.evaluate(`
        (async () => {
          const deadline = Date.now() + 10000;
          while (Date.now() < deadline) {
            if (window.app.vault.getAbstractFileByPath("SnippetsGuide/usage.md")) {
              return true;
            }
            await new Promise((r) => setTimeout(r, 150));
          }
          return false;
        })()
      `);
      assert.equal(
        indexed1022,
        true,
        "Obsidian must index SnippetsGuide/usage.md"
      );

      // Round 1 (Desktop Push in real Obsidian): syncConfigDir=true + ignorePaths excluding everything in .obsidian except snippets
      await cdp.evaluate(`
        (async () => {
          const plugin = window.app.plugins.plugins["remotely-save"];
          plugin.vaultRandomID = "issue1022-desktop-id";
          plugin.settings.serviceType = "webdav";
          plugin.settings.password = "";
          plugin.settings.webdav = Object.assign({}, plugin.settings.webdav, {
            address: ${JSON.stringify(dav1022Origin)},
            username: "u",
            password: "p",
            authType: "basic",
            depth: "manual_1",
            manualRecursive: true,
            remoteBaseDir: "Issue1022Vault",
          });
          plugin.settings.syncConfigDir = true;
          plugin.settings.syncBookmarks = false;
          plugin.settings.ignorePaths = ["^\\\\.obsidian/(?!snippets(?:/|$)).+"];
          plugin.settings.onlyAllowPaths = [];
          await plugin.saveSettings();
          await plugin.syncRun("manual");
        })()
      `);

      assert.equal(
        dav409Count,
        0,
        "Strict WebDAV must observe 0 HTTP 409 parent-folder order errors"
      );
      assert.equal(
        davNodes.has("/Issue1022Vault/SnippetsGuide/usage.md"),
        true
      );
      assert.equal(davNodes.has("/Issue1022Vault/.obsidian"), true);
      assert.equal(davNodes.has("/Issue1022Vault/.obsidian/snippets"), true);
      assert.equal(
        davNodes.has("/Issue1022Vault/.obsidian/snippets/callout.css"),
        true
      );
      assert.equal(
        davNodes.has("/Issue1022Vault/.obsidian/snippets/ipad"),
        true
      );
      assert.equal(
        davNodes.has("/Issue1022Vault/.obsidian/snippets/ipad/layout.css"),
        true
      );
      assert.equal(
        davNodes.has("/Issue1022Vault/.obsidian/snippets/empty-folder"),
        true,
        "Empty subdirectory inside .obsidian/snippets must also sync cleanly"
      );
      for (const forbidden of [
        "/Issue1022Vault/.obsidian/app.json",
        "/Issue1022Vault/.obsidian/community-plugins.json",
        "/Issue1022Vault/.obsidian/bookmarks.json",
        "/Issue1022Vault/.obsidian/plugins",
        "/Issue1022Vault/.obsidian/themes",
      ]) {
        assert.equal(
          davNodes.has(forbidden),
          false,
          `Other .obsidian item ${forbidden} must NOT be uploaded`
        );
      }

      // Round 2 (Fresh iPad Pull in real Obsidian): local starts without .obsidian/snippets and with iPad-specific app.json
      fs.rmSync(snippetsRoot, { recursive: true, force: true });
      fs.rmSync(desktopOnlyPluginDir, { recursive: true, force: true });
      fs.writeFileSync(
        path.join(vaultDir, ".obsidian", "app.json"),
        '{"vimMode":false,"device":"ipad"}',
        "utf8"
      );

      await cdp.evaluate(`
        (async () => {
          const plugin = window.app.plugins.plugins["remotely-save"];
          plugin.vaultRandomID = "issue1022-ipad-id";
          await plugin.syncRun("manual");
        })()
      `);

      assert.equal(
        fs.readFileSync(path.join(snippetsRoot, "callout.css"), "utf8"),
        ".callout { border-radius: 10px; }\n"
      );
      assert.equal(
        fs.readFileSync(path.join(snippetsRoot, "ipad", "layout.css"), "utf8"),
        ".workspace-leaf { padding: 8px; }\n"
      );
      assert.equal(
        fs.existsSync(path.join(snippetsRoot, "empty-folder")),
        true,
        "Fresh pull in real Obsidian must recreate empty subdirectory inside .obsidian/snippets"
      );
      assert.equal(
        fs.readFileSync(path.join(vaultDir, ".obsidian", "app.json"), "utf8"),
        '{"vimMode":false,"device":"ipad"}',
        "iPad local app.json must remain untouched"
      );
      assert.equal(
        davNodes.has("/Issue1022Vault/.obsidian/app.json"),
        false,
        "iPad local app.json must not be pushed to remote"
      );

      // Round 3 (Remote snippet update + subdirectory & empty-folder deletion -> Real Obsidian local deletion)
      for (const k of [...davNodes.keys()]) {
        if (
          k === "/Issue1022Vault/.obsidian/snippets/ipad" ||
          k.startsWith("/Issue1022Vault/.obsidian/snippets/ipad/") ||
          k === "/Issue1022Vault/.obsidian/snippets/empty-folder"
        ) {
          davNodes.delete(k);
        }
      }
      davNodes.set("/Issue1022Vault/.obsidian/snippets/callout.css", {
        isDir: false,
        body: Buffer.from(".callout { border-radius: 16px; }\n", "utf8"),
        mtimeMs: Date.now() + 5000,
      });

      await cdp.evaluate(`
        (async () => {
          const plugin = window.app.plugins.plugins["remotely-save"];
          await plugin.syncRun("manual");
        })()
      `);

      assert.equal(
        fs.readFileSync(path.join(snippetsRoot, "callout.css"), "utf8"),
        ".callout { border-radius: 16px; }\n"
      );
      assert.equal(
        fs.existsSync(path.join(snippetsRoot, "ipad")),
        false,
        "Real Obsidian DataAdapter must cleanly delete nested .obsidian/snippets/ipad directory"
      );
      assert.equal(
        fs.existsSync(path.join(snippetsRoot, "empty-folder")),
        false,
        "Real Obsidian DataAdapter must cleanly delete empty .obsidian/snippets/empty-folder directory"
      );
      assert.equal(
        fs.readFileSync(path.join(vaultDir, ".obsidian", "app.json"), "utf8"),
        '{"vimMode":false,"device":"ipad"}'
      );

      // Round 4 (Alternative onlyAllowPaths configuration in Real Obsidian):
      // Verify `onlyAllowPaths: ["^(?!\\.obsidian/)", "^\\.obsidian/snippets(?:/|$)"]` with `syncConfigDir: true`
      fs.mkdirSync(path.join(snippetsRoot, "allow-sub"), { recursive: true });
      fs.writeFileSync(
        path.join(snippetsRoot, "allow-sub", "cards.css"),
        ".cards { display: grid; }\n",
        "utf8"
      );
      await cdp.evaluate(`
        (async () => {
          const plugin = window.app.plugins.plugins["remotely-save"];
          plugin.settings.ignorePaths = [];
          plugin.settings.onlyAllowPaths = [
            "^(?!\\\\.obsidian/)",
            "^\\\\.obsidian/snippets(?:/|$)",
          ];
          await plugin.saveSettings();
          await plugin.syncRun("manual");
        })()
      `);
      assert.equal(dav409Count, 0);
      assert.equal(
        davNodes.has("/Issue1022Vault/.obsidian/snippets/allow-sub"),
        true
      );
      assert.equal(
        davNodes.has("/Issue1022Vault/.obsidian/snippets/allow-sub/cards.css"),
        true
      );
      assert.equal(
        davNodes.has("/Issue1022Vault/.obsidian/app.json"),
        false,
        "onlyAllowPaths mode must still block .obsidian/app.json"
      );
      assert.equal(
        davNodes.has("/Issue1022Vault/.obsidian/plugins"),
        false,
        "onlyAllowPaths mode must still block .obsidian/plugins"
      );

      console.log(
        "Scenario 5 (Issue #1022 .obsidian/snippets-only regex sync & nested/empty directory lifecycle in Real Obsidian): PASSED"
      );
    } finally {
      await new Promise((resolve) => dav1022Server.close(() => resolve()));
    }

    console.log(
      "\nALL 5 REAL OBSIDIAN ENCRYPTED SYNC, iOS SELF-HEALING & #1022 SNIPPETS-ONLY E2E SCENARIOS PASSED!"
    );
  } finally {
    cdp?.close();
    if (obsProc.exitCode === null) {
      obsProc.kill("SIGTERM");
      await new Promise((resolve) => {
        const killTimer = setTimeout(() => {
          try {
            obsProc.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        obsProc.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
    }
    await r2.close();
    fs.rmSync(tmpBase, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
}

main().catch((err) => {
  console.error("Real Obsidian Encrypted Sync E2E failed:", err);
  process.exit(1);
});

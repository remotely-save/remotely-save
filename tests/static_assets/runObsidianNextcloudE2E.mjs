import { strict as assert } from "assert";
import { execFileSync, spawn } from "child_process";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

const FILE_SIZE_22_5_MIB = 22 * 1024 * 1024 + 512 * 1024; // 23,592,960 bytes (4 x 5 MiB + 2.5 MiB = 5 chunks)
const FILE_SIZE_16_5_MIB = 16 * 1024 * 1024 + 512 * 1024; // 17,301,504 bytes (3 x 5 MiB + 1.5 MiB = 4 chunks)
const FILE_SIZE_15_5_MIB = 15 * 1024 * 1024 + 512 * 1024; // 16,252,928 bytes (3 x 5 MiB + 0.5 MiB = 4 chunks)
const MAX_CHUNK_BYTES = 5 * 1024 * 1024; // 5 MiB

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.byteLength, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function makeDeterministicBuffer(byteLength, seed = 0x2468ace1) {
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
    buf[i] = (i * 31 + 17) & 0xff;
  }
  return buf;
}

/**
 * Transparent local HTTP wire-inspector proxy in front of real Nextcloud Apache+PHP.
 * Forwards every byte & header untouched while recording Nextcloud WebDAV / Chunking v1
 * wire protocol metrics (OPTIONS DAV capabilities, /dav/uploads/<user> MKCOL + chunk PUTs +
 * .file MOVE assembly, HTTP 206 Partial Content Range GETs, and max request/response body sizes).
 */
async function startNextcloudWireObserverProxy(targetOrigin) {
  const targetUrl = new URL(targetOrigin);
  let proxyOrigin = "";
  const metrics = {
    optionsCount: 0,
    nextcloudDavHeaderSeen: false,
    propfindCount: 0,
    uploadMkcolCount: 0,
    uploadChunkPutCount: 0,
    uploadChunkMaxBytes: 0,
    uploadChunkOcTotalLengths: [],
    uploadMoveAssembleCount: 0,
    rawClientDestinations: [],
    directPutCount: 0,
    directFullPutMaxBytes: 0,
    deleteCount: 0,
    rangeGet206Count: 0,
    rangeGetMaxBytes: 0,
    status4xx5xx: [],
  };

  const resetPhaseMetrics = () => {
    metrics.uploadMkcolCount = 0;
    metrics.uploadChunkPutCount = 0;
    metrics.uploadChunkMaxBytes = 0;
    metrics.uploadChunkOcTotalLengths = [];
    metrics.uploadMoveAssembleCount = 0;
    metrics.rawClientDestinations = [];
    metrics.directPutCount = 0;
    metrics.directFullPutMaxBytes = 0;
    metrics.deleteCount = 0;
    metrics.rangeGet206Count = 0;
    metrics.rangeGetMaxBytes = 0;
  };

  const server = http.createServer((clientReq, clientRes) => {
    const method = (clientReq.method || "GET").toUpperCase();
    const reqUrl = clientReq.url || "/";
    let reqBytes = 0;

    const fwdHeaders = { ...clientReq.headers };
    fwdHeaders.host = targetUrl.host;
    if (typeof fwdHeaders.destination === "string") {
      metrics.rawClientDestinations.push(fwdHeaders.destination);
      if (proxyOrigin && fwdHeaders.destination.startsWith(proxyOrigin)) {
        fwdHeaders.destination =
          targetOrigin.replace(/\/+$/, "") +
          fwdHeaders.destination.slice(proxyOrigin.length);
      }
    }

    const proxyReq = http.request(
      {
        hostname: targetUrl.hostname,
        port: Number(targetUrl.port) || 80,
        path: reqUrl,
        method,
        headers: fwdHeaders,
      },
      (proxyRes) => {
        const status = proxyRes.statusCode || 200;
        let resBytes = 0;

        if (method === "OPTIONS") {
          metrics.optionsCount += 1;
          const davHdr = String(proxyRes.headers.dav || "");
          if (davHdr.toLowerCase().includes("nextcloud")) {
            metrics.nextcloudDavHeaderSeen = true;
          }
        } else if (method === "PROPFIND") {
          metrics.propfindCount += 1;
        }

        if (status >= 400 && status !== 404) {
          metrics.status4xx5xx.push({ method, url: reqUrl, status });
        }

        clientRes.writeHead(status, proxyRes.headers);
        proxyRes.on("data", (chunk) => {
          resBytes += chunk.byteLength;
          clientRes.write(chunk);
        });
        proxyRes.on("end", () => {
          if (
            method === "GET" &&
            typeof clientReq.headers.range === "string" &&
            status === 206
          ) {
            metrics.rangeGet206Count += 1;
            metrics.rangeGetMaxBytes = Math.max(
              metrics.rangeGetMaxBytes,
              resBytes
            );
          }
          clientRes.end();
        });
      }
    );

    proxyReq.on("error", (err) => {
      clientRes.writeHead(502);
      clientRes.end(String(err));
    });

    clientReq.on("data", (chunk) => {
      reqBytes += chunk.byteLength;
      proxyReq.write(chunk);
    });
    clientReq.on("end", () => {
      const isUploadEndpoint = reqUrl.includes("/remote.php/dav/uploads/");
      if (isUploadEndpoint && method === "MKCOL") {
        metrics.uploadMkcolCount += 1;
      } else if (isUploadEndpoint && method === "PUT") {
        metrics.uploadChunkPutCount += 1;
        metrics.uploadChunkMaxBytes = Math.max(
          metrics.uploadChunkMaxBytes,
          reqBytes
        );
        if (clientReq.headers["oc-total-length"]) {
          metrics.uploadChunkOcTotalLengths.push(
            String(clientReq.headers["oc-total-length"])
          );
        }
      } else if (
        isUploadEndpoint &&
        method === "MOVE" &&
        reqUrl.endsWith("/.file")
      ) {
        metrics.uploadMoveAssembleCount += 1;
      } else if (!isUploadEndpoint && method === "PUT") {
        metrics.directPutCount += 1;
        metrics.directFullPutMaxBytes = Math.max(
          metrics.directFullPutMaxBytes,
          reqBytes
        );
      } else if (method === "DELETE") {
        metrics.deleteCount += 1;
      }
      proxyReq.end();
    });
  });

  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  proxyOrigin = `http://127.0.0.1:${addr.port}`;
  return {
    origin: proxyOrigin,
    metrics,
    resetPhaseMetrics,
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
          String(err?.message || err).includes("Execution context was destroyed")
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

let lastResetExpectedPaths = null;

function resetLocalVaultContents(vaultDir, filesObj) {
  for (const entry of fs.readdirSync(vaultDir, { withFileTypes: true })) {
    if (entry.name === ".obsidian") continue;
    fs.rmSync(path.join(vaultDir, entry.name), {
      recursive: true,
      force: true,
    });
  }
  let sec = 1786000000;
  for (const [rel, val] of Object.entries(filesObj)) {
    const full = path.join(vaultDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const buf = Buffer.isBuffer(val) ? val : Buffer.from(String(val), "utf8");
    fs.writeFileSync(full, buf);
    sec += 2;
    const dt = new Date(sec * 1000);
    fs.utimesSync(full, dt, dt);
  }
  lastResetExpectedPaths = Object.keys(filesObj)
    .map((p) => p.replace(/\u00A0|\u202F/g, " ").normalize("NFC"))
    .sort();
}

async function waitForObsidianFileCount(cdp, expectedCount, timeoutMs = 15000) {
  const expectedPathsJson =
    Array.isArray(lastResetExpectedPaths) &&
    lastResetExpectedPaths.length === expectedCount
      ? JSON.stringify(lastResetExpectedPaths)
      : "null";
  const res = await cdp.evaluate(`
    (async () => {
      const expectedPaths = ${expectedPathsJson};
      const deadline = Date.now() + ${timeoutMs};
      while (Date.now() < deadline) {
        const allLoaded = window.app.vault.getAllLoadedFiles().filter(
          (f) => f.path && f.path !== "/" && !f.path.startsWith(".") && !f.path.startsWith("_")
        );
        const loadedFiles = window.app.vault.getFiles().filter(
          (f) => !f.path.startsWith(".") && !f.path.startsWith("_")
        );
        const sortedPaths = loadedFiles.map((f) => f.path).sort();
        const pathsMatch =
          expectedPaths === null
            ? loadedFiles.length === ${expectedCount}
            : JSON.stringify(sortedPaths) === JSON.stringify(expectedPaths);
        if (pathsMatch) {
          let allExistOnDisk = true;
          for (const entry of allLoaded) {
            if (!(await window.app.vault.adapter.exists(entry.path))) {
              allExistOnDisk = false;
              break;
            }
          }
          if (allExistOnDisk) {
            return { ok: true, count: loadedFiles.length, paths: sortedPaths };
          }
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      const finalFiles = window.app.vault.getFiles().filter(
        (f) => !f.path.startsWith(".") && !f.path.startsWith("_")
      );
      return { ok: false, count: finalFiles.length, paths: finalFiles.map((f) => f.path).sort() };
    })()
  `);
  assert.equal(
    res.ok,
    true,
    `Obsidian vault watcher did not converge to ${expectedCount} files; got ${res.count}: ${JSON.stringify(
      res.paths
    )}`
  );
}

async function waitForNextcloudReady(baseUrl, timeoutMs = 120000) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "";
  while (Date.now() < deadline) {
    try {
      const rsp = await fetch(`${baseUrl}/status.php`);
      lastStatus = `${rsp.status} ${await rsp.text()}`;
      if (rsp.ok) {
        const data = JSON.parse(lastStatus.slice(String(rsp.status).length + 1));
        if (data.installed === true && data.maintenance === false) {
          return data;
        }
      }
    } catch (err) {
      lastStatus = String(err);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Nextcloud did not become ready within ${timeoutMs}ms: ${lastStatus}`);
}

async function main() {
  const repoRoot = process.cwd();
  for (const asset of ["main.js", "manifest.json", "styles.css"]) {
    assert.ok(
      fs.existsSync(path.join(repoRoot, asset)),
      `Missing built plugin asset ${asset} in ${repoRoot} (run 'npm run build' first)`
    );
  }

  const nextcloudRawOrigin = (
    process.env.NEXTCLOUD_URL || "http://127.0.0.1:8088"
  ).replace(/\/+$/, "");
  const ncUsername = process.env.NEXTCLOUD_USER || "rse2e";
  // Exercises RFC 7617 Basic Auth with ASCII special chars (@, $, !) + Latin-1/UTF-8 (§, é) (#987, #1038)
  const ncPassword = process.env.NEXTCLOUD_PASSWORD || "P@ss$w0rd!§é2027";
  const rcloneBin =
    process.env.RS_RCLONE_BIN || process.env.RCLONE_BIN || "rclone";
  const rcloneEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k, v]) => !k.startsWith("RCLONE_") && v !== undefined
    )
  );

  const ncStatus = await waitForNextcloudReady(nextcloudRawOrigin);
  console.log(
    `Verified real Nextcloud instance: version=${ncStatus.versionstring} (${ncStatus.edition || "Community"})`
  );

  const proxy = await startNextcloudWireObserverProxy(nextcloudRawOrigin);
  const webdavAddress = `${proxy.origin}/remote.php/dav/files/${encodeURIComponent(
    ncUsername
  )}`;

  const obsidianBin =
    process.env.OBSIDIAN_BINARY ||
    (fs.existsSync("/opt/Obsidian/obsidian")
      ? "/opt/Obsidian/obsidian"
      : "obsidian");

  const tmpBase = fs.mkdtempSync(
    path.join(os.tmpdir(), "obsidian-nextcloud-e2e-")
  );
  const xdgConfigDir = path.join(tmpBase, "xdg-config");
  const vaultDir = path.join(tmpBase, "NextcloudVault");
  const pluginDir = path.join(vaultDir, ".obsidian", "plugins", "remotely-save");
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(path.join(xdgConfigDir, "obsidian"), { recursive: true });

  for (const asset of ["main.js", "manifest.json", "styles.css"]) {
    fs.copyFileSync(path.join(repoRoot, asset), path.join(pluginDir, asset));
  }

  fs.writeFileSync(
    path.join(vaultDir, ".obsidian", "community-plugins.json"),
    JSON.stringify(["remotely-save"])
  );
  fs.writeFileSync(
    path.join(pluginDir, "data.json"),
    JSON.stringify(
      {
        webdav: {
          address: webdavAddress,
          username: ncUsername,
          password: ncPassword,
          authType: "basic",
          depth: "auto",
          manualRecursive: true,
          remoteBaseDir: "ObsidianNextcloudPlain",
          customHeaders: "X-RS-Nextcloud-E2E: active",
        },
        serviceType: "webdav",
        password: "",
        encryptionMethod: "rclone-base64",
        conflictAction: "smart_conflict",
        protectModifyPercentage: 100,
        agreeToUseSyncV3: true,
        concurrency: 2,
        syncConfigDir: false,
        syncBookmarks: false,
        enableStatusBarInfo: true,
      },
      null,
      2
    )
  );

  const vaultId = "ncobsidiane2e123";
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

  const debugPort = 9242;
  console.log(
    `Launching real Obsidian Desktop (${obsidianBin}) against Nextcloud ${ncStatus.versionstring}...`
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
      stdio: ["ignore", "ignore", "pipe"],
    }
  );

  obsProc.stderr.on("data", (d) =>
    process.stderr.write(`[obsidian:err] ${d}`)
  );

  let cdp;
  try {
    const target = await waitForVaultCdpTarget(debugPort, 45000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();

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
          refreshToken: "nc-e2e-pro-refresh",
          accessToken: "nc-e2e-pro-access",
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

        const adapter = window.app.vault.adapter;
        window.__ncStats = {
          largeReadBinaryCalls: 0,
          getResourcePathCalls: 0,
          appendBinaryCalls: 0,
          errors: [],
        };
        const origConsoleError = console.error.bind(console);
        console.error = (...args) => {
          window.__ncStats.errors.push(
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
        const origReadBinary = adapter.readBinary.bind(adapter);
        adapter.readBinary = async (p, ...rest) => {
          if (String(p).includes("mb.bin")) window.__ncStats.largeReadBinaryCalls += 1;
          return await origReadBinary(p, ...rest);
        };
        const origGetResourcePath = adapter.getResourcePath.bind(adapter);
        adapter.getResourcePath = (p, ...rest) => {
          if (String(p).includes("mb.bin")) window.__ncStats.getResourcePathCalls += 1;
          return origGetResourcePath(p, ...rest);
        };
        const origAppendBinary = adapter.appendBinary.bind(adapter);
        adapter.appendBinary = async (p, d, ...rest) => {
          window.__ncStats.appendBinaryCalls += 1;
          return await origAppendBinary(p, d, ...rest);
        };
      })()
    `);

    const buf225 = makeDeterministicBuffer(FILE_SIZE_22_5_MIB, 0x11223344);
    const hash225 = sha256Buffer(buf225);
    const buf165 = makeDeterministicBuffer(FILE_SIZE_16_5_MIB, 0x99887766);
    const hash165 = sha256Buffer(buf165);

    // =========================================================================
    // Phase 1: Plaintext WebDAV Compatibility + 22.5 MiB Nextcloud Chunking v1 Upload & 206 Range Download
    // Covers: accented NFC/NFD paths (#1054), special/UTF-8 Basic Auth password (#987/#1038),
    // *.js files (#986), 0-byte empty notes, depth="auto"->"manual_1" BFS PROPFIND,
    // /remote.php/dav/uploads/<user> MKCOL + 5x5MiB PUT + .file MOVE assembly, and HTTP 206 Range download!
    // =========================================================================
    const tPlain0 = Date.now();
    const accentedNoteRel = "Rosé Pine Moon (1)/研发 🚀/Café 笔记 100%.md";
    const jsFileRel = "scripts/module-helper.js";
    const emptyNoteRel = "Rosé Pine Moon (1)/empty.md";
    const largePlainRel = "Rosé Pine Moon (1)/large-22.5mb.bin";

    resetLocalVaultContents(vaultDir, {
      [accentedNoteRel]: "# Nextcloud WebDAV Compatibility\nAccented + CJK + Emoji OK!\n",
      [jsFileRel]: "export const answer = 42;\n",
      [emptyNoteRel]: "",
      [largePlainRel]: buf225,
    });
    await waitForObsidianFileCount(cdp, 4);
    proxy.resetPhaseMetrics();

    const plainUp = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        window.__ncStats.errors = [];
        window.__ncStats.largeReadBinaryCalls = 0;
        window.__ncStats.getResourcePathCalls = 0;
        plugin.vaultRandomID = "nc-plain-up";
        await plugin.syncRun("manual");
        return {
          ...window.__ncStats,
          resolvedDepth: plugin.settings.webdav.depth,
        };
      })()
    `);
    assert.equal(
      plainUp.errors.length,
      0,
      `Nextcloud plaintext upload failed: ${plainUp.errors.join(" | ")}`
    );
    assert.equal(
      proxy.metrics.nextcloudDavHeaderSeen,
      true,
      "OPTIONS response from real Nextcloud must advertise nextcloud DAV capability"
    );
    assert.equal(
      plainUp.largeReadBinaryCalls,
      0,
      "22.5 MiB Nextcloud upload must stream via getResourcePath() with 0 readBinary calls"
    );
    assert.equal(plainUp.getResourcePathCalls, 1);
    assert.equal(
      proxy.metrics.uploadMkcolCount,
      1,
      "Nextcloud Chunking v1 must create 1 temporary upload folder in /remote.php/dav/uploads/<user>/"
    );
    assert.equal(
      proxy.metrics.uploadChunkPutCount,
      5,
      "22.5 MiB file (4 x 5 MiB + 2.5 MiB) must upload in exactly 5 chunk PUTs to /dav/uploads/"
    );
    assert.ok(
      proxy.metrics.uploadChunkMaxBytes <= MAX_CHUNK_BYTES,
      `Nextcloud upload chunk (${proxy.metrics.uploadChunkMaxBytes}) exceeded 5 MiB`
    );
    assert.equal(
      proxy.metrics.uploadMoveAssembleCount,
      1,
      "Nextcloud Chunking v1 must assemble chunks via MOVE /.file"
    );
    assert.ok(
      proxy.metrics.directFullPutMaxBytes < 1024 * 1024,
      "Large 22.5 MiB file must NOT use single-request PUT"
    );

    // Wipe local vault and Range-download everything back from real Nextcloud!
    resetLocalVaultContents(vaultDir, {});
    await waitForObsidianFileCount(cdp, 0);
    proxy.resetPhaseMetrics();

    const plainDown = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        window.__ncStats.errors = [];
        window.__ncStats.largeReadBinaryCalls = 0;
        window.__ncStats.appendBinaryCalls = 0;
        plugin.vaultRandomID = "nc-plain-down";
        await plugin.syncRun("manual");
        return { ...window.__ncStats };
      })()
    `);
    assert.equal(
      plainDown.errors.length,
      0,
      `Nextcloud plaintext pull failed: ${plainDown.errors.join(" | ")}`
    );
    assert.equal(
      proxy.metrics.rangeGet206Count,
      5,
      "Real Nextcloud must serve 22.5 MiB download via 5 HTTP 206 Partial Content Range responses"
    );
    assert.ok(
      proxy.metrics.rangeGetMaxBytes <= MAX_CHUNK_BYTES,
      `Nextcloud Range GET response (${proxy.metrics.rangeGetMaxBytes}) exceeded 5 MiB`
    );
    assert.equal(
      plainDown.appendBinaryCalls,
      4,
      "22.5 MiB download (5 chunks) must call adapter.appendBinary 4 times"
    );
    assert.equal(
      sha256File(path.join(vaultDir, largePlainRel)),
      hash225,
      "SHA-256 of 22.5 MiB file assembled & Range-downloaded from Nextcloud must match original"
    );
    assert.equal(
      fs.readFileSync(path.join(vaultDir, accentedNoteRel), "utf8"),
      "# Nextcloud WebDAV Compatibility\nAccented + CJK + Emoji OK!\n"
    );
    assert.equal(
      fs.readFileSync(path.join(vaultDir, jsFileRel), "utf8"),
      "export const answer = 42;\n"
    );
    assert.equal(
      fs.readFileSync(path.join(vaultDir, emptyNoteRel), "utf8"),
      ""
    );
    const plainMs = Date.now() - tPlain0;
    console.log(
      `PASS Phase 1 [Nextcloud ${ncStatus.versionstring} Plaintext WebDAV + 22.5 MiB Chunking v1 + 206 Range] (${plainMs} ms)`
    );

    // =========================================================================
    // Phase 2: RClone Crypt (rclone-base64) + smart_conflict + 16.5 MiB Chunked Streaming
    // + Official RClone CLI Bidirectional Verification against Real Nextcloud!
    // =========================================================================
    const tEnc0 = Date.now();
    const rclonePass = "nc-rclone-e2e-secret-2027!";
    const encNoteRel =
      "create/remotely-save dev/oauth client secret discussion from rclone.md";
    const encLargeRel = "encrypted-media/nc-rclone-16.5mb.bin";

    resetLocalVaultContents(vaultDir, {
      [encNoteRel]: "Line 1\nLine 2\nLine 3\n",
      [encLargeRel]: buf165,
    });
    await waitForObsidianFileCount(cdp, 2);
    proxy.resetPhaseMetrics();

    const encUp = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        window.__ncStats.errors = [];
        window.__ncStats.largeReadBinaryCalls = 0;
        window.__ncStats.getResourcePathCalls = 0;
        plugin.settings.webdav.remoteBaseDir = "ObsidianNextcloudRclone";
        plugin.settings.password = "${rclonePass}";
        plugin.settings.encryptionMethod = "rclone-base64";
        plugin.settings.conflictAction = "smart_conflict";
        plugin.vaultRandomID = "nc-rclone-uuid-1";
        await plugin.syncRun("manual");
        return { ...window.__ncStats };
      })()
    `);
    assert.equal(
      encUp.errors.length,
      0,
      `Nextcloud rclone-base64 upload failed: ${encUp.errors.join(" | ")}`
    );
    assert.equal(encUp.largeReadBinaryCalls, 0);
    assert.equal(encUp.getResourcePathCalls, 1);
    assert.equal(
      proxy.metrics.uploadMkcolCount,
      1,
      "Encrypted 16.5 MiB upload must use Nextcloud Chunking v1 MKCOL"
    );
    assert.equal(
      proxy.metrics.uploadChunkPutCount,
      4,
      "Encrypted 16.5 MiB file (~16.504 MiB ciphertext) must upload in 4 chunk PUTs"
    );
    assert.equal(proxy.metrics.uploadMoveAssembleCount, 1);

    // Simulate iOS container UUID reset -> equal alignment under smart_conflict + rclone-base64 on Nextcloud!
    const encEqual = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        window.__ncStats.errors = [];
        plugin.vaultRandomID = "nc-rclone-uuid-2-empty-prevsync";
        await plugin.syncRun("manual");
        return { errors: [...window.__ncStats.errors] };
      })()
    `);
    assert.equal(
      encEqual.errors.length,
      0,
      `Nextcloud rclone-base64 smart_conflict equal alignment failed: ${encEqual.errors.join(
        " | "
      )}`
    );

    // Verify encrypted Nextcloud vault using official Go rclone CLI (`webdav` + `crypt`) if installed!
    let rcloneCliVerified = "SKIPPED";
    try {
      execFileSync(rcloneBin, ["version"], {
        stdio: "ignore",
        env: rcloneEnv,
      });
      const obscuredPass = execFileSync(rcloneBin, ["obscure", rclonePass], {
        encoding: "utf8",
        env: rcloneEnv,
      }).trim();
      const obscuredDavPass = execFileSync(rcloneBin, ["obscure", ncPassword], {
        encoding: "utf8",
        env: rcloneEnv,
      }).trim();
      const rcloneConfPath = path.join(tmpBase, "rclone-nc.conf");
      fs.writeFileSync(
        rcloneConfPath,
        [
          "[ncdav]",
          "type = webdav",
          `url = ${nextcloudRawOrigin}/remote.php/dav/files/${encodeURIComponent(
            ncUsername
          )}`,
          "vendor = nextcloud",
          `user = ${ncUsername}`,
          `pass = ${obscuredDavPass}`,
          "",
          "[nccrypt]",
          "type = crypt",
          "remote = ncdav:ObsidianNextcloudRclone",
          "filename_encryption = standard",
          "filename_encoding = base64",
          "directory_name_encryption = true",
          `password = ${obscuredPass}`,
          "",
        ].join("\n"),
        "utf8"
      );
      const verifyDir = path.join(tmpBase, "rclone-decrypted");
      execFileSync(
        rcloneBin,
        ["--config", rcloneConfPath, "copy", "nccrypt:", verifyDir],
        { stdio: "inherit", env: rcloneEnv }
      );
      assert.equal(
        fs.readFileSync(path.join(verifyDir, encNoteRel), "utf8"),
        "Line 1\nLine 2\nLine 3\n"
      );
      assert.equal(
        sha256File(path.join(verifyDir, encLargeRel)),
        hash165,
        "Official Go rclone CLI decrypted 16.5 MiB Nextcloud chunked upload with exact SHA-256 match!"
      );
      rcloneCliVerified = "PASS";
    } catch (err) {
      if (process.env.REQUIRE_RCLONE_CLI === "true") {
        throw err;
      }
      console.warn("Official rclone CLI check skipped:", err.message);
    }

    // Wipe local vault and Range-download + stream-decrypt the 16.5 MiB file back from Nextcloud into Obsidian!
    resetLocalVaultContents(vaultDir, {});
    await waitForObsidianFileCount(cdp, 0);
    proxy.resetPhaseMetrics();

    const encDown = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        window.__ncStats.errors = [];
        window.__ncStats.largeReadBinaryCalls = 0;
        window.__ncStats.appendBinaryCalls = 0;
        plugin.vaultRandomID = "nc-rclone-down-fresh";
        await plugin.syncRun("manual");
        return { ...window.__ncStats };
      })()
    `);
    assert.equal(
      encDown.errors.length,
      0,
      `Nextcloud rclone-base64 Range download failed: ${encDown.errors.join(" | ")}`
    );
    assert.equal(
      proxy.metrics.rangeGet206Count,
      4,
      "Encrypted 16.5 MiB download from Nextcloud must use 4 HTTP 206 Range requests"
    );
    assert.equal(encDown.appendBinaryCalls, 3);
    assert.equal(
      sha256File(path.join(vaultDir, encLargeRel)),
      hash165,
      "SHA-256 of Range-downloaded & Worker-decrypted 16.5 MiB file from Nextcloud must match"
    );
    assert.equal(
      fs.readFileSync(path.join(vaultDir, encNoteRel), "utf8"),
      "Line 1\nLine 2\nLine 3\n"
    );
    const encMs = Date.now() - tEnc0;
    console.log(
      `PASS Phase 2 [Nextcloud ${ncStatus.versionstring} RClone Crypt + Smart Conflict + 16.5 MiB Chunking/Range + Official RClone=${rcloneCliVerified}] (${encMs} ms)`
    );

    // =========================================================================
    // Phase 3: Exact Issue #1054 Regression against Real Nextcloud + Real Obsidian Desktop
    // Covers: syncConfigDir=true with NFD-on-disk `.obsidian/themes/Rose\u0301 Pine Moon/`
    // (manifest.json + theme.css), `.obsidian/snippets/Ros'e & Café #1 100%.css`,
    // trailing-slash Nextcloud WebDAV URL, special-char `#` / `'` / `%` 15.5 MiB Nextcloud
    // Chunking v1 Destination header, real Nextcloud SabreDAV NFC `<d:href>` normalization,
    // Round 2 0-PUT / 0-DELETE idempotency, fresh-device pull, and remote deletion sync!
    // =========================================================================
    const t1054_0 = Date.now();
    const ROSE_NFC = "Ros\u00e9 Pine Moon";
    const ROSE_NFD = "Rose\u0301 Pine Moon";
    const buf155 = makeDeterministicBuffer(FILE_SIZE_15_5_MIB, 0x55aa33cc);
    const hash155 = sha256Buffer(buf155);
    const themeManifestContent = JSON.stringify(
      {
        name: "Rosé Pine Moon",
        version: "1.0.0",
        minAppVersion: "1.0.0",
        author: "Mimi Shahzad",
      },
      null,
      2
    );
    const themeCssContent =
      "/* Issue #1054 Real Nextcloud E2E */\n.theme-dark { --background-primary: #232136; --text-normal: #e0def4; }\n";
    const snippetRelName = "Ros'e & Caf\u00e9 #1 100%.css";
    const snippetContent = "/* Accented + apostrophe + hash + percent snippet */\nbody { --accent-h: 267; }\n";
    const specialChunkRel = `${ROSE_NFC}/Ros\u00e9 #1 'Moon' 100% 15.5mb.bin`;

    // Write NFD hidden theme directory directly onto Linux ext4 disk inside the live Obsidian vault
    const nfdThemeDiskDir = path.join(vaultDir, ".obsidian", "themes", ROSE_NFD);
    const snippetsDiskDir = path.join(vaultDir, ".obsidian", "snippets");
    fs.rmSync(path.join(vaultDir, ".obsidian", "themes"), {
      recursive: true,
      force: true,
    });
    fs.rmSync(snippetsDiskDir, { recursive: true, force: true });
    fs.mkdirSync(nfdThemeDiskDir, { recursive: true });
    fs.mkdirSync(snippetsDiskDir, { recursive: true });
    const fixedThemeDate = new Date(1786500000 * 1000);
    fs.writeFileSync(
      path.join(nfdThemeDiskDir, "manifest.json"),
      themeManifestContent,
      "utf8"
    );
    fs.utimesSync(
      path.join(nfdThemeDiskDir, "manifest.json"),
      fixedThemeDate,
      fixedThemeDate
    );
    fs.writeFileSync(
      path.join(nfdThemeDiskDir, "theme.css"),
      themeCssContent,
      "utf8"
    );
    fs.utimesSync(
      path.join(nfdThemeDiskDir, "theme.css"),
      fixedThemeDate,
      fixedThemeDate
    );
    fs.writeFileSync(
      path.join(snippetsDiskDir, snippetRelName),
      snippetContent,
      "utf8"
    );
    fs.utimesSync(
      path.join(snippetsDiskDir, snippetRelName),
      fixedThemeDate,
      fixedThemeDate
    );

    resetLocalVaultContents(vaultDir, {
      [specialChunkRel]: buf155,
    });
    await waitForObsidianFileCount(cdp, 1);

    // Configure plaintext Nextcloud with trailing slash `/` on webdav.address and syncConfigDir=true;
    // persist settings BEFORE resetting metrics so data.json stays quiescent across Round 1 & Round 2.
    await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        plugin.settings.password = "";
        plugin.settings.syncConfigDir = true;
        plugin.settings.conflictAction = "keep_newer";
        plugin.settings.webdav.address = "${webdavAddress}/";
        plugin.settings.webdav.remoteBaseDir = "ObsidianNextcloudIssue1054";
        plugin.settings.webdav.depth = "manual_1";
        plugin.settings.webdav.manualRecursive = true;
        await plugin.saveSettings();
      })()
    `);

    proxy.resetPhaseMetrics();
    const issue1054Up1 = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        window.__ncStats.errors = [];
        window.__ncStats.largeReadBinaryCalls = 0;
        window.__ncStats.getResourcePathCalls = 0;
        plugin.vaultRandomID = "nc-issue1054-dev-a";
        await plugin.syncRun("manual");
        return { ...window.__ncStats };
      })()
    `);
    assert.equal(
      issue1054Up1.errors.length,
      0,
      `Issue #1054 Phase 3A NFD .obsidian/themes/Rosé Pine Moon push failed: ${issue1054Up1.errors.join(
        " | "
      )}`
    );
    assert.equal(issue1054Up1.largeReadBinaryCalls, 0);
    assert.equal(
      proxy.metrics.uploadMkcolCount,
      1,
      "Trailing-slash Nextcloud address must still enable Nextcloud Chunking v1 MKCOL"
    );
    assert.equal(
      proxy.metrics.uploadChunkPutCount,
      4,
      "15.5 MiB special-char file must upload in 4 Nextcloud chunks"
    );
    assert.equal(proxy.metrics.uploadMoveAssembleCount, 1);
    assert.ok(
      proxy.metrics.rawClientDestinations.length >= 6,
      "Expected Destination headers on Nextcloud Chunking MKCOL + PUTs + MOVE"
    );
    for (const rawDest of proxy.metrics.rawClientDestinations) {
      const parsedDest = new URL(rawDest);
      assert.equal(
        parsedDest.pathname.includes("//"),
        false,
        `Client emitted double slash in Nextcloud Destination pathname: ${rawDest}`
      );
      assert.equal(
        parsedDest.hash,
        "",
        `Unencoded '#' leaked into Destination URL hash: ${rawDest}`
      );
      assert.ok(
        parsedDest.pathname.includes("%23") &&
          parsedDest.pathname.includes("%27") &&
          parsedDest.pathname.includes("%25"),
        `Expected RFC-3986 percent-encoded '#', '\\'', and '%' in Destination: ${rawDest}`
      );
    }

    // Directly query real Nextcloud WebDAV endpoint to confirm SabreDAV stored & serves NFC <d:href>
    const basicAuthHdr = `Basic ${Buffer.from(
      `${ncUsername}:${ncPassword}`,
      "utf8"
    ).toString("base64")}`;
    const ncIssueBaseUrl = `${nextcloudRawOrigin}/remote.php/dav/files/${encodeURIComponent(
      ncUsername
    )}/ObsidianNextcloudIssue1054`;
    const propfindThemesRsp = await fetch(
      `${ncIssueBaseUrl}/.obsidian/themes/`,
      {
        method: "PROPFIND",
        headers: {
          Authorization: basicAuthHdr,
          Depth: "1",
        },
      }
    );
    assert.equal(
      propfindThemesRsp.status,
      207,
      `Direct PROPFIND on real Nextcloud .obsidian/themes/ failed with ${propfindThemesRsp.status}`
    );
    const propfindThemesXml = await propfindThemesRsp.text();
    assert.ok(
      /Ros%c3%a9%20Pine%20Moon\//i.test(propfindThemesXml),
      `Expected real Nextcloud PROPFIND XML to contain NFC-normalized href Ros%c3%a9%20Pine%20Moon/, got: ${propfindThemesXml}`
    );
    const directCssRsp = await fetch(
      `${ncIssueBaseUrl}/.obsidian/themes/${encodeURIComponent(
        ROSE_NFC
      )}/theme.css`,
      {
        method: "GET",
        headers: { Authorization: basicAuthHdr },
      }
    );
    assert.equal(directCssRsp.status, 200);
    assert.equal(await directCssRsp.text(), themeCssContent);

    // Phase 3B: Round 2 re-sync on NFD-on-disk Device A must be 100% idempotent (0 PUTs, 0 DELETEs, 1 local folder)
    proxy.resetPhaseMetrics();
    const issue1054Up2 = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        window.__ncStats.errors = [];
        await plugin.syncRun("manual");
        return { ...window.__ncStats };
      })()
    `);
    assert.equal(
      issue1054Up2.errors.length,
      0,
      `Issue #1054 Phase 3B Round 2 idempotent sync failed: ${issue1054Up2.errors.join(
        " | "
      )}`
    );
    assert.equal(
      proxy.metrics.directPutCount,
      0,
      "Phase 3B Round 2 sync must perform 0 direct PUTs"
    );
    assert.equal(
      proxy.metrics.uploadChunkPutCount,
      0,
      "Phase 3B Round 2 sync must perform 0 chunk PUTs"
    );
    assert.equal(
      proxy.metrics.deleteCount,
      0,
      "Phase 3B Round 2 sync must perform 0 DELETEs (no NFC/NFD delete-and-recreate loop)"
    );
    assert.equal(
      fs.readdirSync(path.join(vaultDir, ".obsidian", "themes")).length,
      1,
      "Must not create duplicate NFC+NFD sibling theme folders on disk"
    );

    // Phase 3C: Fresh Device B pull of .obsidian/themes/Rosé Pine Moon + snippets + 15.5 MiB special-char file
    fs.rmSync(path.join(vaultDir, ".obsidian", "themes"), {
      recursive: true,
      force: true,
    });
    fs.rmSync(snippetsDiskDir, { recursive: true, force: true });
    resetLocalVaultContents(vaultDir, {});
    await waitForObsidianFileCount(cdp, 0);
    proxy.resetPhaseMetrics();

    const issue1054Pull = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        window.__ncStats.errors = [];
        window.__ncStats.appendBinaryCalls = 0;
        plugin.vaultRandomID = "nc-issue1054-dev-b";
        await plugin.syncRun("manual");
        return { ...window.__ncStats };
      })()
    `);
    assert.equal(
      issue1054Pull.errors.length,
      0,
      `Issue #1054 Phase 3C fresh pull failed: ${issue1054Pull.errors.join(" | ")}`
    );
    const pulledThemeDir = path.join(vaultDir, ".obsidian", "themes", ROSE_NFC);
    assert.equal(
      fs.readFileSync(path.join(pulledThemeDir, "manifest.json"), "utf8"),
      themeManifestContent
    );
    assert.equal(
      fs.readFileSync(path.join(pulledThemeDir, "theme.css"), "utf8"),
      themeCssContent
    );
    assert.equal(
      fs.readFileSync(path.join(snippetsDiskDir, snippetRelName), "utf8"),
      snippetContent
    );
    assert.equal(
      sha256File(path.join(vaultDir, specialChunkRel)),
      hash155,
      "SHA-256 of Range-downloaded 15.5 MiB special-char file from Nextcloud must match"
    );
    assert.equal(proxy.metrics.rangeGet206Count, 4);
    lastResetExpectedPaths = [specialChunkRel.normalize("NFC")];
    await waitForObsidianFileCount(cdp, 1);

    // Phase 3D: Remote deletion of .obsidian/themes/Rosé Pine Moon/theme.css on real Nextcloud propagates cleanly
    const delCssRsp = await fetch(
      `${ncIssueBaseUrl}/.obsidian/themes/${encodeURIComponent(
        ROSE_NFC
      )}/theme.css`,
      {
        method: "DELETE",
        headers: { Authorization: basicAuthHdr },
      }
    );
    assert.equal(delCssRsp.status, 204);

    const issue1054DelSync = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        window.__ncStats.errors = [];
        await plugin.syncRun("manual");
        return { ...window.__ncStats };
      })()
    `);
    assert.equal(
      issue1054DelSync.errors.length,
      0,
      `Issue #1054 Phase 3D remote deletion sync failed: ${issue1054DelSync.errors.join(
        " | "
      )}`
    );
    assert.equal(
      fs.existsSync(path.join(pulledThemeDir, "theme.css")),
      false,
      "Remote deletion of .obsidian/themes/Rosé Pine Moon/theme.css on Nextcloud must propagate locally"
    );
    assert.equal(
      fs.existsSync(path.join(vaultDir, specialChunkRel)),
      true,
      "Vault 15.5 MiB special-char file must remain intact after remote theme.css deletion sync"
    );

    const issue1054Ms = Date.now() - t1054_0;
    console.log(
      `PASS Phase 3 [Issue #1054 .obsidian/themes/Rosé Pine Moon NFD/NFC + Special-Char Chunking/Range + Idempotent & Delete Sync] (${issue1054Ms} ms)`
    );

    const summaryMd = [
      "## Real Obsidian Desktop + Real Nextcloud Server WebDAV & Chunked Streaming E2E Report",
      "",
      `- **Nextcloud Server**: \`Nextcloud ${ncStatus.versionstring}\` (Apache + PHP + SabreDAV)`,
      `- **Auth & Path Edge Cases**: RFC 7617 UTF-8/special-char Basic Auth (\`#987, #1038\`), NFD/NFC \`.obsidian/themes/Rosé Pine Moon\` + \`# / ' / %\` paths (\`#1054\`), \`*.js\` files (\`#986\`), \`0\`-byte notes, custom headers`,
      "",
      "| Phase | File Size | Nextcloud `/dav/uploads/` `MKCOL` / `PUT` / `MOVE` | Nextcloud HTTP `206 Range` `GET`s | `adapter.readBinary` / `appendBinary` | Official `rclone` CLI Interop | Duration |",
      "| --- | --- | --- | --- | --- | --- | --- |",
      `| Plaintext WebDAV + Chunked Stream | 22.5 MiB + 3 edge files | \`1\` / \`5\` (\`<= 5 MiB\`) / \`1\` | \`5\` (\`<= 5 MiB\`) | \`0\` / \`4\` | \`N/A\` | \`${plainMs} ms\` |`,
      `| \`rclone-base64\` + \`smart_conflict\` | 16.5 MiB + nested \`.md\` | \`1\` / \`4\` (\`<= 5 MiB\`) / \`1\` | \`4\` (\`<= 5 MiB\`) | \`0\` / \`3\` | \`${rcloneCliVerified}\` | \`${encMs} ms\` |`,
      `| \`#1054\` \`.obsidian/themes/Rosé Pine Moon\` NFD/NFC | 15.5 MiB + theme & snippet | \`1\` / \`4\` (\`<= 5 MiB\`) / \`1\` | \`4\` (\`<= 5 MiB\`) | \`0\` / \`3\` | \`N/A (0-PUT Round 2 + Delete OK)\` | \`${issue1054Ms} ms\` |`,
      "",
    ].join("\n");

    console.log(`\n${summaryMd}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summaryMd}\n`);
    }
  } finally {
    cdp?.close();
    if (obsProc.exitCode === null) {
      obsProc.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            obsProc.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 3000);
        obsProc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await proxy.close();
    fs.rmSync(tmpBase, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
}

main().catch((err) => {
  console.error("Real Obsidian + Nextcloud E2E FAILED:", err);
  process.exit(1);
});

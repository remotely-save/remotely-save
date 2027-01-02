import {
  OfficialRcloneClient,
  assertFileMapsEqual,
  ensureE2EBinaries,
  getE2ETmpRoot,
  getFreePort,
  makeDeterministicBuffer,
  sha256Buffer,
  sha256File,
  snapshotVisibleTree,
  startApacheDigestWebdavServer,
  startAzuriteServer,
  startDufsServer,
  startKoofrContractServer,
  startVercelEmulateGoogleServer,
  startVersityGwServer,
  startWebdisServer,
  waitNextWallClockSecond,
} from "./e2eServerHarness.mjs";

import { strict as assert } from "assert";
import { spawn } from "child_process";
import fs from "fs";
import path from "path";

const FILE_SIZE_16_5_MIB = 16 * 1024 * 1024 + 512 * 1024; // 17,301,504 bytes (3 x 5 MiB + 1.5 MiB)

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

  async evaluate(expression) {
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
            String(t.url).includes("index.html")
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
  let sec = 1785000000;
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

async function main() {
  const repoRoot = process.cwd();
  for (const asset of ["main.js", "manifest.json", "styles.css"]) {
    assert.ok(
      fs.existsSync(path.join(repoRoot, asset)),
      `Missing built plugin asset ${asset} in ${repoRoot} (run 'npm run build' first)`
    );
  }

  const obsidianBin =
    process.env.OBSIDIAN_BINARY ||
    (fs.existsSync("/opt/Obsidian/obsidian")
      ? "/opt/Obsidian/obsidian"
      : "obsidian");

  const bins = ensureE2EBinaries();
  const s3Server = await startVersityGwServer({
    versitygwBin: bins.versitygwBin,
  });
  const davServer = await startDufsServer({
    dufsBin: bins.dufsBin,
    pathPrefix: "/dav-obs",
  });
  const apacheDigestServer = await startApacheDigestWebdavServer({
    apache2Bin: bins.apache2Bin,
    pathPrefix: "/apache-digest-obs",
  });
  const webdisServer = await startWebdisServer({
    redisServerBin: bins.redisServerBin,
    webdisBin: bins.webdisBin,
  });
  const azuriteServer = await startAzuriteServer({
    azuriteBin: bins.azuriteBin,
  });
  const azureObsContainer = "obs-real-azbkt";
  const azureObsSasUrl =
    await azuriteServer.ensureContainerSasUrl(azureObsContainer);
  const koofrServer = await startKoofrContractServer();
  const googleServer = await startVercelEmulateGoogleServer({
    emulateBin: bins.emulateBin,
  });
  const rcloneCli = new OfficialRcloneClient(bins.rcloneBin);

  const tmpBase = fs.mkdtempSync(
    path.join(getE2ETmpRoot(), "obsidian-all-real-e2e-")
  );
  const xdgConfigDir = path.join(tmpBase, "xdg-config");
  const vaultDir = path.join(tmpBase, "ObsidianRealE2EVault");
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

  s3Server.ensureBucket("obs-real-bkt");

  fs.writeFileSync(
    path.join(vaultDir, ".obsidian", "community-plugins.json"),
    JSON.stringify(["remotely-save"])
  );
  fs.writeFileSync(
    path.join(pluginDir, "data.json"),
    JSON.stringify(
      {
        s3: {
          s3Endpoint: s3Server.endpoint,
          s3Region: s3Server.region,
          s3AccessKeyID: s3Server.accessKey,
          s3SecretAccessKey: s3Server.secretKey,
          s3BucketName: "obs-real-bkt",
          bypassCorsLocally: true,
          partsConcurrency: 2,
          forcePathStyle: true,
          remotePrefix: "obs-s3-pfx/vault/",
          useAccurateMTime: false,
          generateFolderObject: false,
        },
        webdav: {
          address: davServer.address,
          username: davServer.username,
          password: davServer.password,
          authType: "basic",
          depth: "manual_1",
          manualRecursive: true,
          remoteBaseDir: "obs-dav-pfx/vault",
          customHeaders: "",
        },
        webdis: {
          address: webdisServer.address,
          username: webdisServer.username,
          password: webdisServer.password,
          remoteBaseDir: "obs-webdis-pfx/vault",
        },
        azureblobstorage: {
          containerSasUrl: azureObsSasUrl,
          containerName: azureObsContainer,
          remotePrefix: "obs-azure-pfx/vault/",
          generateFolderObject: false,
          partsConcurrency: 2,
          kind: "azureblobstorage",
        },
        koofr: {
          api: koofrServer.api,
          accessToken: koofrServer.accessToken,
          refreshToken: koofrServer.refreshToken,
          accessTokenExpiresInMs: 3600000,
          accessTokenExpiresAtTimeMs: Date.now() + 3600000,
          remoteBaseDir: "obs-koofr-pfx/vault",
          scope: "public",
          mountID: "",
          kind: "koofr",
        },
        googledrive: {
          apiBaseUrl: googleServer.apiBaseUrl,
          oauthBaseUrl: googleServer.oauthBaseUrl,
          accessToken: googleServer.accessToken,
          refreshToken: googleServer.refreshToken,
          accessTokenExpiresInMs: 3600000,
          accessTokenExpiresAtTimeMs: Date.now() + 3600000,
          remoteBaseDir: "obs-gdrive-pfx/vault",
          scope: "https://www.googleapis.com/auth/drive.file",
          kind: "googledrive",
        },
        pro: {
          refreshToken: "obs-e2e-pro-refresh",
          accessToken: "obs-e2e-pro-access",
          accessTokenExpiresInMs: 3600000,
          accessTokenExpiresAtTimeMs: Date.now() + 3600000,
          enabledProFeatures: [
            {
              featureName: "feature-azure_blob_storage",
              enableAtTimeMs: Date.now() - 60000,
              expireAtTimeMs: Date.now() + 30 * 86400000,
            },
            {
              featureName: "feature-koofr",
              enableAtTimeMs: Date.now() - 60000,
              expireAtTimeMs: Date.now() + 30 * 86400000,
            },
            {
              featureName: "feature-google_drive",
              enableAtTimeMs: Date.now() - 60000,
              expireAtTimeMs: Date.now() + 30 * 86400000,
            },
          ],
        },
        serviceType: "s3",
        password: "",
        encryptionMethod: "rclone-base64",
        agreeToUseSyncV3: true,
        concurrency: 2,
        protectModifyPercentage: 100,
        syncConfigDir: false,
        syncBookmarks: false,
        enableStatusBarInfo: true,
      },
      null,
      2
    )
  );

  const vaultId = "obsreale2e778899";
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

  const debugPort = await getFreePort();
  console.log(
    `Launching real Obsidian Desktop (${obsidianBin}) on CDP port ${debugPort}...`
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
    let runtimeInfo;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const target = await waitForVaultCdpTarget(debugPort, 45000);
      cdp?.close();
      cdp = new CdpClient(target.webSocketDebuggerUrl);
      await cdp.connect();
      try {
        runtimeInfo = await cdp.evaluate(`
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

            const adapter = window.app.vault.adapter;
            window.__rsRealStats = {
              largeReadBinaryCalls: 0,
              getResourcePathCalls: 0,
              appendBinaryCalls: 0,
              errors: [],
            };
            const origConsoleError = console.error.bind(console);
            console.error = (...args) => {
              window.__rsRealStats.errors.push(
                args.map((a) => (a instanceof Error ? a.stack || a.message : String(a))).join(" ")
              );
              origConsoleError(...args);
            };
            const origReadBinary = adapter.readBinary.bind(adapter);
            adapter.readBinary = async (p, ...rest) => {
              if (String(p).includes("16.5mb")) window.__rsRealStats.largeReadBinaryCalls += 1;
              return await origReadBinary(p, ...rest);
            };
            const origGetResourcePath = adapter.getResourcePath.bind(adapter);
            adapter.getResourcePath = (p, ...rest) => {
              if (String(p).includes("16.5mb")) window.__rsRealStats.getResourcePathCalls += 1;
              return origGetResourcePath(p, ...rest);
            };
            const origAppendBinary = adapter.appendBinary.bind(adapter);
            adapter.appendBinary = async (p, d, ...rest) => {
              window.__rsRealStats.appendBinaryCalls += 1;
              return await origAppendBinary(p, d, ...rest);
            };

            return {
              pluginVersion: plugin.manifest.version,
              userAgent: navigator.userAgent,
            };
          })()
        `);
        break;
      } catch (err) {
        if (
          attempt < 4 &&
          String(err?.message || err).includes("Execution context was destroyed")
        ) {
          await new Promise((r) => setTimeout(r, 600));
          continue;
        }
        throw err;
      }
    }
    console.log("Connected to real Obsidian Desktop:", runtimeInfo);

    const largeUpBuf = makeDeterministicBuffer(FILE_SIZE_16_5_MIB, 0x13572468);
    const largeUpHash = sha256Buffer(largeUpBuf);
    const largeRcloneBuf = makeDeterministicBuffer(
      FILE_SIZE_16_5_MIB,
      0x97538642
    );
    const largeRcloneHash = sha256Buffer(largeRcloneBuf);

    const backends = [
      "s3",
      "webdav",
      "webdav-apache-digest",
      "webdis",
      "azureblobstorage",
      "koofr",
      "googledrive",
    ];
    const reportRows = [];

    for (const backend of backends) {
      const effectiveServiceType =
        backend === "webdav-apache-digest" ? "webdav" : backend;
      const supportsLargeStreaming = backend !== "koofr";
      // 1) Plaintext + OpenSSL quick smoke inside real Obsidian
      for (const mode of ["plaintext", "openssl"]) {
        const prefixSub = `${backend}-${mode}-pfx/vault`;
        resetLocalVaultContents(vaultDir, {
          "note 100% 🚀.md": `# ${backend} ${mode}\nHello from real Obsidian!\n`,
          "nested 目录/empty.md": "",
        });
        await waitForObsidianFileCount(cdp, 2);

        const password = mode === "plaintext" ? "" : `obs-openssl-${backend}`;
        const encMethod = mode === "openssl" ? "openssl-base64" : "rclone-base64";
        const davAddr =
          backend === "webdav-apache-digest"
            ? apacheDigestServer.address
            : davServer.address;
        const davUser =
          backend === "webdav-apache-digest"
            ? apacheDigestServer.username
            : davServer.username;
        const davPass =
          backend === "webdav-apache-digest"
            ? apacheDigestServer.password
            : davServer.password;
        const davAuth = backend === "webdav-apache-digest" ? "digest" : "basic";
        const runRes = await cdp.evaluate(`
          (async () => {
            const plugin = window.app.plugins.plugins["remotely-save"];
            window.__rsRealStats.errors = [];
            plugin.settings.serviceType = ${JSON.stringify(effectiveServiceType)};
            plugin.settings.password = ${JSON.stringify(password)};
            plugin.settings.encryptionMethod = ${JSON.stringify(encMethod)};
            if (${JSON.stringify(backend)} === "s3") {
              plugin.settings.s3.remotePrefix = ${JSON.stringify(`${prefixSub}/`)};
            } else if (${JSON.stringify(effectiveServiceType)} === "webdav") {
              plugin.settings.webdav.address = ${JSON.stringify(davAddr)};
              plugin.settings.webdav.username = ${JSON.stringify(davUser)};
              plugin.settings.webdav.password = ${JSON.stringify(davPass)};
              plugin.settings.webdav.authType = ${JSON.stringify(davAuth)};
              plugin.settings.webdav.remoteBaseDir = ${JSON.stringify(prefixSub)};
            } else if (${JSON.stringify(backend)} === "webdis") {
              plugin.settings.webdis.remoteBaseDir = ${JSON.stringify(prefixSub)};
            } else if (${JSON.stringify(backend)} === "azureblobstorage") {
              plugin.settings.azureblobstorage.remotePrefix = ${JSON.stringify(`${prefixSub}/`)};
            } else if (${JSON.stringify(backend)} === "koofr") {
              plugin.settings.koofr.remoteBaseDir = ${JSON.stringify(prefixSub)};
            } else if (${JSON.stringify(backend)} === "googledrive") {
              plugin.settings.googledrive.remoteBaseDir = ${JSON.stringify(prefixSub)};
            }
            plugin.vaultRandomID = ${JSON.stringify(`obs-vid-${backend}-${mode}-up`)};
            await plugin.syncRun("manual");
            return { errors: [...window.__rsRealStats.errors] };
          })()
        `);
        assert.equal(
          runRes.errors.length,
          0,
          `Real Obsidian [${backend}|${mode}] upload errors: ${runRes.errors.join(" | ")}`
        );

        // Wipe local files and pull back from the real server into real Obsidian!
        resetLocalVaultContents(vaultDir, {});
        await waitForObsidianFileCount(cdp, 0);
        const pullRes = await cdp.evaluate(`
          (async () => {
            const plugin = window.app.plugins.plugins["remotely-save"];
            window.__rsRealStats.errors = [];
            plugin.vaultRandomID = "obs-vid-${backend}-${mode}-down";
            await plugin.syncRun("manual");
            return { errors: [...window.__rsRealStats.errors] };
          })()
        `);
        assert.equal(
          pullRes.errors.length,
          0,
          `Real Obsidian [${backend}|${mode}] pull errors: ${pullRes.errors.join(" | ")}`
        );
        assert.equal(
          fs.readFileSync(path.join(vaultDir, "note 100% 🚀.md"), "utf8"),
          `# ${backend} ${mode}\nHello from real Obsidian!\n`
        );
        assert.equal(
          fs.readFileSync(path.join(vaultDir, "nested 目录/empty.md"), "utf8"),
          ""
        );
        console.log(`PASS Real Obsidian [${backend.toUpperCase()} | ${mode}]`);
      }

      // 2) Full rclone-base64 + (16.5 MiB Streaming or 256 KiB multi-block for Koofr) + Official RClone CLI Interop inside Real Obsidian!
      const t0 = Date.now();
      const rclonePass = `obs-rclone-pass-${backend}!2027`;
      const rclonePfx = `${backend}-rclone-pfx/vault`;
      const koofrUpBuf = makeDeterministicBuffer(256 * 1024, 0x24681357);
      const koofrUpHash = sha256Buffer(koofrUpBuf);
      const koofrRcloneBuf = makeDeterministicBuffer(256 * 1024, 0x86429753);
      const koofrRcloneHash = sha256Buffer(koofrRcloneBuf);
      const upRelBinPath = supportsLargeStreaming
        ? "large/obs-up-16.5mb.bin"
        : "large/obs-up-256kb.bin";
      const rcloneRelBinName = supportsLargeStreaming
        ? "rclone-16.5mb.bin"
        : "rclone-256kb.bin";

      resetLocalVaultContents(vaultDir, {
        "研发 🚀/笔记 100%.md": `Initial Obsidian rclone note on ${backend}\n`,
        [upRelBinPath]: supportsLargeStreaming ? largeUpBuf : koofrUpBuf,
      });
      await waitForObsidianFileCount(cdp, 2);

      const davAddrRclone =
        backend === "webdav-apache-digest"
          ? apacheDigestServer.address
          : davServer.address;
      const davUserRclone =
        backend === "webdav-apache-digest"
          ? apacheDigestServer.username
          : davServer.username;
      const davPassRclone =
        backend === "webdav-apache-digest"
          ? apacheDigestServer.password
          : davServer.password;
      const davAuthRclone =
        backend === "webdav-apache-digest" ? "digest" : "basic";
      const upStats = await cdp.evaluate(`
        (async () => {
          const plugin = window.app.plugins.plugins["remotely-save"];
          window.__rsRealStats.errors = [];
          window.__rsRealStats.largeReadBinaryCalls = 0;
          window.__rsRealStats.getResourcePathCalls = 0;
          window.__rsRealStats.appendBinaryCalls = 0;
          plugin.settings.serviceType = ${JSON.stringify(effectiveServiceType)};
          plugin.settings.password = ${JSON.stringify(rclonePass)};
          plugin.settings.encryptionMethod = "rclone-base64";
          if (${JSON.stringify(backend)} === "s3") {
            plugin.settings.s3.remotePrefix = ${JSON.stringify(`${rclonePfx}/`)};
          } else if (${JSON.stringify(effectiveServiceType)} === "webdav") {
            plugin.settings.webdav.address = ${JSON.stringify(davAddrRclone)};
            plugin.settings.webdav.username = ${JSON.stringify(davUserRclone)};
            plugin.settings.webdav.password = ${JSON.stringify(davPassRclone)};
            plugin.settings.webdav.authType = ${JSON.stringify(davAuthRclone)};
            plugin.settings.webdav.remoteBaseDir = ${JSON.stringify(rclonePfx)};
          } else if (${JSON.stringify(backend)} === "webdis") {
            plugin.settings.webdis.remoteBaseDir = ${JSON.stringify(rclonePfx)};
          } else if (${JSON.stringify(backend)} === "azureblobstorage") {
            plugin.settings.azureblobstorage.remotePrefix = ${JSON.stringify(`${rclonePfx}/`)};
          } else if (${JSON.stringify(backend)} === "koofr") {
            plugin.settings.koofr.remoteBaseDir = ${JSON.stringify(rclonePfx)};
          } else if (${JSON.stringify(backend)} === "googledrive") {
            plugin.settings.googledrive.remoteBaseDir = ${JSON.stringify(rclonePfx)};
          }
          plugin.vaultRandomID = ${JSON.stringify(`obs-vid-${backend}-rclone-1`)};
          await plugin.syncRun("manual");
          return { ...window.__rsRealStats };
        })()
      `);
      assert.equal(
        upStats.errors.length,
        0,
        `Real Obsidian [${backend}|rclone] push failed: ${upStats.errors.join(" | ")}`
      );
      if (supportsLargeStreaming) {
        assert.equal(upStats.largeReadBinaryCalls, 0);
        assert.equal(upStats.getResourcePathCalls, 1);
      }

      // Verify with official rclone CLI AND mutate server using official rclone CLI
      await waitNextWallClockSecond();
      const verifyDir = path.join(tmpBase, `verify-${backend}`);
      const stageDir = path.join(tmpBase, `stage-${backend}`);
      fs.mkdirSync(path.join(stageDir, "rclone官方目录 🚀"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(stageDir, "rclone官方目录 🚀", rcloneRelBinName),
        supportsLargeStreaming ? largeRcloneBuf : koofrRcloneBuf
      );
      fs.mkdirSync(path.join(stageDir, "研发 🚀"), { recursive: true });
      fs.writeFileSync(
        path.join(stageDir, "研发 🚀", "笔记 100%.md"),
        `Updated by official rclone CLI on ${backend}!\n`,
        "utf8"
      );

      if (backend === "s3") {
        const conf = rcloneCli.createS3CryptConfig({
          s3Server,
          bucketName: "obs-real-bkt",
          remotePrefix: rclonePfx,
          cryptPassword: rclonePass,
        });
        rcloneCli.decryptRemoteToDir(conf, verifyDir);
        assertFileMapsEqual(
          snapshotVisibleTree(verifyDir).files,
          snapshotVisibleTree(vaultDir).files,
          `Real Obsidian [${backend}|rclone] -> official rclone decrypt`
        );
        rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
      } else if (backend === "webdav") {
        const conf = rcloneCli.createWebdavCryptConfig({
          davServer,
          remoteBaseDir: rclonePfx,
          cryptPassword: rclonePass,
        });
        rcloneCli.decryptRemoteToDir(conf, verifyDir);
        assertFileMapsEqual(
          snapshotVisibleTree(verifyDir).files,
          snapshotVisibleTree(vaultDir).files,
          `Real Obsidian [${backend}|rclone] -> official rclone decrypt`
        );
        rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
      } else if (backend === "webdav-apache-digest") {
        const conf = rcloneCli.createLocalDirCryptConfig({
          cipherDir: path.join(apacheDigestServer.rootDir, rclonePfx),
          cryptPassword: rclonePass,
        });
        rcloneCli.decryptRemoteToDir(conf, verifyDir);
        assertFileMapsEqual(
          snapshotVisibleTree(verifyDir).files,
          snapshotVisibleTree(vaultDir).files,
          `Real Obsidian [webdav-apache-digest|rclone] -> official rclone decrypt`
        );
        const newerDt = new Date(Date.now() + 2000);
        for (const sf of [
          path.join(stageDir, "rclone官方目录 🚀", "rclone-16.5mb.bin"),
          path.join(stageDir, "研发 🚀", "笔记 100%.md"),
        ]) {
          fs.utimesSync(sf, newerDt, newerDt);
        }
        rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
        apacheDigestServer.fixPermissions?.();
      } else if (backend === "webdis") {
        const cipherDir = path.join(tmpBase, "webdis-obs-cipher");
        await webdisServer.exportNamespaceToDir(rclonePfx, cipherDir);
        const conf = rcloneCli.createLocalDirCryptConfig({
          cipherDir,
          cryptPassword: rclonePass,
        });
        rcloneCli.decryptRemoteToDir(conf, verifyDir);
        assertFileMapsEqual(
          snapshotVisibleTree(verifyDir).files,
          snapshotVisibleTree(vaultDir).files,
          `Real Obsidian [webdis|rclone] -> official rclone decrypt`
        );
        const stageFiles = [
          path.join(stageDir, "rclone官方目录 🚀", "rclone-16.5mb.bin"),
          path.join(stageDir, "研发 🚀", "笔记 100%.md"),
        ];
        const newerDt = new Date(1799500000000);
        for (const sf of stageFiles) {
          fs.utimesSync(sf, newerDt, newerDt);
        }
        rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
        await webdisServer.importDirToNamespace(cipherDir, rclonePfx);
      } else if (backend === "azureblobstorage") {
        const conf = rcloneCli.createAzureBlobCryptConfig({
          containerSasUrl: azureObsSasUrl,
          containerName: azureObsContainer,
          remotePrefix: rclonePfx,
          cryptPassword: rclonePass,
        });
        rcloneCli.decryptRemoteToDir(conf, verifyDir);
        assertFileMapsEqual(
          snapshotVisibleTree(verifyDir).files,
          snapshotVisibleTree(vaultDir).files,
          `Real Obsidian [azureblobstorage|rclone] -> official rclone decrypt`
        );
        const newerDt = new Date(1799500000000);
        for (const sf of [
          path.join(stageDir, "rclone官方目录 🚀", "rclone-16.5mb.bin"),
          path.join(stageDir, "研发 🚀", "笔记 100%.md"),
        ]) {
          fs.utimesSync(sf, newerDt, newerDt);
        }
        rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
      } else if (backend === "koofr") {
        const cipherDir = path.join(tmpBase, "koofr-obs-cipher");
        koofrServer.exportPrefixToDir(rclonePfx, cipherDir);
        const conf = rcloneCli.createLocalDirCryptConfig({
          cipherDir,
          cryptPassword: rclonePass,
        });
        rcloneCli.decryptRemoteToDir(conf, verifyDir);
        assertFileMapsEqual(
          snapshotVisibleTree(verifyDir).files,
          snapshotVisibleTree(vaultDir).files,
          `Real Obsidian [koofr|rclone] -> official rclone decrypt`
        );
        const newerDt = new Date(1799500000000);
        for (const sf of [
          path.join(stageDir, "rclone官方目录 🚀", rcloneRelBinName),
          path.join(stageDir, "研发 🚀", "笔记 100%.md"),
        ]) {
          fs.utimesSync(sf, newerDt, newerDt);
        }
        rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
        koofrServer.importDirToPrefix(cipherDir, rclonePfx);
      } else if (backend === "googledrive") {
        const cipherDir = path.join(tmpBase, "gdrive-obs-cipher");
        await googleServer.exportFolderToDir(rclonePfx, cipherDir);
        const conf = rcloneCli.createLocalDirCryptConfig({
          cipherDir,
          cryptPassword: rclonePass,
        });
        rcloneCli.decryptRemoteToDir(conf, verifyDir);
        assertFileMapsEqual(
          snapshotVisibleTree(verifyDir).files,
          snapshotVisibleTree(vaultDir).files,
          `Real Obsidian [googledrive|rclone] -> official rclone decrypt`
        );
        const newerDt = new Date(1799500000000);
        for (const sf of [
          path.join(stageDir, "rclone官方目录 🚀", rcloneRelBinName),
          path.join(stageDir, "研发 🚀", "笔记 100%.md"),
        ]) {
          fs.utimesSync(sf, newerDt, newerDt);
        }
        rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
        await googleServer.importDirToFolder(cipherDir, rclonePfx);
      }

      // Real Obsidian syncs incremental changes + downloads official-rclone file!
      const downStats = await cdp.evaluate(`
        (async () => {
          const plugin = window.app.plugins.plugins["remotely-save"];
          window.__rsRealStats.errors = [];
          window.__rsRealStats.largeReadBinaryCalls = 0;
          window.__rsRealStats.appendBinaryCalls = 0;
          await plugin.syncRun("manual");
          return { ...window.__rsRealStats };
        })()
      `);
      assert.equal(
        downStats.errors.length,
        0,
        `Real Obsidian [${backend}|rclone] pull from official rclone failed: ${downStats.errors.join(
          " | "
        )}`
      );
      if (supportsLargeStreaming) {
        assert.equal(downStats.largeReadBinaryCalls, 0);
        assert.equal(
          downStats.appendBinaryCalls,
          3,
          `Real Obsidian [${backend}|rclone] expected 3 appendBinary calls for 16.5 MiB stream pull`
        );
      }
      assert.equal(
        fs.readFileSync(path.join(vaultDir, "研发 🚀/笔记 100%.md"), "utf8"),
        `Updated by official rclone CLI on ${backend}!\n`
      );
      assert.equal(
        sha256File(path.join(vaultDir, upRelBinPath)),
        supportsLargeStreaming ? largeUpHash : koofrUpHash
      );
      assert.equal(
        sha256File(path.join(vaultDir, "rclone官方目录 🚀", rcloneRelBinName)),
        supportsLargeStreaming ? largeRcloneHash : koofrRcloneHash
      );

      const ms = Date.now() - t0;
      const streamCol = supportsLargeStreaming
        ? "`0` `readBinary` / `3` `appendBinary`"
        : "`256 KiB` whole-file (`N/A` streaming)";
      console.log(
        `PASS Real Obsidian [${backend.toUpperCase()} | rclone-base64 + Official RClone CLI] (${ms} ms)`
      );
      reportRows.push(
        `| \`${backend.toUpperCase()}\` | \`Plaintext\`, \`openssl-base64\`, \`rclone-base64\` | \`${rclonePfx}\` | ${streamCol} | \`PASS\` | \`${ms} ms\` |`
      );
    }

    const summaryMd = [
      "## Real Obsidian Desktop + All 7 Servers (VersityGW S3 / Dufs WebDAV / Apache Digest WebDAV / Webdis+Redis / Microsoft Azurite / Koofr Contract / Vercel Emulate Google Drive) E2E Report",
      "",
      `- **Obsidian Runtime**: \`${runtimeInfo.userAgent}\``,
      `- **Plugin Version**: \`${runtimeInfo.pluginVersion}\``,
      "",
      "| Backend Server | Modes Verified | Prefix Directory | 16.5 MiB Stream Calls | Official `rclone` Bidirectional Crypt | Duration |",
      "| --- | --- | --- | --- | --- | --- |",
      ...reportRows,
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
    rcloneCli.close();
    await googleServer.close();
    await koofrServer.close();
    await azuriteServer.close();
    await webdisServer.close();
    await apacheDigestServer.close();
    await davServer.close();
    await s3Server.close();
    fs.rmSync(tmpBase, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Real Obsidian All-Servers E2E FAILED:", err);
    process.exit(1);
  });

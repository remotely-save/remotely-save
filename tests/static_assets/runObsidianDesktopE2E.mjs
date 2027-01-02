import { strict as assert } from "assert";
import { spawn } from "child_process";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";

const FILE_SIZE_52_MIB = 52 * 1024 * 1024; // 54,525,952 bytes (10 x 5 MiB + 2 MiB)
const MAX_EXPECTED_CHUNK_BYTES = 5 * 1024 * 1024; // 5 MiB

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    while (true) {
      const bytesRead = fs.readSync(fd, buf, 0, buf.byteLength, null);
      if (bytesRead <= 0) {
        break;
      }
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeDeterministicBuffer(byteLength, seed = 0x13579bdf) {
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
    buf[i] = (i * 29 + 11) & 0xff;
  }
  return buf;
}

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

async function startLocalS3Server() {
  // buckets: Map<bucketName, Map<key, { body: Buffer, mtimeSec: number, meta: Record<string,string> }>>
  const buckets = new Map();
  const getBucket = (b) => {
    if (!buckets.has(b)) buckets.set(b, new Map());
    return buckets.get(b);
  };
  const multipartSessions = new Map();
  const metrics = {
    multipartInitiated: 0,
    multipartPartsUploaded: 0,
    multipartCompleted: 0,
    rangeGetRequests: 0,
    maxUploadChunkBytes: 0,
    maxDownloadChunkBytes: 0,
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || "/", "http://127.0.0.1");
    const decodedPath = decodeURIComponent(u.pathname).replace(/^\/+/, "");
    const slashIdx = decodedPath.indexOf("/");
    const bucketName =
      slashIdx >= 0 ? decodedPath.slice(0, slashIdx) : decodedPath;
    const key = slashIdx >= 0 ? decodedPath.slice(slashIdx + 1) : "";
    const store = getBucket(bucketName);

    if (req.method === "GET" && u.searchParams.get("list-type") === "2") {
      const prefix = u.searchParams.get("prefix") || "";
      const items = [];
      for (const [k, v] of store.entries()) {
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
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>${xmlEscape(
          bucketName
        )}</Name><IsTruncated>false</IsTruncated>${items.join(
          ""
        )}</ListBucketResult>`
      );
      return;
    }

    if (req.method === "POST" && u.searchParams.has("uploads")) {
      const uploadId = `e2e-mp-${++metrics.multipartInitiated}`;
      const meta = {};
      for (const [hk, hv] of Object.entries(req.headers)) {
        if (
          hk.toLowerCase().startsWith("x-amz-meta-") &&
          typeof hv === "string"
        ) {
          meta[hk.toLowerCase().slice("x-amz-meta-".length)] = hv;
        }
      }
      multipartSessions.set(uploadId, {
        bucketName,
        key,
        meta,
        parts: new Map(),
      });
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${xmlEscape(
          bucketName
        )}</Bucket><Key>${xmlEscape(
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
      const uploadId = u.searchParams.get("uploadId");
      const partNum = Number.parseInt(u.searchParams.get("partNumber"), 10);
      const body = await readReqBody(req);
      metrics.multipartPartsUploaded += 1;
      metrics.maxUploadChunkBytes = Math.max(
        metrics.maxUploadChunkBytes,
        body.byteLength
      );
      const sess = multipartSessions.get(uploadId);
      if (!sess) {
        res.writeHead(404);
        res.end();
        return;
      }
      sess.parts.set(partNum, body);
      res.writeHead(200, { ETag: `"part-${partNum}"` });
      res.end();
      return;
    }

    if (req.method === "POST" && u.searchParams.has("uploadId")) {
      await readReqBody(req);
      const uploadId = u.searchParams.get("uploadId");
      const sess = multipartSessions.get(uploadId);
      if (!sess) {
        res.writeHead(404);
        res.end();
        return;
      }
      const ordered = [...sess.parts.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, b]) => b);
      const assembled = Buffer.concat(ordered);
      const mtimeSec = sess.meta.mtime
        ? Math.floor(Number.parseFloat(sess.meta.mtime))
        : Math.floor(Date.now() / 1000);
      getBucket(sess.bucketName).set(sess.key, {
        body: assembled,
        mtimeSec,
        meta: sess.meta,
      });
      multipartSessions.delete(uploadId);
      metrics.multipartCompleted += 1;
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(
        `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>${xmlEscape(
          sess.bucketName
        )}</Bucket><Key>${xmlEscape(
          sess.key
        )}</Key><ETag>"mp-done"</ETag></CompleteMultipartUploadResult>`
      );
      return;
    }

    if (req.method === "PUT") {
      const body = await readReqBody(req);
      metrics.maxUploadChunkBytes = Math.max(
        metrics.maxUploadChunkBytes,
        body.byteLength
      );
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
        ? Math.floor(Number.parseFloat(meta.mtime))
        : Math.floor(Date.now() / 1000);
      store.set(key, { body, mtimeSec, meta });
      res.writeHead(200, { ETag: `"put-${body.byteLength}"` });
      res.end();
      return;
    }

    if (req.method === "HEAD") {
      const obj = store.get(key);
      if (!obj) {
        res.writeHead(404);
        res.end();
        return;
      }
      const hdrs = {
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
      const obj = store.get(key);
      if (!obj) {
        res.writeHead(404);
        res.end();
        return;
      }
      const rangeHdr = req.headers.range;
      if (typeof rangeHdr === "string" && rangeHdr.startsWith("bytes=")) {
        metrics.rangeGetRequests += 1;
        const [sStr, eStr] = rangeHdr.slice("bytes=".length).split("-");
        const start = Number.parseInt(sStr, 10);
        const end = Math.min(
          Number.parseInt(eStr, 10),
          obj.body.byteLength - 1
        );
        const slice = obj.body.subarray(start, end + 1);
        metrics.maxDownloadChunkBytes = Math.max(
          metrics.maxDownloadChunkBytes,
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
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(obj.body.byteLength),
      });
      res.end(obj.body);
      return;
    }

    if (req.method === "DELETE") {
      store.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(405);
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
    await new Promise((r) => setTimeout(r, 500));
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

  const s3 = await startLocalS3Server();
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "obsidian-real-e2e-"));
  const xdgConfigDir = path.join(tmpBase, "xdg-config");
  const vaultDir = path.join(tmpBase, "RealVault");
  const pluginDir = path.join(
    vaultDir,
    ".obsidian",
    "plugins",
    "remotely-save"
  );
  fs.mkdirSync(pluginDir, { recursive: true });
  fs.mkdirSync(path.join(xdgConfigDir, "obsidian"), { recursive: true });

  // Copy compiled plugin bundle into the real Obsidian vault
  for (const asset of ["main.js", "manifest.json", "styles.css"]) {
    fs.copyFileSync(path.join(repoRoot, asset), path.join(pluginDir, asset));
  }

  // Prepare 52 MiB local file & 52 MiB remote file for Round 1 (Plaintext)
  const local52Buf = makeDeterministicBuffer(FILE_SIZE_52_MIB, 0x11223344);
  const remote52Buf = makeDeterministicBuffer(FILE_SIZE_52_MIB, 0x55667788);
  const local52Hash = sha256Buffer(local52Buf);
  const remote52Hash = sha256Buffer(remote52Buf);

  fs.writeFileSync(path.join(vaultDir, "local-upload-52mb.bin"), local52Buf);
  s3.getBucket("plain-bucket").set("remote-download-52mb.bin", {
    body: remote52Buf,
    mtimeSec: 1770000000,
    meta: { mtime: "1770000000", ctime: "1770000000" },
  });

  // Pre-seed plugin settings (data.json) & community-plugins.json
  fs.writeFileSync(
    path.join(vaultDir, ".obsidian", "community-plugins.json"),
    JSON.stringify(["remotely-save"])
  );
  fs.writeFileSync(
    path.join(pluginDir, "data.json"),
    JSON.stringify(
      {
        s3: {
          s3Endpoint: s3.origin,
          s3Region: "us-east-1",
          s3AccessKeyID: "real-obsidian-ak",
          s3SecretAccessKey: "real-obsidian-sk",
          s3BucketName: "plain-bucket",
          bypassCorsLocally: true,
          partsConcurrency: 2,
          forcePathStyle: true,
          remotePrefix: "",
          useAccurateMTime: true,
          generateFolderObject: false,
        },
        serviceType: "s3",
        password: "",
        encryptionMethod: "rclone-base64",
        agreeToUseSyncV3: true,
        concurrency: 1,
        enableStatusBarInfo: true,
      },
      null,
      2
    )
  );

  // Pre-seed Obsidian global config so Obsidian opens RealVault directly without Vault Picker
  const vaultId = "e2efeed123456789";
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

  const debugPort = 9229;
  console.log(
    `Launching real Obsidian Desktop binary: ${obsidianBin} on CDP port ${debugPort}...`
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

    // Wait for window.app & workspace layoutReady inside real Obsidian Desktop
    const runtimeInfo = await cdp.evaluate(`
      (async () => {
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
          if (window.app && window.app.vault && window.app.plugins) {
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        if (!window.app) throw new Error("window.app did not initialize");
        await new Promise((resolve) => window.app.workspace.onLayoutReady(resolve));

        // Disable Restricted Mode & enable remotely-save plugin inside real Obsidian
        await window.app.plugins.setEnable(true);
        await window.app.plugins.loadManifests();
        if (!window.app.plugins.plugins["remotely-save"]) {
          await window.app.plugins.enablePluginAndSave("remotely-save");
        }
        const plugin = window.app.plugins.plugins["remotely-save"];
        if (!plugin) throw new Error("Failed to load remotely-save inside Obsidian");

        // Install non-invasive spy counters on real DataAdapter
        const adapter = window.app.vault.adapter;
        window.__rsE2eStats = {
          largeReadBinaryCalls: 0,
          getResourcePathCalls: 0,
          appendBinaryCalls: 0,
          writeBinaryCalls: 0,
          sampleResourceUrl: adapter.getResourcePath("local-upload-52mb.bin"),
        };
        const origReadBinary = adapter.readBinary.bind(adapter);
        adapter.readBinary = async (p, ...rest) => {
          if (String(p).includes("52mb")) {
            window.__rsE2eStats.largeReadBinaryCalls += 1;
          }
          return await origReadBinary(p, ...rest);
        };
        const origGetResourcePath = adapter.getResourcePath.bind(adapter);
        adapter.getResourcePath = (p, ...rest) => {
          if (String(p).includes("52mb")) {
            window.__rsE2eStats.getResourcePathCalls += 1;
          }
          return origGetResourcePath(p, ...rest);
        };
        const origAppendBinary = adapter.appendBinary.bind(adapter);
        adapter.appendBinary = async (p, data, ...rest) => {
          window.__rsE2eStats.appendBinaryCalls += 1;
          return await origAppendBinary(p, data, ...rest);
        };
        const origWriteBinary = adapter.writeBinary.bind(adapter);
        adapter.writeBinary = async (p, data, ...rest) => {
          window.__rsE2eStats.writeBinaryCalls += 1;
          return await origWriteBinary(p, data, ...rest);
        };

        return {
          vaultName: window.app.vault.getName(),
          pluginVersion: plugin.manifest.version,
          minAppVersion: plugin.manifest.minAppVersion,
          hasAppendBinary: typeof adapter.appendBinary === "function",
          hasGetResourcePath: typeof adapter.getResourcePath === "function",
          sampleResourceUrl: window.__rsE2eStats.sampleResourceUrl,
          electronVersion: navigator.userAgent,
        };
      })()
    `);
    console.log(
      "Real Obsidian Runtime Info:",
      JSON.stringify(runtimeInfo, null, 2)
    );
    assert.equal(runtimeInfo.hasAppendBinary, true);
    assert.equal(runtimeInfo.hasGetResourcePath, true);
    assert.ok(
      String(runtimeInfo.sampleResourceUrl).startsWith("app://"),
      `Expected real Obsidian app:// resource URL, got ${runtimeInfo.sampleResourceUrl}`
    );

    // Round 1: Real 52 MiB Plaintext Upload + 52 MiB Range Download inside Obsidian
    const t0 = Date.now();
    const round1Stats = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        await plugin.syncRun("manual");
        return {
          ...window.__rsE2eStats,
          heapUsedMB: performance.memory
            ? Math.round(performance.memory.usedJSHeapSize / 1048576)
            : null,
        };
      })()
    `);
    const round1Ms = Date.now() - t0;
    console.log(
      "Round 1 (Plaintext 52 MiB Up + 52 MiB Down) Stats:",
      round1Stats
    );

    assert.equal(
      round1Stats.largeReadBinaryCalls,
      0,
      "Real Obsidian 52 MiB transfer must call adapter.readBinary 0 times!"
    );
    assert.equal(
      round1Stats.getResourcePathCalls,
      1,
      "Real Obsidian 52 MiB upload must stream via adapter.getResourcePath()"
    );
    assert.equal(
      round1Stats.appendBinaryCalls,
      10,
      "Real Obsidian 52 MiB download (11 chunks) must call adapter.appendBinary 10 times"
    );
    assert.equal(
      sha256Buffer(
        s3.getBucket("plain-bucket").get("local-upload-52mb.bin").body
      ),
      local52Hash,
      "Uploaded 52 MiB S3 object SHA-256 must match local vault file"
    );
    assert.equal(
      sha256File(path.join(vaultDir, "remote-download-52mb.bin")),
      remote52Hash,
      "Downloaded 52 MiB vault file SHA-256 must match remote S3 object"
    );

    // Round 2: Real 52 MiB RClone Crypt (rclone-base64) Encrypted Chunked Upload + Range Download!
    // Remove remote-download-52mb.bin locally so only local-upload-52mb.bin is uploaded encrypted to rclone-bucket,
    // then delete local-upload-52mb.bin in a fresh profile/bucket check or pull back into vault!
    fs.rmSync(path.join(vaultDir, "remote-download-52mb.bin"), { force: true });
    const t1 = Date.now();
    const round2UploadStats = await cdp.evaluate(`
      (async () => {
        const plugin = window.app.plugins.plugins["remotely-save"];
        plugin.settings.s3.s3BucketName = "rclone-bucket";
        plugin.settings.password = "real-obsidian-rclone-pass";
        plugin.settings.encryptionMethod = "rclone-base64";
        plugin.vaultRandomID = "e2e-rclone-profile-up";
        window.__rsE2eStats.largeReadBinaryCalls = 0;
        window.__rsE2eStats.getResourcePathCalls = 0;
        window.__rsE2eStats.appendBinaryCalls = 0;
        await plugin.syncRun("manual");
        return { ...window.__rsE2eStats };
      })()
    `);
    assert.equal(round2UploadStats.largeReadBinaryCalls, 0);
    assert.equal(round2UploadStats.getResourcePathCalls, 1);

    const rcloneStoredEntries = [...s3.getBucket("rclone-bucket").entries()];
    assert.equal(
      rcloneStoredEntries.length,
      1,
      "rclone-bucket should contain 1 encrypted 52 MiB object"
    );
    const [encRemoteKey, encRemoteObj] = rcloneStoredEntries[0];
    assert.notEqual(encRemoteKey, "local-upload-52mb.bin");
    assert.equal(
      encRemoteObj.body.subarray(0, 8).toString("latin1"),
      "RCLONE\x00\x00",
      "Encrypted 52 MiB S3 object must carry RCLONE\\0\\0 header"
    );

    // Delete local file and let Obsidian pull & stream-decrypt the 52 MiB RClone object back onto disk!
    fs.rmSync(path.join(vaultDir, "local-upload-52mb.bin"), { force: true });
    const round2DownloadStats = await cdp.evaluate(`
      (async () => {
        // Trigger Obsidian vault file cache refresh before pull
        await new Promise((r) => setTimeout(r, 800));
        const plugin = window.app.plugins.plugins["remotely-save"];
        plugin.vaultRandomID = "e2e-rclone-profile-down";
        window.__rsE2eStats.appendBinaryCalls = 0;
        await plugin.syncRun("manual");
        return {
          ...window.__rsE2eStats,
          heapUsedMB: performance.memory
            ? Math.round(performance.memory.usedJSHeapSize / 1048576)
            : null,
        };
      })()
    `);
    const round2Ms = Date.now() - t1;
    assert.equal(
      round2DownloadStats.appendBinaryCalls,
      10,
      "52 MiB RClone stream-decrypted download must call appendBinary 10 times"
    );
    assert.equal(
      sha256File(path.join(vaultDir, "local-upload-52mb.bin")),
      local52Hash,
      "52 MiB RClone stream-decrypted file SHA-256 must match original 100%"
    );
    assert.ok(
      s3.metrics.maxUploadChunkBytes <= MAX_EXPECTED_CHUNK_BYTES,
      `Max S3 upload chunk (${s3.metrics.maxUploadChunkBytes}) exceeded 5 MiB`
    );
    assert.ok(
      s3.metrics.maxDownloadChunkBytes <= MAX_EXPECTED_CHUNK_BYTES,
      `Max S3 download chunk (${s3.metrics.maxDownloadChunkBytes}) exceeded 5 MiB`
    );

    const summaryMd = [
      "## Real Obsidian Desktop Large-File Streaming E2E Report",
      "",
      `- **Obsidian Runtime**: \`${runtimeInfo.electronVersion}\``,
      `- **Plugin Version**: \`${runtimeInfo.pluginVersion}\` (\`minAppVersion: ${runtimeInfo.minAppVersion}\`)`,
      `- **Real \`app://\` Resource Stream URL**: \`${runtimeInfo.sampleResourceUrl}\``,
      "",
      "| Scenario | File Size | `adapter.readBinary` Calls | `adapter.getResourcePath` Calls | `adapter.appendBinary` Calls | Max HTTP Chunk Size | Duration | SHA-256 Match |",
      "| --- | --- | --- | --- | --- | --- | --- | --- |",
      `| Plaintext Upload + Range Download | 52 MiB up + 52 MiB down | \`0\` | \`${round1Stats.getResourcePathCalls}\` | \`${round1Stats.appendBinaryCalls}\` | \`${(s3.metrics.maxUploadChunkBytes / 1048576).toFixed(2)} MiB\` | \`${round1Ms} ms\` | \`PASS (${local52Hash.slice(0, 12)}...)\` |`,
      `| RClone (\`rclone-base64\`) Worker Upload + Range Download | 52 MiB up + 52 MiB down | \`0\` | \`${round2UploadStats.getResourcePathCalls}\` | \`${round2DownloadStats.appendBinaryCalls}\` | \`${(s3.metrics.maxDownloadChunkBytes / 1048576).toFixed(2)} MiB\` | \`${round2Ms} ms\` | \`PASS (${local52Hash.slice(0, 12)}...)\` |`,
      "",
      `- **Total S3 Multipart Parts Uploaded**: \`${s3.metrics.multipartPartsUploaded}\` across \`${s3.metrics.multipartCompleted}\` completed multipart uploads`,
      `- **Total HTTP \`206 Partial Content\` Range Requests**: \`${s3.metrics.rangeGetRequests}\``,
      `- **Renderer JS Heap After 208 MiB Total Streamed Data**: \`${round2DownloadStats.heapUsedMB ?? "N/A"} MB\``,
      "",
    ].join("\n");

    console.log("\n" + summaryMd);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMd + "\n");
    }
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
    await s3.close();
    fs.rmSync(tmpBase, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  }
}

main().catch((err) => {
  console.error("Real Obsidian Desktop E2E failed:", err);
  process.exit(1);
});

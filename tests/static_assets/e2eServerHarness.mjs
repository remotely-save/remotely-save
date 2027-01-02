import { strict as assert } from "assert";
import { execFileSync, spawn } from "child_process";
import crypto from "crypto";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";

export const VERSITYGW_VERSION = "1.12.0";
export const DUFS_VERSION = "0.49.0";
export const RCLONE_VERSION = "1.76.1";

export function getE2ETmpRoot() {
  if (process.env.RS_E2E_TMPDIR) {
    fs.mkdirSync(process.env.RS_E2E_TMPDIR, { recursive: true });
    return process.env.RS_E2E_TMPDIR;
  }
  if (process.env.RUNNER_TEMP && fs.existsSync(process.env.RUNNER_TEMP)) {
    return process.env.RUNNER_TEMP;
  }
  if (fs.existsSync("/var/tmp")) {
    return "/var/tmp";
  }
  return os.tmpdir();
}

export function getE2EBinCacheDir() {
  const dir =
    process.env.RS_E2E_BIN_DIR || path.join(getE2ETmpRoot(), "rs-e2e-bins");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function findInPath(cmd) {
  const pathDirs = (process.env.PATH || "").split(path.delimiter);
  for (const d of pathDirs) {
    if (!d) continue;
    const candidate = path.join(d, cmd);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function ensureE2EBinaries() {
  const binDir = getE2EBinCacheDir();
  const versitygwBin = path.join(binDir, "versitygw");
  const dufsBin = path.join(binDir, "dufs");
  const rcloneBin = path.join(binDir, "rclone");

  if (!fs.existsSync(versitygwBin)) {
    console.log(`[e2e-bins] Downloading VersityGW v${VERSITYGW_VERSION}...`);
    const debPath = path.join(binDir, "vgw.deb");
    const extDir = path.join(binDir, "vgw-ext");
    execFileSync(
      "curl",
      [
        "-fsSL",
        `https://github.com/versity/versitygw/releases/download/v${VERSITYGW_VERSION}/versitygw_${VERSITYGW_VERSION}_linux_amd64.deb`,
        "-o",
        debPath,
      ],
      { stdio: "inherit" }
    );
    fs.mkdirSync(extDir, { recursive: true });
    execFileSync("dpkg-deb", ["-x", debPath, extDir], { stdio: "inherit" });
    fs.renameSync(path.join(extDir, "usr", "bin", "versitygw"), versitygwBin);
    fs.chmodSync(versitygwBin, 0o755);
    fs.rmSync(debPath, { force: true });
    fs.rmSync(extDir, { recursive: true, force: true });
  }

  if (!fs.existsSync(dufsBin)) {
    console.log(`[e2e-bins] Downloading Dufs v${DUFS_VERSION}...`);
    const tgzPath = path.join(binDir, "dufs.tar.gz");
    execFileSync(
      "curl",
      [
        "-fsSL",
        `https://github.com/sigoden/dufs/releases/download/v${DUFS_VERSION}/dufs-v${DUFS_VERSION}-x86_64-unknown-linux-musl.tar.gz`,
        "-o",
        tgzPath,
      ],
      { stdio: "inherit" }
    );
    execFileSync("tar", ["-xzf", tgzPath, "-C", binDir], { stdio: "inherit" });
    fs.chmodSync(dufsBin, 0o755);
    fs.rmSync(tgzPath, { force: true });
  }

  if (!fs.existsSync(rcloneBin)) {
    console.log(`[e2e-bins] Downloading official RClone v${RCLONE_VERSION}...`);
    const zipPath = path.join(binDir, "rclone.zip");
    execFileSync(
      "curl",
      [
        "-fsSL",
        `https://github.com/rclone/rclone/releases/download/v${RCLONE_VERSION}/rclone-v${RCLONE_VERSION}-linux-amd64.zip`,
        "-o",
        zipPath,
      ],
      { stdio: "inherit" }
    );
    execFileSync("unzip", ["-q", "-o", "-j", zipPath, "*/rclone", "-d", binDir], {
      stdio: "inherit",
    });
    fs.chmodSync(rcloneBin, 0o755);
    fs.rmSync(zipPath, { force: true });
  }

  const redisServerBin =
    process.env.REDIS_SERVER_BIN ||
    findInPath("redis-server") ||
    findInPath("valkey-server");
  const webdisBin = process.env.WEBDIS_BIN || findInPath("webdis");

  assert.ok(
    redisServerBin,
    "Missing redis-server (or valkey-server) binary in PATH for Webdis E2E"
  );
  assert.ok(webdisBin, "Missing webdis binary in PATH for Webdis E2E");

  return {
    versitygwBin,
    dufsBin,
    rcloneBin,
    redisServerBin,
    webdisBin,
  };
}

export async function getFreePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForTcpPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const sock = net.connect(port, "127.0.0.1");
      sock.once("connect", () => {
        sock.destroy();
        resolve(true);
      });
      sock.once("error", () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for TCP port 127.0.0.1:${port}`);
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null) {
    return;
  }
  proc.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolve();
    }, 2500);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * Starts a real open-source VersityGW S3 server backed by POSIX + sidecar metadata.
 */
export async function startVersityGwServer({
  versitygwBin,
  accessKey = "rs-e2e-s3-access",
  secretKey = "rs-e2e-s3-secret",
  region = "us-east-1",
} = {}) {
  const port = await getFreePort();
  const workDir = fs.mkdtempSync(path.join(getE2ETmpRoot(), "rs-vgw-"));
  const dataDir = path.join(workDir, "buckets");
  const metaDir = path.join(workDir, "sidecar");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });

  const proc = spawn(
    versitygwBin,
    [
      "--port",
      `127.0.0.1:${port}`,
      "--access",
      accessKey,
      "--secret",
      secretKey,
      "--region",
      region,
      "posix",
      "--sidecar",
      metaDir,
      dataDir,
    ],
    {
      env: {
        ...process.env,
        ROOT_ACCESS_KEY_ID: accessKey,
        ROOT_SECRET_ACCESS_KEY: secretKey,
      },
      stdio: ["ignore", "ignore", "pipe"],
    }
  );

  let stderrTail = "";
  proc.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-4000);
  });

  try {
    await waitForTcpPort(port, 15000);
  } catch (err) {
    await stopProcess(proc);
    throw new Error(`VersityGW failed to start: ${err.message}\n${stderrTail}`);
  }

  return {
    endpoint: `http://127.0.0.1:${port}`,
    port,
    accessKey,
    secretKey,
    region,
    dataDir,
    ensureBucket(bucketName) {
      fs.mkdirSync(path.join(dataDir, bucketName), { recursive: true });
    },
    destroyBucket(bucketName) {
      fs.rmSync(path.join(dataDir, bucketName), {
        recursive: true,
        force: true,
      });
    },
    async close() {
      await stopProcess(proc);
      fs.rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/**
 * Starts a real open-source Dufs WebDAV server (supports Basic Auth, pathPrefix,
 * Range 206, and PATCH X-Update-Range: append chunked uploads).
 */
export async function startDufsServer({
  dufsBin,
  username = "rs-dav-user",
  password = "rs-dav-pass!2027",
  pathPrefix = "",
} = {}) {
  const port = await getFreePort();
  const workDir = fs.mkdtempSync(path.join(getE2ETmpRoot(), "rs-dufs-"));
  const cleanPrefix = pathPrefix.replace(/^\/+|\/+$/g, "");

  const args = [
    "-b",
    "127.0.0.1",
    "-p",
    String(port),
    "-A",
    "--enable-cors",
    "-a",
    `${username}:${password}@/:rw`,
  ];
  if (cleanPrefix !== "") {
    args.push("--path-prefix", `/${cleanPrefix}`);
  }
  args.push(workDir);

  const proc = spawn(dufsBin, args, {
    stdio: ["ignore", "ignore", "pipe"],
  });

  let stderrTail = "";
  proc.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-4000);
  });

  try {
    await waitForTcpPort(port, 15000);
  } catch (err) {
    await stopProcess(proc);
    throw new Error(`Dufs failed to start: ${err.message}\n${stderrTail}`);
  }

  const baseUrl =
    cleanPrefix === ""
      ? `http://127.0.0.1:${port}`
      : `http://127.0.0.1:${port}/${cleanPrefix}`;

  return {
    address: baseUrl,
    origin: `http://127.0.0.1:${port}`,
    port,
    username,
    password,
    pathPrefix: cleanPrefix,
    rootDir: workDir,
    async close() {
      await stopProcess(proc);
      fs.rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/**
 * Starts a real open-source Redis + Webdis HTTP gateway with Basic Auth ACL.
 */
export async function startWebdisServer({
  redisServerBin,
  webdisBin,
  username = "rs-webdis-user",
  password = "rs-webdis-pass!2027",
} = {}) {
  const redisPort = await getFreePort();
  const webdisPort = await getFreePort();
  const workDir = fs.mkdtempSync(path.join(getE2ETmpRoot(), "rs-webdis-"));

  const redisProc = spawn(
    redisServerBin,
    [
      "--bind",
      "127.0.0.1",
      "--port",
      String(redisPort),
      "--dir",
      workDir,
      "--save",
      "",
      "--appendonly",
      "no",
      "--loglevel",
      "warning",
    ],
    { stdio: ["ignore", "ignore", "ignore"] }
  );

  await waitForTcpPort(redisPort, 15000);

  const confPath = path.join(workDir, "webdis.json");
  fs.writeFileSync(
    confPath,
    JSON.stringify(
      {
        redis_host: "127.0.0.1",
        redis_port: redisPort,
        http_host: "127.0.0.1",
        http_port: webdisPort,
        threads: 4,
        daemonize: false,
        database: 0,
        acl: [
          { disabled: ["*"] },
          {
            http_basic_auth: `${username}:${password}`,
            enabled: ["*"],
          },
        ],
        verbosity: 2,
        logfile: path.join(workDir, "webdis.log"),
      },
      null,
      2
    )
  );

  const webdisProc = spawn(webdisBin, [confPath], {
    stdio: ["ignore", "ignore", "ignore"],
  });

  await waitForTcpPort(webdisPort, 15000);

  const authHeader = `Basic ${Buffer.from(
    `${username}:${password}`,
    "utf8"
  ).toString("base64")}`;
  const address = `http://127.0.0.1:${webdisPort}`;

  // Wait until Webdis responds to authenticated PING
  const deadline = Date.now() + 10000;
  let ready = false;
  while (Date.now() < deadline) {
    try {
      const rsp = await fetch(`${address}/PING/ready`, {
        headers: { Authorization: authHeader },
      });
      if (rsp.ok) {
        const body = await rsp.json();
        if (body?.PING === "ready") {
          ready = true;
          break;
        }
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 60));
  }
  if (!ready) {
    await stopProcess(webdisProc);
    await stopProcess(redisProc);
    throw new Error("Webdis failed readiness PING check");
  }

  return {
    address,
    webdisPort,
    redisPort,
    username,
    password,
    authHeader,
    async flushDb() {
      const rsp = await fetch(`${address}/FLUSHDB`, {
        method: "PUT",
        headers: { Authorization: authHeader },
      });
      assert.equal(rsp.ok, true, `Webdis FLUSHDB failed: ${rsp.status}`);
    },
    async scanRawKeys(matchPattern = "*") {
      let cursor = "0";
      const keys = [];
      do {
        const rsp = await fetch(
          `${address}/SCAN/${cursor}/MATCH/${encodeURIComponent(
            matchPattern
          )}/COUNT/1000`,
          { headers: { Authorization: authHeader } }
        );
        assert.equal(rsp.ok, true);
        const json = await rsp.json();
        cursor = json.SCAN[0];
        keys.push(...json.SCAN[1]);
      } while (cursor !== "0");
      return keys;
    },
    async exportNamespaceToDir(namespaceDir, targetLocalDir) {
      const normNs = namespaceDir.replace(/^\/+|\/+$/g, "");
      const prefix = `rs:fs:v1:${normNs}/`;
      const allMetaKeys = await this.scanRawKeys(
        `rs:fs:v1:${normNs.replace(/([*?[\]\\])/g, "\\$1")}/*:meta`
      );
      fs.rmSync(targetLocalDir, { recursive: true, force: true });
      fs.mkdirSync(targetLocalDir, { recursive: true });
      for (const metaKey of allMetaKeys) {
        if (!metaKey.startsWith(prefix) || !metaKey.endsWith(":meta")) {
          continue;
        }
        const relRawKey = metaKey.slice(prefix.length, -":meta".length);
        if (relRawKey.endsWith("/")) {
          fs.mkdirSync(path.join(targetLocalDir, relRawKey), {
            recursive: true,
          });
          continue;
        }
        const encodedFull = `rs:fs:v1:${encodeURIComponent(
          `${normNs}/${relRawKey}`
        )}`;
        const metaRsp = await fetch(`${address}/HGETALL/${encodedFull}:meta`, {
          headers: { Authorization: authHeader },
        });
        const metaJson = metaRsp.ok ? (await metaRsp.json())?.HGETALL : null;
        const contentRsp = await fetch(
          `${address}/GET/${encodedFull}:content?type=application/octet-stream`,
          { headers: { Authorization: authHeader } }
        );
        assert.equal(
          contentRsp.ok,
          true,
          `Failed to export Webdis content for ${relRawKey}`
        );
        const buf = Buffer.from(await contentRsp.arrayBuffer());
        const outPath = path.join(targetLocalDir, relRawKey);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, buf);
        const parsedMtime = metaJson?.mtime
          ? Number.parseInt(metaJson.mtime, 10)
          : NaN;
        if (!Number.isNaN(parsedMtime) && parsedMtime > 0) {
          const dt = new Date(parsedMtime);
          fs.utimesSync(outPath, dt, dt);
        }
      }
    },
    async importDirToNamespace(sourceLocalDir, namespaceDir, mtimeMs) {
      const normNs = namespaceDir.replace(/^\/+|\/+$/g, "");
      // Wipe current namespace keys first so deletions/renames mirror sourceLocalDir
      const existingKeys = await this.scanRawKeys(
        `rs:fs:v1:${normNs.replace(/([*?[\]\\])/g, "\\$1")}/*`
      );
      for (const k of existingKeys) {
        await fetch(`${address}/DEL/${encodeURIComponent(k)}`, {
          method: "PUT",
          headers: { Authorization: authHeader },
        });
      }

      const walkLocal = (dir, relBase = "") => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            const encFolder = `rs:fs:v1:${encodeURIComponent(
              `${normNs}/${rel}/`
            )}`;
            walkEntries.push({ isDir: true, rel: `${rel}/`, encKey: encFolder });
            walkLocal(full, rel);
          } else if (entry.isFile()) {
            const encFile = `rs:fs:v1:${encodeURIComponent(`${normNs}/${rel}`)}`;
            walkEntries.push({
              isDir: false,
              rel,
              encKey: encFile,
              diskPath: full,
            });
          }
        }
      };
      const walkEntries = [];
      if (fs.existsSync(sourceLocalDir)) {
        walkLocal(sourceLocalDir);
      }

      for (const item of walkEntries) {
        const st = item.diskPath ? fs.statSync(item.diskPath) : null;
        const ts = mtimeMs ?? Math.floor(st?.mtimeMs ?? Date.now());
        if (item.isDir) {
          await fetch(
            `${address}/HSET/${item.encKey}:meta/size/0/mtime/${ts}/ctime/${ts}`,
            { headers: { Authorization: authHeader } }
          );
        } else {
          const buf = fs.readFileSync(item.diskPath);
          if (buf.byteLength === 0) {
            await fetch(`${address}/SET/${item.encKey}:content/`, {
              headers: { Authorization: authHeader },
            });
          } else {
            await fetch(`${address}/SET/${item.encKey}:content`, {
              method: "PUT",
              headers: { Authorization: authHeader },
              body: buf,
            });
          }
          await fetch(
            `${address}/HSET/${item.encKey}:meta/size/${buf.byteLength}/mtime/${ts}/ctime/${ts}`,
            { headers: { Authorization: authHeader } }
          );
        }
      }
    },
    async close() {
      await stopProcess(webdisProc);
      await stopProcess(redisProc);
      fs.rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/**
 * Wrapper around the official `rclone` CLI binary for bidirectional crypt verification.
 */
function cleanRcloneEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("RCLONE_") && v !== undefined) {
      env[k] = v;
    }
  }
  return env;
}

export class OfficialRcloneClient {
  constructor(rcloneBin) {
    this.rcloneBin = rcloneBin;
    this.workDir = fs.mkdtempSync(path.join(getE2ETmpRoot(), "rs-rclone-"));
    this.obscureCache = new Map();
  }

  obscure(plainPassword) {
    if (!this.obscureCache.has(plainPassword)) {
      const out = execFileSync(
        this.rcloneBin,
        ["obscure", plainPassword],
        { encoding: "utf8", env: cleanRcloneEnv() }
      ).trim();
      this.obscureCache.set(plainPassword, out);
    }
    return this.obscureCache.get(plainPassword);
  }

  createConfig(sections) {
    const confPath = path.join(
      this.workDir,
      `rclone-${crypto.randomBytes(6).toString("hex")}.conf`
    );
    const lines = [];
    for (const [name, kv] of Object.entries(sections)) {
      lines.push(`[${name}]`);
      for (const [k, v] of Object.entries(kv)) {
        if (v !== undefined && v !== null && v !== "") {
          lines.push(`${k} = ${v}`);
        }
      }
      lines.push("");
    }
    fs.writeFileSync(confPath, lines.join("\n"), "utf8");
    return confPath;
  }

  createS3CryptConfig({
    s3Server,
    bucketName,
    remotePrefix = "",
    cryptPassword,
  }) {
    const cleanPrefix = remotePrefix.replace(/^\/+|\/+$/g, "");
    const target =
      cleanPrefix === "" ? `s3raw:${bucketName}` : `s3raw:${bucketName}/${cleanPrefix}`;
    return this.createConfig({
      s3raw: {
        type: "s3",
        provider: "Other",
        access_key_id: s3Server.accessKey,
        secret_access_key: s3Server.secretKey,
        region: s3Server.region,
        endpoint: s3Server.endpoint,
        force_path_style: "true",
      },
      cryptremote: {
        type: "crypt",
        remote: target,
        filename_encryption: "standard",
        directory_name_encryption: "true",
        filename_encoding: "base64",
        password: this.obscure(cryptPassword),
      },
    });
  }

  createWebdavCryptConfig({
    davServer,
    remoteBaseDir,
    cryptPassword,
  }) {
    const cleanBase = remoteBaseDir.replace(/^\/+|\/+$/g, "");
    const target = cleanBase === "" ? "davraw:" : `davraw:${cleanBase}`;
    return this.createConfig({
      davraw: {
        type: "webdav",
        url: davServer.address,
        vendor: "other",
        user: davServer.username,
        pass: this.obscure(davServer.password),
      },
      cryptremote: {
        type: "crypt",
        remote: target,
        filename_encryption: "standard",
        directory_name_encryption: "true",
        filename_encoding: "base64",
        password: this.obscure(cryptPassword),
      },
    });
  }

  createLocalDirCryptConfig({ cipherDir, cryptPassword }) {
    return this.createConfig({
      cryptremote: {
        type: "crypt",
        remote: cipherDir,
        filename_encryption: "standard",
        directory_name_encryption: "true",
        filename_encoding: "base64",
        password: this.obscure(cryptPassword),
      },
    });
  }

  run(confPath, args) {
    return execFileSync(
      this.rcloneBin,
      ["--config", confPath, ...args],
      {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        env: cleanRcloneEnv(),
      }
    );
  }

  decryptRemoteToDir(confPath, outDir, remoteSpec = "cryptremote:") {
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    this.run(confPath, ["copy", remoteSpec, outDir]);
  }

  close() {
    fs.rmSync(this.workDir, { recursive: true, force: true });
  }
}

export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(256 * 1024);
  try {
    let n = 0;
    while ((n = fs.readSync(fd, buf, 0, buf.byteLength, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

export function makeDeterministicBuffer(byteLength, seed = 0x2468ace1) {
  const buf = Buffer.allocUnsafe(byteLength);
  let state = seed >>> 0;
  const view = new Uint32Array(
    buf.buffer,
    buf.byteOffset,
    Math.floor(byteLength / 4)
  );
  for (let i = 0; i < view.length; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    view[i] = state >>> 0;
  }
  for (let i = view.length * 4; i < byteLength; i += 1) {
    buf[i] = (i * 31 + 17) & 0xff;
  }
  return buf;
}

/**
 * Snapshots all non-hidden files (relative POSIX path -> SHA-256 + byte size)
 * and non-hidden directories inside a local directory.
 */
export function snapshotVisibleTree(rootDir) {
  const files = new Map();
  const dirs = new Set();
  if (!fs.existsSync(rootDir)) {
    return { files, dirs };
  }
  const walk = (curr, relPrefix = "") => {
    for (const entry of fs.readdirSync(curr, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) {
        continue;
      }
      const full = path.join(curr, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        dirs.add(`${rel}/`);
        walk(full, rel);
      } else if (entry.isFile()) {
        const st = fs.statSync(full);
        files.set(rel, {
          size: st.size,
          sha256: sha256File(full),
        });
      }
    }
  };
  walk(rootDir);
  return { files, dirs };
}

export function assertFileMapsEqual(actualFiles, expectedFiles, contextMsg) {
  const actualKeys = [...actualFiles.keys()].sort();
  const expectedKeys = [...expectedFiles.keys()].sort();
  assert.deepEqual(
    actualKeys,
    expectedKeys,
    `${contextMsg}: file path set mismatch`
  );
  for (const k of expectedKeys) {
    const a = actualFiles.get(k);
    const e = expectedFiles.get(k);
    assert.equal(
      a.size,
      e.size,
      `${contextMsg}: byte size mismatch on "${k}" (got ${a.size}, expected ${e.size})`
    );
    assert.equal(
      a.sha256,
      e.sha256,
      `${contextMsg}: SHA-256 content mismatch on "${k}"`
    );
  }
}

export async function waitNextWallClockSecond() {
  const now = Date.now();
  const rem = 1050 - (now % 1000);
  await new Promise((r) => setTimeout(r, rem));
}

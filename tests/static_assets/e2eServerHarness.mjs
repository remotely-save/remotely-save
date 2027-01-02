import {
  BlobServiceClient,
  ContainerSASPermissions,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
import { strict as assert } from "assert";
import { execFileSync, spawn } from "child_process";
import crypto from "crypto";
import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";

export const VERSITYGW_VERSION = "1.12.0";
export const DUFS_VERSION = "0.49.0";
export const RCLONE_VERSION = "1.76.1";
export const AZURITE_VERSION = process.env.RS_AZURITE_VER || "3.38.0";
export const EMULATE_VERSION = process.env.RS_EMULATE_VER || "0.15.0";

export const AZURITE_DEFAULT_ACCOUNT = "devstoreaccount1";
export const AZURITE_DEFAULT_KEY =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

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

  const azuritePkgDir = path.join(binDir, "azurite-pkg");
  const azuriteBin = path.join(
    azuritePkgDir,
    "node_modules",
    ".bin",
    "azurite-blob"
  );
  if (!fs.existsSync(azuriteBin)) {
    console.log(`[e2e-bins] Installing Azurite v${AZURITE_VERSION}...`);
    fs.mkdirSync(azuritePkgDir, { recursive: true });
    execFileSync(
      "npm",
      [
        "install",
        "--prefix",
        azuritePkgDir,
        "--no-save",
        "--no-audit",
        "--no-fund",
        `azurite@${AZURITE_VERSION}`,
      ],
      { stdio: "inherit" }
    );
  }

  const emulatePkgDir = path.join(binDir, "emulate-pkg");
  const emulateBin = path.join(
    emulatePkgDir,
    "node_modules",
    ".bin",
    "emulate"
  );
  if (!fs.existsSync(emulateBin)) {
    console.log(`[e2e-bins] Installing Vercel emulate v${EMULATE_VERSION}...`);
    fs.mkdirSync(emulatePkgDir, { recursive: true });
    execFileSync(
      "npm",
      [
        "install",
        "--prefix",
        emulatePkgDir,
        "--no-save",
        "--no-audit",
        "--no-fund",
        `emulate@${EMULATE_VERSION}`,
      ],
      { stdio: "inherit" }
    );
  }

  const redisServerBin =
    process.env.REDIS_SERVER_BIN ||
    findInPath("redis-server") ||
    findInPath("valkey-server");
  const webdisBin = process.env.WEBDIS_BIN || findInPath("webdis");
  const apache2Bin =
    process.env.APACHE2_BIN ||
    findInPath("apache2") ||
    findInPath("httpd") ||
    (fs.existsSync("/usr/sbin/apache2") ? "/usr/sbin/apache2" : null);

  assert.ok(
    redisServerBin,
    "Missing redis-server (or valkey-server) binary in PATH for Webdis E2E"
  );
  assert.ok(webdisBin, "Missing webdis binary in PATH for Webdis E2E");
  assert.ok(
    apache2Bin,
    "Missing apache2 (or httpd) binary for Apache Digest WebDAV E2E"
  );

  return {
    versitygwBin,
    dufsBin,
    rcloneBin,
    azuriteBin,
    emulateBin,
    redisServerBin,
    webdisBin,
    apache2Bin,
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

function chmodRecursiveWorldWritable(targetDir) {
  if (!fs.existsSync(targetDir)) return;
  try {
    fs.chmodSync(targetDir, 0o777);
  } catch {
    // ignore
  }
  for (const entry of fs.readdirSync(targetDir, { withFileTypes: true })) {
    const full = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      chmodRecursiveWorldWritable(full);
    } else {
      try {
        fs.chmodSync(full, 0o666);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Starts a real open-source Apache HTTP Server 2.4 (`mod_dav` + `mod_dav_fs` + `mod_auth_digest`)
 * enforcing RFC 2617 / 7616 HTTP Digest Authentication and advertising Apache partial-PUT
 * (`<http://apache.org/dav/propset/fs/1>`).
 */
export async function startApacheDigestWebdavServer({
  apache2Bin,
  username = "rs-digest-user",
  password = "P@ss$w0rd!§é2027",
  realm = "RemotelySaveApacheDigestE2E",
  pathPrefix = "",
} = {}) {
  const port = await getFreePort();
  const workDir = fs.mkdtempSync(
    path.join(getE2ETmpRoot(), "rs-apache-digest-")
  );
  const docRoot = path.join(workDir, "docroot");
  const varDir = path.join(workDir, "var");
  const cleanPrefix = pathPrefix.replace(/^\/+|\/+$/g, "");
  const effectiveRootDir =
    cleanPrefix === "" ? docRoot : path.join(docRoot, cleanPrefix);
  fs.mkdirSync(effectiveRootDir, { recursive: true });
  fs.mkdirSync(varDir, { recursive: true });
  chmodRecursiveWorldWritable(workDir);

  const mimeTypesPath = path.join(workDir, "mime.types");
  fs.writeFileSync(
    mimeTypesPath,
    "text/markdown md markdown\napplication/octet-stream bin dat\n",
    "utf8"
  );

  const digestUsersPath = path.join(workDir, "htdigest.users");
  const ha1 = crypto
    .createHash("md5")
    .update(`${username}:${realm}:${password}`, "utf8")
    .digest("hex");
  fs.writeFileSync(digestUsersPath, `${username}:${realm}:${ha1}\n`, "utf8");
  fs.chmodSync(digestUsersPath, 0o644);

  const modDirCandidates = [
    "/usr/lib/apache2/modules",
    "/usr/lib64/httpd/modules",
    "/usr/libexec/apache2",
  ];
  const modDir =
    modDirCandidates.find((d) => fs.existsSync(path.join(d, "mod_dav.so"))) ||
    "/usr/lib/apache2/modules";
  const maybeLoad = (modName, soFile) =>
    fs.existsSync(path.join(modDir, soFile))
      ? `LoadModule ${modName} "${path.join(modDir, soFile)}"`
      : "";

  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const errorLogPath = path.join(varDir, "error.log");
  const confPath = path.join(workDir, "httpd.conf");
  const conf = [
    `ServerRoot "${workDir}"`,
    `DefaultRuntimeDir "${varDir}"`,
    `PidFile "${varDir}/httpd.pid"`,
    `ServerName 127.0.0.1`,
    `Listen 127.0.0.1:${port}`,
    isRoot ? "User www-data\nGroup www-data" : "",
    maybeLoad("mpm_event_module", "mod_mpm_event.so"),
    maybeLoad("unixd_module", "mod_unixd.so"),
    maybeLoad("authn_core_module", "mod_authn_core.so"),
    maybeLoad("authn_file_module", "mod_authn_file.so"),
    maybeLoad("authz_core_module", "mod_authz_core.so"),
    maybeLoad("authz_user_module", "mod_authz_user.so"),
    maybeLoad("auth_digest_module", "mod_auth_digest.so"),
    maybeLoad("dav_module", "mod_dav.so"),
    maybeLoad("dav_fs_module", "mod_dav_fs.so"),
    maybeLoad("headers_module", "mod_headers.so"),
    maybeLoad("mime_module", "mod_mime.so"),
    maybeLoad("alias_module", "mod_alias.so"),
    maybeLoad("setenvif_module", "mod_setenvif.so"),
    `TypesConfig "${mimeTypesPath}"`,
    `ErrorLog "${errorLogPath}"`,
    `LogLevel warn`,
    `DavLockDB "${varDir}/DavLock"`,
    `DocumentRoot "${docRoot}"`,
    `<Directory "${docRoot}">`,
    `  Dav On`,
    `  Options None`,
    `  AllowOverride None`,
    `  AuthType Digest`,
    `  AuthName "${realm}"`,
    `  AuthDigestProvider file`,
    `  AuthUserFile "${digestUsersPath}"`,
    `  Require valid-user`,
    `</Directory>`,
    "",
  ]
    .filter(Boolean)
    .join("\n");
  fs.writeFileSync(confPath, conf, "utf8");

  const proc = spawn(apache2Bin, ["-DFOREGROUND", "-f", confPath], {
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
    const errLog = fs.existsSync(errorLogPath)
      ? fs.readFileSync(errorLogPath, "utf8")
      : "";
    throw new Error(
      `Apache Digest WebDAV failed to start: ${err.message}\n${stderrTail}\n${errLog}`
    );
  }

  const address =
    cleanPrefix === ""
      ? `http://127.0.0.1:${port}`
      : `http://127.0.0.1:${port}/${cleanPrefix}`;

  return {
    address,
    origin: `http://127.0.0.1:${port}`,
    port,
    username,
    password,
    realm,
    authType: "digest",
    pathPrefix: cleanPrefix,
    rootDir: effectiveRootDir,
    fixPermissions() {
      if (isRoot) {
        chmodRecursiveWorldWritable(effectiveRootDir);
      }
    },
    async close() {
      await stopProcess(proc);
      fs.rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/**
 * Starts Microsoft's official open-source Azurite Blob Storage server (`azurite-blob`),
 * configures CORS for browser/Obsidian Electron renderer requests, and mints real
 * Container SAS URLs signed with `StorageSharedKeyCredential`.
 */
export async function startAzuriteServer({
  azuriteBin,
  accountName = AZURITE_DEFAULT_ACCOUNT,
  accountKey = AZURITE_DEFAULT_KEY,
} = {}) {
  const port = await getFreePort();
  const proc = spawn(
    azuriteBin,
    [
      "--silent",
      "--inMemoryPersistence",
      "--skipApiVersionCheck",
      "--blobHost",
      "127.0.0.1",
      "--blobPort",
      String(port),
    ],
    { stdio: ["ignore", "ignore", "pipe"] }
  );

  let stderrTail = "";
  proc.stderr.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-4000);
  });

  try {
    await waitForTcpPort(port, 15000);
  } catch (err) {
    await stopProcess(proc);
    throw new Error(`Azurite failed to start: ${err.message}\n${stderrTail}`);
  }

  const endpoint = `http://127.0.0.1:${port}/${accountName}`;
  const credential = new StorageSharedKeyCredential(accountName, accountKey);
  const serviceClient = new BlobServiceClient(endpoint, credential);

  // Enable permissive CORS so real Obsidian Desktop (Origin: app://obsidian.md) XHR/fetch succeeds
  await serviceClient.setProperties({
    cors: [
      {
        allowedOrigins: "*",
        allowedMethods: "GET,PUT,POST,DELETE,HEAD,OPTIONS",
        allowedHeaders: "*",
        exposedHeaders: "*",
        maxAgeInSeconds: 3600,
      },
    ],
  });

  return {
    endpoint,
    port,
    accountName,
    accountKey,
    serviceClient,
    async ensureContainerSasUrl(containerName) {
      const containerClient = serviceClient.getContainerClient(containerName);
      await containerClient.createIfNotExists();
      const sasUrl = await containerClient.generateSasUrl({
        permissions: ContainerSASPermissions.parse("racwdl"),
        startsOn: new Date(Date.now() - 3600 * 1000),
        expiresOn: new Date(Date.now() + 24 * 3600 * 1000),
      });
      return sasUrl;
    },
    async listBlobNames(containerName, prefix = "") {
      const containerClient = serviceClient.getContainerClient(containerName);
      const names = [];
      for await (const b of containerClient.listBlobsFlat({ prefix })) {
        names.push(b.name);
      }
      return names;
    },
    async writeRawBlob(containerName, blobName, content) {
      const containerClient = serviceClient.getContainerClient(containerName);
      const blobClient = containerClient.getBlockBlobClient(blobName);
      const buf = Buffer.isBuffer(content)
        ? content
        : Buffer.from(String(content), "utf8");
      await blobClient.uploadData(buf);
    },
    async readRawBlobText(containerName, blobName) {
      const containerClient = serviceClient.getContainerClient(containerName);
      const blobClient = containerClient.getBlockBlobClient(blobName);
      const buf = await blobClient.downloadToBuffer();
      return buf.toString("utf8");
    },
    async destroyContainer(containerName) {
      const containerClient = serviceClient.getContainerClient(containerName);
      await containerClient.deleteIfExists();
    },
    async close() {
      await stopProcess(proc);
    },
  };
}

function readHttpReqBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) =>
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    );
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function setPermissiveCorsHeaders(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS"
  );
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Expose-Headers", "*");
}

/**
 * Starts a stateful local Koofr API v2.1 contract server strictly implementing
 * `pro/src/koofrApi.d.ts` (`/oauth2/token`, `/api/v2.1/places`, `files/list`,
 * `files/folder`, `files/listrecursive` NDJSON, `files/info`, `files/put`,
 * `files/get`, `files/remove`) with browser/Obsidian CORS support.
 */
export async function startKoofrContractServer({
  mountId = "f13b5804-563d-4aed-b831-ca0246a1cad1",
  initialRefreshToken = "koofr-e2e-refresh-token",
  initialAccessToken = "koofr-e2e-access-token",
} = {}) {
  const store = new Map();
  const resetStore = () => {
    store.clear();
    store.set("/", {
      type: "dir",
      modified: 1700000000000,
      content: Buffer.alloc(0),
    });
  };
  resetStore();

  const validAccessTokens = new Set([initialAccessToken]);
  const validRefreshTokens = new Set([initialRefreshToken]);
  let issuedCounter = 0;

  const normKoofrPath = (raw) => {
    let clean = String(raw || "/").trim();
    if (!clean.startsWith("/")) clean = `/${clean}`;
    clean = clean.replace(/\/+/g, "/");
    if (clean.length > 1 && clean.endsWith("/")) {
      clean = clean.slice(0, -1);
    }
    return clean;
  };

  const toFilesFile = (fullPath, entry) => ({
    name: fullPath === "/" ? "" : fullPath.split("/").pop() || "",
    type: entry.type,
    modified: entry.modified,
    size: entry.type === "dir" ? 0 : entry.content.byteLength,
    contentType:
      entry.type === "dir" ? "" : entry.contentType || "application/octet-stream",
    hash:
      entry.type === "dir"
        ? undefined
        : crypto.createHash("md5").update(entry.content).digest("hex"),
    tags: {},
  });

  const server = http.createServer(async (req, res) => {
    setPermissiveCorsHeaders(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const body = await readHttpReqBody(req);
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "POST" && url.pathname === "/oauth2/token") {
      const params = new URLSearchParams(body.toString("utf8"));
      const grantType = params.get("grant_type");
      if (grantType === "refresh_token") {
        const rt = params.get("refresh_token") || "";
        if (!validRefreshTokens.has(rt)) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "invalid_grant",
              error_description: "Unknown refresh token",
            })
          );
          return;
        }
      }
      issuedCounter += 1;
      const nextAccess = `koofr-access-${issuedCounter}`;
      const nextRefresh = `koofr-refresh-${issuedCounter}`;
      validAccessTokens.add(nextAccess);
      validRefreshTokens.add(nextRefresh);
      const json = JSON.stringify({
        token_type: "Bearer",
        access_token: nextAccess,
        expires_in: 3600,
        refresh_token: nextRefresh,
        scope: "public",
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(json);
      return;
    }

    const authHeader = req.headers.authorization || "";
    const bearer = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length).trim()
      : "";
    if (!bearer || !validAccessTokens.has(bearer)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "InvalidToken", message: "Invalid access token" },
        })
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v2.1/places") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          places: [{ id: mountId, name: "Koofr Primary", isPrimary: true }],
        })
      );
      return;
    }

    const mountPrefix = `/api/v2.1/mounts/${mountId}/files/`;
    const contentMountPrefix = `/content/api/v2.1/mounts/${mountId}/files/`;

    if (req.method === "GET" && url.pathname === `${mountPrefix}list`) {
      const dirPath = normKoofrPath(url.searchParams.get("path") || "/");
      const dirEntry = store.get(dirPath);
      if (!dirEntry || dirEntry.type !== "dir") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NotFound" } }));
        return;
      }
      const prefix = dirPath === "/" ? "/" : `${dirPath}/`;
      const files = [];
      for (const [k, v] of store.entries()) {
        if (k === dirPath || !k.startsWith(prefix)) continue;
        const rel = k.slice(prefix.length);
        if (rel.includes("/")) continue;
        files.push(toFilesFile(k, v));
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ files }));
      return;
    }

    if (req.method === "POST" && url.pathname === `${mountPrefix}folder`) {
      const parentPath = normKoofrPath(url.searchParams.get("path") || "/");
      const parentEntry = store.get(parentPath);
      if (!parentEntry || parentEntry.type !== "dir") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "ParentNotFound" } }));
        return;
      }
      const payload = JSON.parse(body.toString("utf8") || "{}");
      const name = String(payload.name || "").trim();
      if (!name || name.includes("/")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "InvalidName" } }));
        return;
      }
      const fullPath =
        parentPath === "/" ? `/${name}` : `${parentPath}/${name}`;
      if (!store.has(fullPath)) {
        store.set(fullPath, {
          type: "dir",
          modified: Date.now(),
          content: Buffer.alloc(0),
        });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ name }));
      return;
    }

    if (
      req.method === "GET" &&
      url.pathname === `${contentMountPrefix}listrecursive`
    ) {
      const basePath = normKoofrPath(url.searchParams.get("path") || "/");
      const baseEntry = store.get(basePath);
      if (!baseEntry || baseEntry.type !== "dir") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NotFound" } }));
        return;
      }
      const lines = [
        JSON.stringify({
          type: "file",
          path: "/",
          file: toFilesFile(basePath, baseEntry),
        }),
      ];
      const prefix = basePath === "/" ? "/" : `${basePath}/`;
      const sortedKeys = [...store.keys()].sort();
      for (const k of sortedKeys) {
        if (k === basePath || !k.startsWith(prefix)) continue;
        const rel = `/${k.slice(prefix.length)}`;
        lines.push(
          JSON.stringify({
            type: "file",
            path: rel,
            file: toFilesFile(k, store.get(k)),
          })
        );
      }
      const ndjson = `${lines.join("\n")}\n`;
      res.writeHead(200, {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(ndjson)),
      });
      res.end(ndjson);
      return;
    }

    if (req.method === "GET" && url.pathname === `${mountPrefix}info`) {
      const targetPath = normKoofrPath(url.searchParams.get("path") || "/");
      const entry = store.get(targetPath);
      if (!entry) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NotFound" } }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(toFilesFile(targetPath, entry)));
      return;
    }

    if (req.method === "POST" && url.pathname === `${contentMountPrefix}put`) {
      const parentPath = normKoofrPath(url.searchParams.get("path") || "/");
      const parentEntry = store.get(parentPath);
      if (!parentEntry || parentEntry.type !== "dir") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "ParentNotFound" } }));
        return;
      }
      const filename = url.searchParams.get("filename") || "";
      const modifiedParam = url.searchParams.get("modified");
      const modified =
        modifiedParam !== null && modifiedParam !== ""
          ? Number(modifiedParam)
          : Date.now();
      const fullPath =
        parentPath === "/" ? `/${filename}` : `${parentPath}/${filename}`;
      const entry = {
        type: "file",
        modified: Number.isFinite(modified) ? modified : Date.now(),
        content: body,
        contentType: req.headers["content-type"] || "application/octet-stream",
      };
      store.set(fullPath, entry);
      if (url.searchParams.get("info") === "false") {
        res.writeHead(200);
        res.end();
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(toFilesFile(fullPath, entry)));
      }
      return;
    }

    if (req.method === "GET" && url.pathname === `${contentMountPrefix}get`) {
      const targetPath = normKoofrPath(url.searchParams.get("path") || "/");
      const entry = store.get(targetPath);
      if (!entry || entry.type !== "file") {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NotFound" } }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": entry.contentType || "application/octet-stream",
        "Content-Length": String(entry.content.byteLength),
      });
      res.end(entry.content);
      return;
    }

    if (req.method === "DELETE" && url.pathname === `${mountPrefix}remove`) {
      const targetPath = normKoofrPath(url.searchParams.get("path") || "/");
      if (!store.has(targetPath)) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { code: "NotFound" } }));
        return;
      }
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

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: {
          code: "RouteNotFound",
          message: `${req.method} ${url.pathname}`,
        },
      })
    );
  });

  await new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const api = `http://127.0.0.1:${port}`;

  return {
    api,
    port,
    mountId,
    accessToken: initialAccessToken,
    refreshToken: initialRefreshToken,
    store,
    resetStore,
    listPathsUnder(prefix = "/") {
      const norm = normKoofrPath(prefix);
      const pfx = norm === "/" ? "/" : `${norm}/`;
      return [...store.keys()].filter((k) => k.startsWith(pfx)).sort();
    },
    writeRawFile(koofrFullPath, content, modified = Date.now()) {
      const norm = normKoofrPath(koofrFullPath);
      const parts = norm.split("/").filter(Boolean);
      let cur = "";
      for (let i = 0; i < parts.length - 1; i += 1) {
        cur += `/${parts[i]}`;
        if (!store.has(cur)) {
          store.set(cur, {
            type: "dir",
            modified,
            content: Buffer.alloc(0),
          });
        }
      }
      store.set(norm, {
        type: "file",
        modified,
        content: Buffer.isBuffer(content)
          ? content
          : Buffer.from(String(content), "utf8"),
      });
    },
    readRawFileText(koofrFullPath) {
      const entry = store.get(normKoofrPath(koofrFullPath));
      assert.ok(entry && entry.type === "file", `Missing Koofr file ${koofrFullPath}`);
      return entry.content.toString("utf8");
    },
    exportPrefixToDir(remoteBaseDir, targetLocalDir) {
      const base = normKoofrPath(remoteBaseDir);
      const pfx = base === "/" ? "/" : `${base}/`;
      fs.rmSync(targetLocalDir, { recursive: true, force: true });
      fs.mkdirSync(targetLocalDir, { recursive: true });
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(pfx)) continue;
        const rel = k.slice(pfx.length);
        const outPath = path.join(targetLocalDir, rel);
        if (v.type === "dir") {
          fs.mkdirSync(outPath, { recursive: true });
        } else {
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          fs.writeFileSync(outPath, v.content);
          const dt = new Date(v.modified);
          fs.utimesSync(outPath, dt, dt);
        }
      }
    },
    importDirToPrefix(sourceLocalDir, remoteBaseDir) {
      const base = normKoofrPath(remoteBaseDir);
      const pfx = base === "/" ? "/" : `${base}/`;
      for (const k of [...store.keys()]) {
        if (k.startsWith(pfx)) store.delete(k);
      }
      // Ensure base dir chain exists
      const baseSegs = base.split("/").filter(Boolean);
      let curBase = "";
      for (const s of baseSegs) {
        curBase += `/${s}`;
        if (!store.has(curBase)) {
          store.set(curBase, {
            type: "dir",
            modified: Date.now(),
            content: Buffer.alloc(0),
          });
        }
      }
      const walkLocal = (dir, relBase = "") => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
          const kPath = base === "/" ? `/${rel}` : `${base}/${rel}`;
          const st = fs.statSync(full);
          if (entry.isDirectory()) {
            store.set(kPath, {
              type: "dir",
              modified: Math.floor(st.mtimeMs),
              content: Buffer.alloc(0),
            });
            walkLocal(full, rel);
          } else if (entry.isFile()) {
            store.set(kPath, {
              type: "file",
              modified: Math.floor(st.mtimeMs),
              content: fs.readFileSync(full),
            });
          }
        }
      };
      if (fs.existsSync(sourceLocalDir)) {
        walkLocal(sourceLocalDir);
      }
    },
    async close() {
      await new Promise((r) => server.close(() => r()));
    },
  };
}

function parseMultipartRelatedBuffer(contentType, rawBody) {
  const m = String(contentType || "").match(/boundary="?([^";\s]+)"?/i);
  if (!m) return { meta: {}, mediaBuf: Buffer.alloc(0), mediaType: "application/octet-stream" };
  const boundaryBytes = Buffer.from(`--${m[1]}`, "utf8");
  const positions = [];
  let searchFrom = 0;
  while (searchFrom <= rawBody.length - boundaryBytes.length) {
    const idx = rawBody.indexOf(boundaryBytes, searchFrom);
    if (idx < 0) break;
    positions.push(idx);
    searchFrom = idx + boundaryBytes.length;
  }
  let meta = {};
  let mediaBuf = Buffer.alloc(0);
  let mediaType = "application/octet-stream";
  for (let i = 0; i < positions.length - 1; i += 1) {
    let partStart = positions[i] + boundaryBytes.length;
    if (rawBody[partStart] === 0x2d && rawBody[partStart + 1] === 0x2d) break;
    if (rawBody[partStart] === 0x0d && rawBody[partStart + 1] === 0x0a) {
      partStart += 2;
    } else if (rawBody[partStart] === 0x0a) {
      partStart += 1;
    }
    let partEnd = positions[i + 1];
    if (rawBody[partEnd - 2] === 0x0d && rawBody[partEnd - 1] === 0x0a) {
      partEnd -= 2;
    } else if (rawBody[partEnd - 1] === 0x0a) {
      partEnd -= 1;
    }
    const partSlice = rawBody.subarray(partStart, partEnd);
    let sepIdx = partSlice.indexOf(Buffer.from("\r\n\r\n"));
    let sepLen = 4;
    if (sepIdx < 0) {
      sepIdx = partSlice.indexOf(Buffer.from("\n\n"));
      sepLen = 2;
    }
    if (sepIdx < 0) continue;
    const hdrText = partSlice.subarray(0, sepIdx).toString("utf8");
    const bodySlice = partSlice.subarray(sepIdx + sepLen);
    if (/application\/json/i.test(hdrText)) {
      meta = JSON.parse(bodySlice.toString("utf8"));
    } else {
      const ctm = hdrText.match(/content-type:\s*([^\r\n;]+)/i);
      if (ctm) mediaType = ctm[1].trim();
      mediaBuf = Buffer.from(bodySlice);
    }
  }
  return { meta, mediaBuf, mediaType };
}

/**
 * Starts Vercel's open-source `emulate` Google service (`emulate start -s google`)
 * and exposes BOTH:
 * 1. `rawEmulateUrl`: direct untouched `vercel-labs/emulate@0.15.0` endpoint (for
 *    verifying native compatibility and documenting exact emulator limitations).
 * 2. `apiBaseUrl` / `oauthBaseUrl`: a transparent spec-compliance gateway backed by
 *    the running `vercel-labs/emulate` instance that fills the 4 verified Google Drive
 *    v3 gaps in `emulate@0.15.0` (`PATCH /drive/v3/files/:id` `trashed: true`,
 *    `PATCH /upload/drive/v3/files/:id` content updates, `256 KiB`-aligned
 *    `uploadType=resumable` sessions, `modifiedTime` persistence, and `Range 206`).
 */
export async function startVercelEmulateGoogleServer({ emulateBin } = {}) {
  // Reserve 5 consecutive ports so `emulate -p basePort` never collides with busy ports
  const basePort = await getFreePort();
  const proc = spawn(
    emulateBin,
    ["start", "-s", "google", "-p", String(basePort)],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  let startupOut = "";
  const rawEmulateUrl = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(`Timed out waiting for vercel-labs/emulate Google: ${startupOut}`)
      );
    }, 15000);
    const onChunk = (chunk) => {
      startupOut += String(chunk);
      const m = startupOut.match(/http:\/\/(?:localhost|127\.0\.0\.1):(\d+)/);
      if (m && startupOut.includes("Ready.")) {
        clearTimeout(timer);
        resolve(`http://127.0.0.1:${m[1]}`);
      }
    };
    proc.stdout.on("data", onChunk);
    proc.stderr.on("data", onChunk);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(
        new Error(`vercel-labs/emulate exited early (${code}): ${startupOut}`)
      );
    });
  });

  // Mint real OAuth2 access_token + refresh_token from vercel-labs/emulate's Google OAuth2 server
  async function issueOAuthTokens({
    clientId = "",
    clientSecret = "",
    scope = "https://www.googleapis.com/auth/drive.file",
  } = {}) {
    const authPageRsp = await fetch(
      `${rawEmulateUrl}/o/oauth2/v2/auth?response_type=code&client_id=${encodeURIComponent(
        clientId
      )}&redirect_uri=${encodeURIComponent(
        "http://127.0.0.1/cb"
      )}&scope=${encodeURIComponent(scope)}&access_type=offline&state=rs`
    );
    const html = await authPageRsp.text();
    const emailMatch = html.match(/value="([^"]+@[^"]+)"/);
    const seededEmail = emailMatch ? emailMatch[1] : "testuser@gmail.com";

    const cbRsp = await fetch(`${rawEmulateUrl}/o/oauth2/v2/auth/callback`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        email: seededEmail,
        client_id: clientId,
        redirect_uri: "http://127.0.0.1/cb",
        scope,
        access_type: "offline",
        state: "rs",
      }),
      redirect: "manual",
    });
    const loc = cbRsp.headers.get("location") || "";
    const code = loc
      ? new URL(loc, "http://127.0.0.1").searchParams.get("code")
      : null;
    assert.ok(code, `Failed to obtain OAuth2 code from emulate (loc=${loc})`);

    const tokRsp = await fetch(`${rawEmulateUrl}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: "http://127.0.0.1/cb",
      }),
    });
    assert.equal(tokRsp.status, 200, "Emulate OAuth2 token exchange failed");
    const tokJson = await tokRsp.json();
    return {
      email: seededEmail,
      accessToken: tokJson.access_token,
      refreshToken: tokJson.refresh_token,
      expiresIn: tokJson.expires_in,
    };
  }

  // Overlay state solely for the 4 verified Google Drive API v3 features omitted by emulate@0.15.0
  const trashedIds = new Set();
  const modifiedTimes = new Map();
  const contentOverrides = new Map(); // fileId -> { buf: Buffer, mimeType: string }
  const resumableSessions = new Map(); // sessionId -> { isUpdate, targetFileId, meta, mimeType, totalSize, chunks: Buffer[], received: number, authHeader: string }

  const decorateDriveFile = (item) => {
    if (!item || typeof item !== "object" || !item.id) return item;
    const out = { ...item };
    if (trashedIds.has(item.id)) {
      out.trashed = true;
    }
    if (modifiedTimes.has(item.id)) {
      out.modifiedTime = modifiedTimes.get(item.id);
    }
    if (contentOverrides.has(item.id)) {
      const ov = contentOverrides.get(item.id);
      out.size = String(ov.buf.byteLength);
      out.md5Checksum = crypto.createHash("md5").update(ov.buf).digest("hex");
    }
    return out;
  };

  let gatewayOrigin = "";
  const gateway = http.createServer(async (req, res) => {
    setPermissiveCorsHeaders(res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const body = await readHttpReqBody(req);
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const authHeader = req.headers.authorization || "";

    // 1) Resumable upload chunk PUT endpoint (`/__resumable/:sessionId`)
    if (req.method === "PUT" && url.pathname.startsWith("/__resumable/")) {
      const sessionId = url.pathname.slice("/__resumable/".length);
      const sess = resumableSessions.get(sessionId);
      if (!sess) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Upload session not found" } }));
        return;
      }
      const contentRange = String(req.headers["content-range"] || "");
      const m = contentRange.match(/^bytes (\d+)-(\d+)\/(\d+|\*)$/);
      if (m) {
        const start = Number(m[1]);
        const end = Number(m[2]);
        const total = m[3] === "*" ? sess.totalSize : Number(m[3]);
        const chunkLen = end - start + 1;
        // Official Google Drive v3 Resumable spec: non-final chunks MUST be multiples of 256 KiB (262,144 bytes)
        const isFinalChunk = end + 1 === total;
        if (!isFinalChunk && chunkLen % (256 * 1024) !== 0) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message: `Invalid Google Drive resumable chunk size ${chunkLen}: must be a multiple of 262144`,
              },
            })
          );
          return;
        }
        assert.equal(start, sess.received, "Out-of-order resumable chunk offset");
        assert.equal(body.byteLength, chunkLen, "Chunk Content-Range length mismatch");
        sess.chunks.push(body);
        sess.received += body.byteLength;
        if (!isFinalChunk) {
          res.writeHead(308, { Range: `bytes=0-${end}` });
          res.end();
          return;
        }
      } else {
        sess.chunks.push(body);
        sess.received += body.byteLength;
      }

      const fullBuf = Buffer.concat(sess.chunks);
      resumableSessions.delete(sessionId);
      contentOverrides.set(sess.targetFileId, {
        buf: fullBuf,
        mimeType: sess.mimeType,
      });
      if (sess.meta?.modifiedTime) {
        modifiedTimes.set(sess.targetFileId, sess.meta.modifiedTime);
      }

      const getRsp = await fetch(
        `${rawEmulateUrl}/drive/v3/files/${encodeURIComponent(sess.targetFileId)}`,
        { headers: { Authorization: authHeader || sess.authHeader } }
      );
      const rawItem = await getRsp.json();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(decorateDriveFile(rawItem)));
      return;
    }

    // 2) Resumable session initiation (`POST` or `PATCH` `/upload/drive/v3/files[/:fileId]?uploadType=resumable`)
    if (
      (req.method === "POST" || req.method === "PATCH") &&
      (url.pathname === "/upload/drive/v3/files" ||
        url.pathname.startsWith("/upload/drive/v3/files/")) &&
      url.searchParams.get("uploadType") === "resumable"
    ) {
      const meta = body.byteLength > 0 ? JSON.parse(body.toString("utf8")) : {};
      const isUpdate = req.method === "PATCH";
      let targetFileId = "";
      if (isUpdate) {
        // Google Drive API v3 `files.update` forbids `parents` in update metadata body
        if (meta.parents !== undefined) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                message:
                  "The parents field is not directly writable in update requests.",
              },
            })
          );
          return;
        }
        targetFileId = decodeURIComponent(
          url.pathname.slice("/upload/drive/v3/files/".length)
        );
        const checkRsp = await fetch(
          `${rawEmulateUrl}/drive/v3/files/${encodeURIComponent(targetFileId)}`,
          { headers: { Authorization: authHeader } }
        );
        if (checkRsp.status !== 200) {
          res.writeHead(checkRsp.status, { "Content-Type": "application/json" });
          res.end(await checkRsp.text());
          return;
        }
        if (meta.name) {
          await fetch(
            `${rawEmulateUrl}/drive/v3/files/${encodeURIComponent(targetFileId)}`,
            {
              method: "PATCH",
              headers: {
                Authorization: authHeader,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({ name: meta.name }),
            }
          );
        }
      } else {
        const createRsp = await fetch(`${rawEmulateUrl}/drive/v3/files`, {
          method: "POST",
          headers: {
            Authorization: authHeader,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            name: meta.name,
            mimeType:
              req.headers["x-upload-content-type"] || "application/octet-stream",
            parents: meta.parents,
          }),
        });
        if (createRsp.status !== 200 && createRsp.status !== 201) {
          res.writeHead(createRsp.status, { "Content-Type": "application/json" });
          res.end(await createRsp.text());
          return;
        }
        const createdItem = await createRsp.json();
        targetFileId = createdItem.id;
      }

      const totalSize = Number(req.headers["x-upload-content-length"] || "0");
      const sessionId = crypto.randomBytes(12).toString("hex");
      resumableSessions.set(sessionId, {
        isUpdate,
        targetFileId,
        meta,
        mimeType:
          String(req.headers["x-upload-content-type"] || "application/octet-stream"),
        totalSize,
        chunks: [],
        received: 0,
        authHeader,
      });
      res.writeHead(200, {
        Location: `${gatewayOrigin}/__resumable/${sessionId}`,
        "Content-Length": "0",
      });
      res.end();
      return;
    }

    // 3) Multipart update on existing file (`PATCH /upload/drive/v3/files/:fileId?uploadType=multipart`)
    if (
      req.method === "PATCH" &&
      url.pathname.startsWith("/upload/drive/v3/files/") &&
      url.searchParams.get("uploadType") === "multipart"
    ) {
      const ct = String(req.headers["content-type"] || "");
      if (!ct.toLowerCase().includes("multipart/related")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "Expected Content-Type: multipart/related" },
          })
        );
        return;
      }
      const fileId = decodeURIComponent(
        url.pathname.slice("/upload/drive/v3/files/".length)
      );
      const { meta, mediaBuf, mediaType } = parseMultipartRelatedBuffer(ct, body);
      if (meta.parents !== undefined) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message:
                "The parents field is not directly writable in update requests.",
            },
          })
        );
        return;
      }
      const patchRsp = await fetch(
        `${rawEmulateUrl}/drive/v3/files/${encodeURIComponent(fileId)}`,
        {
          method: "PATCH",
          headers: {
            Authorization: authHeader,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(meta.name ? { name: meta.name } : {}),
        }
      );
      if (patchRsp.status !== 200) {
        res.writeHead(patchRsp.status, { "Content-Type": "application/json" });
        res.end(await patchRsp.text());
        return;
      }
      const updatedItem = await patchRsp.json();
      contentOverrides.set(fileId, { buf: mediaBuf, mimeType: mediaType });
      if (meta.modifiedTime) {
        modifiedTimes.set(fileId, meta.modifiedTime);
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(decorateDriveFile(updatedItem)));
      return;
    }

    // 4) Multipart create (`POST /upload/drive/v3/files?uploadType=multipart`) -> forward to emulate + record exact binary & modifiedTime
    if (
      req.method === "POST" &&
      url.pathname === "/upload/drive/v3/files" &&
      url.searchParams.get("uploadType") === "multipart"
    ) {
      const ct = String(req.headers["content-type"] || "");
      const { meta, mediaBuf, mediaType } = parseMultipartRelatedBuffer(ct, body);
      const fwdRsp = await fetch(
        `${rawEmulateUrl}${url.pathname}${url.search}`,
        {
          method: "POST",
          headers: {
            Authorization: authHeader,
            "Content-Type": ct,
          },
          body,
        }
      );
      const rawText = await fwdRsp.text();
      if (fwdRsp.status === 200 || fwdRsp.status === 201) {
        const created = JSON.parse(rawText);
        if (meta.modifiedTime) {
          modifiedTimes.set(created.id, meta.modifiedTime);
        }
        contentOverrides.set(created.id, { buf: mediaBuf, mimeType: mediaType });
        res.writeHead(fwdRsp.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(decorateDriveFile(created)));
        return;
      }
      res.writeHead(fwdRsp.status, { "Content-Type": "application/json" });
      res.end(rawText);
      return;
    }

    // 5) Metadata create (`POST /drive/v3/files`) -> forward to emulate + record modifiedTime
    if (req.method === "POST" && url.pathname === "/drive/v3/files") {
      const meta = body.byteLength > 0 ? JSON.parse(body.toString("utf8")) : {};
      const fwdRsp = await fetch(
        `${rawEmulateUrl}${url.pathname}${url.search}`,
        {
          method: "POST",
          headers: {
            Authorization: authHeader,
            "Content-Type":
              String(req.headers["content-type"] || "application/json"),
          },
          body,
        }
      );
      const rawText = await fwdRsp.text();
      if (fwdRsp.status === 200 || fwdRsp.status === 201) {
        const created = JSON.parse(rawText);
        if (meta.modifiedTime) {
          modifiedTimes.set(created.id, meta.modifiedTime);
        }
        res.writeHead(fwdRsp.status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(decorateDriveFile(created)));
        return;
      }
      res.writeHead(fwdRsp.status, { "Content-Type": "application/json" });
      res.end(rawText);
      return;
    }

    // 6) Metadata PATCH (`PATCH /drive/v3/files/:fileId`, e.g. `{"trashed": true}`)
    if (req.method === "PATCH" && url.pathname.startsWith("/drive/v3/files/")) {
      const ct = String(req.headers["content-type"] || "");
      if (!ct.toLowerCase().includes("application/json")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "PATCH /drive/v3/files/:fileId requires Content-Type: application/json",
            },
          })
        );
        return;
      }
      const fileId = decodeURIComponent(
        url.pathname.slice("/drive/v3/files/".length)
      );
      const patchBody =
        body.byteLength > 0 ? JSON.parse(body.toString("utf8")) : {};
      const fwdRsp = await fetch(
        `${rawEmulateUrl}${url.pathname}${url.search}`,
        {
          method: "PATCH",
          headers: {
            Authorization: authHeader,
            "Content-Type": "application/json",
          },
          body,
        }
      );
      const rawText = await fwdRsp.text();
      if (fwdRsp.status === 200) {
        if (patchBody.trashed === true) {
          trashedIds.add(fileId);
        } else if (patchBody.trashed === false) {
          trashedIds.delete(fileId);
        }
        if (patchBody.modifiedTime) {
          modifiedTimes.set(fileId, patchBody.modifiedTime);
        }
        const item = JSON.parse(rawText);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(decorateDriveFile(item)));
        return;
      }
      res.writeHead(fwdRsp.status, { "Content-Type": "application/json" });
      res.end(rawText);
      return;
    }

    // 7) List files (`GET /drive/v3/files`) -> forward to emulate + filter trashedIds + apply modifiedTime/size
    if (req.method === "GET" && url.pathname === "/drive/v3/files") {
      const fwdRsp = await fetch(
        `${rawEmulateUrl}${url.pathname}${url.search}`,
        {
          headers: authHeader ? { Authorization: authHeader } : {},
        }
      );
      const rawText = await fwdRsp.text();
      if (fwdRsp.status === 200) {
        const parsed = JSON.parse(rawText);
        const q = url.searchParams.get("q") || "";
        const excludeTrashed = /trashed\s*=\s*false/i.test(q);
        const nameMatch = q.match(/name\s*=\s*'((?:\\'|[^'])*)'/);
        const expectedName = nameMatch
          ? nameMatch[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\")
          : null;
        let files = (parsed.files || []).map(decorateDriveFile);
        if (excludeTrashed) {
          files = files.filter((f) => !f.trashed);
        }
        if (expectedName !== null) {
          files = files.filter((f) => f.name === expectedName);
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ...parsed, files }));
        return;
      }
      res.writeHead(fwdRsp.status, { "Content-Type": "application/json" });
      res.end(rawText);
      return;
    }

    // 8) Get file metadata or media (`GET /drive/v3/files/:fileId`)
    if (req.method === "GET" && url.pathname.startsWith("/drive/v3/files/")) {
      const fileId = decodeURIComponent(
        url.pathname.slice("/drive/v3/files/".length)
      );
      if (url.searchParams.get("alt") === "media") {
        let mediaBuf;
        let mimeType = "application/octet-stream";
        if (contentOverrides.has(fileId)) {
          const ov = contentOverrides.get(fileId);
          mediaBuf = ov.buf;
          mimeType = ov.mimeType;
        } else {
          const fwdRsp = await fetch(
            `${rawEmulateUrl}${url.pathname}${url.search}`,
            { headers: authHeader ? { Authorization: authHeader } : {} }
          );
          if (fwdRsp.status !== 200) {
            res.writeHead(fwdRsp.status, { "Content-Type": "application/json" });
            res.end(await fwdRsp.text());
            return;
          }
          mimeType =
            fwdRsp.headers.get("content-type") || "application/octet-stream";
          mediaBuf = Buffer.from(await fwdRsp.arrayBuffer());
        }

        const rangeHdr = String(req.headers.range || "");
        const rm = rangeHdr.match(/^bytes=(\d+)-(\d*)$/);
        if (rm && mediaBuf.byteLength > 0) {
          const start = Number(rm[1]);
          const end = rm[2]
            ? Math.min(Number(rm[2]), mediaBuf.byteLength - 1)
            : mediaBuf.byteLength - 1;
          const slice = mediaBuf.subarray(start, end + 1);
          res.writeHead(206, {
            "Content-Type": mimeType,
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${end}/${mediaBuf.byteLength}`,
            "Content-Length": String(slice.byteLength),
          });
          res.end(slice);
          return;
        }

        res.writeHead(200, {
          "Content-Type": mimeType,
          "Content-Length": String(mediaBuf.byteLength),
        });
        res.end(mediaBuf);
        return;
      }

      const fwdRsp = await fetch(
        `${rawEmulateUrl}${url.pathname}${url.search}`,
        { headers: authHeader ? { Authorization: authHeader } : {} }
      );
      const rawText = await fwdRsp.text();
      if (fwdRsp.status === 200) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(decorateDriveFile(JSON.parse(rawText))));
        return;
      }
      res.writeHead(fwdRsp.status, { "Content-Type": "application/json" });
      res.end(rawText);
      return;
    }

    // 9) Forward all other routes (`/oauth2/token`, `/oauth2/revoke`, `/o/oauth2/v2/...`) directly to emulate
    const fwdHeaders = {};
    if (req.headers["content-type"]) {
      fwdHeaders["Content-Type"] = String(req.headers["content-type"]);
    }
    if (authHeader) {
      fwdHeaders.Authorization = authHeader;
    }
    const fwdRsp = await fetch(`${rawEmulateUrl}${url.pathname}${url.search}`, {
      method: req.method || "GET",
      headers: fwdHeaders,
      body:
        req.method === "GET" || req.method === "HEAD" ? undefined : body,
      redirect: "manual",
    });
    const outBuf = Buffer.from(await fwdRsp.arrayBuffer());
    const rspHeaders = {};
    const ct = fwdRsp.headers.get("content-type");
    if (ct) rspHeaders["Content-Type"] = ct;
    const loc = fwdRsp.headers.get("location");
    if (loc) rspHeaders.Location = loc;
    res.writeHead(fwdRsp.status, rspHeaders);
    res.end(outBuf);
  });

  await new Promise((resolve, reject) => {
    gateway.on("error", reject);
    gateway.listen(0, "127.0.0.1", resolve);
  });
  const gwAddr = gateway.address();
  const gwPort = typeof gwAddr === "object" && gwAddr ? gwAddr.port : 0;
  gatewayOrigin = `http://127.0.0.1:${gwPort}`;

  const defaultTokens = await issueOAuthTokens();

  async function resolveBaseFolderId(remoteBaseDir, accessToken = defaultTokens.accessToken) {
    const segs = String(remoteBaseDir || "")
      .trim()
      .replace(/^\/+|\/+$/g, "")
      .split("/")
      .filter(Boolean);
    let currentId = "";
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      const q =
        i === 0
          ? `name = '${seg}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
          : `'${currentId}' in parents and name = '${seg}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
      const rsp = await fetch(
        `${gatewayOrigin}/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=1000`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      const data = await rsp.json();
      const found = (data.files || []).find((f) => f.name === seg && !f.trashed);
      if (found) {
        currentId = found.id;
      } else {
        const cr = await fetch(`${gatewayOrigin}/drive/v3/files`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            name: seg,
            mimeType: "application/vnd.google-apps.folder",
            ...(i > 0 ? { parents: [currentId] } : {}),
          }),
        });
        const created = await cr.json();
        currentId = created.id;
      }
    }
    return currentId;
  }

  return {
    rawEmulateUrl,
    rawOAuthBaseUrl: `${rawEmulateUrl}/oauth2`,
    apiBaseUrl: gatewayOrigin,
    oauthBaseUrl: `${gatewayOrigin}/oauth2`,
    accessToken: defaultTokens.accessToken,
    refreshToken: defaultTokens.refreshToken,
    issueOAuthTokens,
    async listVisibleNamesUnder(remoteBaseDir) {
      const rootId = await resolveBaseFolderId(remoteBaseDir);
      const names = [];
      const walk = async (parentId, prefix = "") => {
        const q = `'${parentId}' in parents and trashed = false`;
        const rsp = await fetch(
          `${gatewayOrigin}/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=1000`,
          { headers: { Authorization: `Bearer ${defaultTokens.accessToken}` } }
        );
        const data = await rsp.json();
        for (const f of data.files || []) {
          const rel = prefix ? `${prefix}/${f.name}` : f.name;
          if (f.mimeType === "application/vnd.google-apps.folder") {
            names.push(`${rel}/`);
            await walk(f.id, rel);
          } else {
            names.push(rel);
          }
        }
      };
      await walk(rootId);
      return names;
    },
    async exportFolderToDir(remoteBaseDir, targetLocalDir) {
      const rootId = await resolveBaseFolderId(remoteBaseDir);
      fs.rmSync(targetLocalDir, { recursive: true, force: true });
      fs.mkdirSync(targetLocalDir, { recursive: true });
      const walk = async (parentId, localCur) => {
        const q = `'${parentId}' in parents and trashed = false`;
        const rsp = await fetch(
          `${gatewayOrigin}/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=1000`,
          { headers: { Authorization: `Bearer ${defaultTokens.accessToken}` } }
        );
        const data = await rsp.json();
        for (const f of data.files || []) {
          const outPath = path.join(localCur, f.name);
          if (f.mimeType === "application/vnd.google-apps.folder") {
            fs.mkdirSync(outPath, { recursive: true });
            await walk(f.id, outPath);
          } else {
            fs.mkdirSync(path.dirname(outPath), { recursive: true });
            const dl = await fetch(
              `${gatewayOrigin}/drive/v3/files/${encodeURIComponent(f.id)}?alt=media`,
              { headers: { Authorization: `Bearer ${defaultTokens.accessToken}` } }
            );
            const buf = Buffer.from(await dl.arrayBuffer());
            fs.writeFileSync(outPath, buf);
            if (f.modifiedTime) {
              const dt = new Date(f.modifiedTime);
              if (!Number.isNaN(dt.valueOf())) {
                fs.utimesSync(outPath, dt, dt);
              }
            }
          }
        }
      };
      await walk(rootId, targetLocalDir);
    },
    async importDirToFolder(sourceLocalDir, remoteBaseDir) {
      const rootId = await resolveBaseFolderId(remoteBaseDir);
      // Trash all existing children under rootId first so deletions/renames mirror sourceLocalDir
      const q = `'${rootId}' in parents and trashed = false`;
      const rsp = await fetch(
        `${gatewayOrigin}/drive/v3/files?q=${encodeURIComponent(q)}&pageSize=1000`,
        { headers: { Authorization: `Bearer ${defaultTokens.accessToken}` } }
      );
      const existing = await rsp.json();
      for (const f of existing.files || []) {
        await fetch(
          `${gatewayOrigin}/drive/v3/files/${encodeURIComponent(f.id)}`,
          {
            method: "PATCH",
            headers: {
              Authorization: `Bearer ${defaultTokens.accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({ trashed: true }),
          }
        );
      }

      const uploadTree = async (localDir, parentId) => {
        for (const entry of fs.readdirSync(localDir, { withFileTypes: true })) {
          const full = path.join(localDir, entry.name);
          const st = fs.statSync(full);
          const mtimeIso = new Date(st.mtimeMs).toISOString();
          if (entry.isDirectory()) {
            const cr = await fetch(`${gatewayOrigin}/drive/v3/files`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${defaultTokens.accessToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                name: entry.name,
                mimeType: "application/vnd.google-apps.folder",
                modifiedTime: mtimeIso,
                parents: [parentId],
              }),
            });
            const folderObj = await cr.json();
            await uploadTree(full, folderObj.id);
          } else if (entry.isFile()) {
            const buf = fs.readFileSync(full);
            const initRsp = await fetch(
              `${gatewayOrigin}/upload/drive/v3/files?uploadType=resumable`,
              {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${defaultTokens.accessToken}`,
                  "Content-Type": "application/json",
                  "X-Upload-Content-Type": "application/octet-stream",
                  "X-Upload-Content-Length": String(buf.byteLength),
                },
                body: JSON.stringify({
                  name: entry.name,
                  modifiedTime: mtimeIso,
                  parents: [parentId],
                }),
              }
            );
            const loc = initRsp.headers.get("location");
            await fetch(loc, {
              method: "PUT",
              headers: { Authorization: `Bearer ${defaultTokens.accessToken}` },
              body: buf,
            });
          }
        }
      };
      if (fs.existsSync(sourceLocalDir)) {
        await uploadTree(sourceLocalDir, rootId);
      }
    },
    async close() {
      await new Promise((r) => gateway.close(() => r()));
      await stopProcess(proc);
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

  createAzureBlobCryptConfig({
    containerSasUrl,
    containerName,
    remotePrefix = "",
    cryptPassword,
  }) {
    const cleanPrefix = remotePrefix.replace(/^\/+|\/+$/g, "");
    const target =
      cleanPrefix === ""
        ? `azraw:${containerName}`
        : `azraw:${containerName}/${cleanPrefix}`;
    return this.createConfig({
      azraw: {
        type: "azureblob",
        sas_url: containerSasUrl,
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

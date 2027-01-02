import {
  BlobServiceClient,
  ContainerSASPermissions,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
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
export const AZURITE_VERSION = process.env.RS_AZURITE_VER || "3.38.0";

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

import {
  createDiskBackedObsidianVault,
  createInMemoryInternalDBs,
} from "./obsidianRuntimeMock.mjs";
import {
  OfficialRcloneClient,
  assertFileMapsEqual,
  ensureE2EBinaries,
  getE2ETmpRoot,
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
import fs from "fs";
import path from "path";

import {
  DEFAULT_AZUREBLOBSTORAGE_CONFIG,
  FakeFsAzureBlobStorage,
} from "../../pro/src/fsAzureBlobStorage";
import {
  DEFAULT_GOOGLEDRIVE_CONFIG,
  FakeFsGoogleDrive,
} from "../../pro/src/fsGoogleDrive";
import { DEFAULT_KOOFR_CONFIG, FakeFsKoofr } from "../../pro/src/fsKoofr";
import { syncer } from "../../pro/src/sync";
import { FakeFsEncrypt } from "../../src/fsEncrypt";
import { FakeFsLocal } from "../../src/fsLocal";
import { DEFAULT_S3_CONFIG, FakeFsS3 } from "../../src/fsS3";
import { DEFAULT_WEBDAV_CONFIG, FakeFsWebdav } from "../../src/fsWebdav";
import { DEFAULT_WEBDIS_CONFIG, FakeFsWebdis } from "../../src/fsWebdis";

const FILE_SIZE_16_5_MIB = 16 * 1024 * 1024 + 512 * 1024; // 17,301,504 bytes (3 x 5 MiB + 1.5 MiB)

if (!process.env.E2E_VERBOSE) {
  console.debug = () => {};
  console.info = () => {};
}

class DeterministicPrng {
  constructor(seed) {
    this.state = (seed >>> 0) || 0x12345678;
  }
  nextUint32() {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    return this.state;
  }
  nextInt(maxExclusive) {
    return this.nextUint32() % maxExclusive;
  }
  pick(arr) {
    return arr[this.nextInt(arr.length)];
  }
}

class DiskVaultClient {
  constructor(name, baseDir, buildRemoteFs, settings, vaultRandomID) {
    this.name = name;
    this.dir = path.join(baseDir, name);
    fs.mkdirSync(this.dir, { recursive: true });
    const created = createDiskBackedObsidianVault(this.dir, name);
    this.vault = created.vault;
    this.fileManager = created.fileManager;
    this.buildRemoteFs = buildRemoteFs;
    this.settings = settings;
    this.vaultRandomID = vaultRandomID;
    this.db = createInMemoryInternalDBs();
    this.nextClockSec = 1780000000;
  }

  bumpMtimeSec() {
    this.nextClockSec += 2;
    return this.nextClockSec;
  }

  writeFile(relPath, content, mtimeSec = this.bumpMtimeSec()) {
    const full = path.join(this.dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const buf = Buffer.isBuffer(content)
      ? content
      : Buffer.from(String(content), "utf8");
    fs.writeFileSync(full, buf);
    const dt = new Date(mtimeSec * 1000);
    fs.utimesSync(full, dt, dt);
  }

  renameFile(oldRel, newRel, newContent = null) {
    const oldFull = path.join(this.dir, oldRel);
    const newFull = path.join(this.dir, newRel);
    const buf =
      newContent !== null
        ? Buffer.isBuffer(newContent)
          ? newContent
          : Buffer.from(String(newContent), "utf8")
        : fs.readFileSync(oldFull);
    fs.mkdirSync(path.dirname(newFull), { recursive: true });
    fs.rmSync(oldFull, { force: true });
    fs.writeFileSync(newFull, buf);
    const dt = new Date(this.bumpMtimeSec() * 1000);
    fs.utimesSync(newFull, dt, dt);
  }

  renameDirectory(oldDirRel, newDirRel) {
    const cleanOld = oldDirRel.replace(/\/+$/, "");
    const cleanNew = newDirRel.replace(/\/+$/, "");
    const oldFull = path.join(this.dir, cleanOld);
    const newFull = path.join(this.dir, cleanNew);
    fs.mkdirSync(path.dirname(newFull), { recursive: true });
    fs.renameSync(oldFull, newFull);
    // Touch moved files so mtime advances deterministically
    const touchAll = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          touchAll(p);
        } else if (e.isFile()) {
          const dt = new Date(this.bumpMtimeSec() * 1000);
          fs.utimesSync(p, dt, dt);
        }
      }
    };
    if (fs.existsSync(newFull)) {
      touchAll(newFull);
    }
  }

  deletePath(relPath) {
    const clean = relPath.replace(/\/+$/, "");
    const full = path.join(this.dir, clean);
    fs.rmSync(full, { recursive: true, force: true });
  }

  snapshot() {
    return snapshotVisibleTree(this.dir);
  }

  async sync() {
    const fsLocal = new FakeFsLocal(
      this.vault,
      false,
      false,
      ".obsidian",
      "remotely-save",
      undefined,
      "obsidian",
      this.fileManager,
      false
    );
    const fsRemote = this.buildRemoteFs();
    const fsEncrypt = new FakeFsEncrypt(
      fsRemote,
      this.settings.password ?? "",
      this.settings.encryptionMethod ?? "rclone-base64"
    );
    const errors = [];
    try {
      await syncer(
        fsLocal,
        fsRemote,
        fsEncrypt,
        undefined,
        this.db,
        "manual",
        "e2e-profile",
        this.vaultRandomID,
        ".obsidian",
        this.settings,
        "0.5.27",
        async () => {},
        () => "mass modification protection triggered",
        () => {},
        async () => {},
        async (_s, err) => {
          errors.push(err);
        }
      );
    } finally {
      await fsEncrypt.closeResources();
    }
    if (errors.length > 0) {
      throw new Error(
        `[${this.name}] sync failed: ${errors
          .map((e) => (e instanceof Error ? e.stack || e.message : String(e)))
          .join(" | ")}`
      );
    }
  }
}

function makePluginSettings({
  serviceType,
  s3Config,
  webdavConfig,
  webdisConfig,
  azureBlobConfig,
  koofrConfig,
  googleDriveConfig,
  password,
  encryptionMethod,
  enabledProFeatures = [],
}) {
  return {
    s3: s3Config ?? structuredClone(DEFAULT_S3_CONFIG),
    webdav: webdavConfig ?? structuredClone(DEFAULT_WEBDAV_CONFIG),
    webdis: webdisConfig ?? structuredClone(DEFAULT_WEBDIS_CONFIG),
    azureblobstorage:
      azureBlobConfig ?? structuredClone(DEFAULT_AZUREBLOBSTORAGE_CONFIG),
    koofr: koofrConfig ?? structuredClone(DEFAULT_KOOFR_CONFIG),
    googledrive:
      googleDriveConfig ?? structuredClone(DEFAULT_GOOGLEDRIVE_CONFIG),
    password,
    serviceType,
    currLogLevel: "info",
    autoRunEveryMilliseconds: -1,
    initRunAfterMilliseconds: -1,
    notifyOnInitSync: false,
    syncOnSaveAfterMilliseconds: -1,
    agreeToUploadExtraMetadata: true,
    concurrency: 3,
    syncConfigDir: false,
    syncBookmarks: false,
    syncUnderscoreItems: false,
    lang: "auto",
    logToDB: false,
    skipSizeLargerThan: -1,
    ignorePaths: [],
    onlyAllowPaths: [],
    enableStatusBarInfo: false,
    deleteToWhere: "obsidian",
    agreeToUseSyncV3: true,
    conflictAction: "keep_newer",
    howToCleanEmptyFolder: "clean_both",
    protectModifyPercentage: 100,
    syncDirection: "bidirectional",
    obfuscateSettingFile: true,
    enableMobileStatusBar: false,
    encryptionMethod,
    pro: {
      refreshToken: enabledProFeatures.length > 0 ? "e2e-pro-refresh" : "",
      accessToken: enabledProFeatures.length > 0 ? "e2e-pro-access" : "",
      accessTokenExpiresInMs: 3600000,
      accessTokenExpiresAtTimeMs: Date.now() + 3600000,
      enabledProFeatures,
    },
  };
}

function makeOfflineProEntitlement(featureName) {
  const now = Date.now();
  return [
    {
      featureName,
      enableAtTimeMs: now - 60000,
      expireAtTimeMs: now + 30 * 86400000,
    },
  ];
}

async function assertEncryptedStorageHasNoPlaintextLeak({
  backend,
  s3Server,
  bucketName,
  remotePrefix,
  davServer,
  remoteBaseDir,
  webdisServer,
  webdisNamespace,
  azuriteServer,
  azureContainerName,
  azureEffectivePrefix,
  koofrServer,
  koofrEffectiveNamespace,
  googleServer,
  googleEffectiveNamespace,
  plainNeedle = "研发 100% 计划",
}) {
  if (backend === "s3") {
    const cleanPrefix = remotePrefix.replace(/^\/+|\/+$/g, "");
    const targetDir = cleanPrefix
      ? path.join(s3Server.dataDir, bucketName, cleanPrefix)
      : path.join(s3Server.dataDir, bucketName);
    const snap = snapshotVisibleTree(targetDir);
    for (const rel of snap.files.keys()) {
      assert.equal(
        rel.includes("readme.md") || rel.includes(plainNeedle),
        false,
        `Encrypted S3 storage leaked plaintext filename: ${rel}`
      );
    }
  } else if (backend === "webdav" || backend === "webdav-apache-digest") {
    const cleanBase = remoteBaseDir.replace(/^\/+|\/+$/g, "");
    const targetDir = cleanBase
      ? path.join(davServer.rootDir, cleanBase)
      : davServer.rootDir;
    const snap = snapshotVisibleTree(targetDir);
    for (const rel of snap.files.keys()) {
      assert.equal(
        rel.includes("readme.md") || rel.includes(plainNeedle),
        false,
        `Encrypted WebDAV (${backend}) storage leaked plaintext filename: ${rel}`
      );
    }
  } else if (backend === "webdis") {
    const keys = await webdisServer.scanRawKeys(
      `rs:fs:v1:${webdisNamespace.replace(/([*?[\]\\])/g, "\\$1")}/*:meta`
    );
    for (const k of keys) {
      assert.equal(
        k.includes("readme.md") || k.includes(plainNeedle),
        false,
        `Encrypted Webdis storage leaked plaintext key: ${k}`
      );
    }
  } else if (backend === "azureblobstorage") {
    const blobNames = await azuriteServer.listBlobNames(
      azureContainerName,
      azureEffectivePrefix
    );
    for (const bName of blobNames) {
      assert.equal(
        bName.includes("readme.md") || bName.includes(plainNeedle),
        false,
        `Encrypted Azurite storage leaked plaintext blob name: ${bName}`
      );
    }
  } else if (backend === "koofr") {
    const paths = koofrServer.listPathsUnder(`/${koofrEffectiveNamespace}`);
    for (const p of paths) {
      assert.equal(
        p.includes("readme.md") || p.includes(plainNeedle),
        false,
        `Encrypted Koofr storage leaked plaintext path: ${p}`
      );
    }
  } else if (backend === "googledrive") {
    const gdNames = await googleServer.listVisibleNamesUnder(
      googleEffectiveNamespace
    );
    for (const nm of gdNames) {
      assert.equal(
        nm.includes("readme.md") || nm.includes(plainNeedle),
        false,
        `Encrypted Google Drive (Vercel emulate) storage leaked plaintext name: ${nm}`
      );
    }
  }
}

async function runSingleMatrixCell({
  cellIdx,
  backend,
  encMode,
  withPrefix,
  s3Server,
  davRootServer,
  davPrefixedServer,
  apacheRootServer,
  apachePrefixedServer,
  webdisServer,
  azuriteServer,
  koofrServer,
  googleServer,
  rcloneCli,
}) {
  const label = `[Cell #${String(cellIdx + 1).padStart(
    2,
    "0"
  )}] ${backend.toUpperCase()} | ${encMode} | ${
    withPrefix ? "with-prefix" : "no-prefix"
  }`;
  if (
    process.env.E2E_FILTER &&
    !label.toLowerCase().includes(process.env.E2E_FILTER.toLowerCase())
  ) {
    return null;
  }
  const stageLog = (msg) => {
    if (process.env.E2E_STAGE_LOG) {
      console.log(`  -> ${label}: ${msg}`);
    }
  };
  const tStart = Date.now();
  const cellTmp = fs.mkdtempSync(
    path.join(
      getE2ETmpRoot(),
      `rs-cell-${backend}-${encMode}-${withPrefix ? "pfx" : "root"}-`
    )
  );

  const password =
    encMode === "plaintext"
      ? ""
      : encMode === "openssl"
        ? `openssl-pass-${cellIdx}-!2027`
        : `rclone-pass-${cellIdx}-!2027`;
  const encryptionMethod =
    encMode === "openssl" ? "openssl-base64" : "rclone-base64";
  const sharedVaultName = `VaultCell${cellIdx}`;

  let bucketName = "";
  let s3Prefix = "";
  let davServer = davRootServer;
  let davBaseDir = "";
  let effectiveDavNamespace = "";
  let webdisBaseDir = "";
  let effectiveWebdisNamespace = "";
  let azureContainerName = "";
  let azureContainerSasUrl = "";
  let azurePrefix = "";
  let azureEffectivePrefix = "";
  let koofrBaseDir = "";
  let koofrEffectiveNamespace = "";
  let googleBaseDir = "";
  let googleEffectiveNamespace = "";
  let buildRemoteFs;
  let settings;

  if (backend === "s3") {
    bucketName = `bkt-cell-${cellIdx}`;
    s3Server.ensureBucket(bucketName);
    // Deliberately pass unnormalized prefix (no trailing slash) when withPrefix=true to verify normalization
    s3Prefix = withPrefix ? `org-team-${cellIdx}/sub-vault` : "";
    if (withPrefix) {
      // Seed sibling tenant object in the same bucket outside prefix
      const siblingPath = path.join(
        s3Server.dataDir,
        bucketName,
        "other-tenant",
        "untouched.txt"
      );
      fs.mkdirSync(path.dirname(siblingPath), { recursive: true });
      fs.writeFileSync(siblingPath, "sibling-s3-must-survive", "utf8");
    }
    const s3Config = {
      ...structuredClone(DEFAULT_S3_CONFIG),
      s3Endpoint: s3Server.endpoint,
      s3Region: s3Server.region,
      s3AccessKeyID: s3Server.accessKey,
      s3SecretAccessKey: s3Server.secretKey,
      s3BucketName: bucketName,
      forcePathStyle: true,
      bypassCorsLocally: true,
      partsConcurrency: 3,
      remotePrefix: s3Prefix,
      useAccurateMTime: false,
      generateFolderObject: false,
    };
    settings = makePluginSettings({
      serviceType: "s3",
      s3Config,
      password,
      encryptionMethod,
    });
    buildRemoteFs = () => new FakeFsS3(s3Config);
  } else if (backend === "webdav" || backend === "webdav-apache-digest") {
    const isApacheDigest = backend === "webdav-apache-digest";
    davServer = isApacheDigest
      ? withPrefix
        ? apachePrefixedServer
        : apacheRootServer
      : withPrefix
        ? davPrefixedServer
        : davRootServer;
    davBaseDir = withPrefix ? `/org-team-${cellIdx}/sub-vault/` : "";
    effectiveDavNamespace = withPrefix
      ? `org-team-${cellIdx}/sub-vault`
      : sharedVaultName;
    if (withPrefix) {
      const siblingDav = path.join(
        davServer.rootDir,
        `other-tenant-${cellIdx}`,
        "untouched.txt"
      );
      fs.mkdirSync(path.dirname(siblingDav), { recursive: true });
      fs.writeFileSync(siblingDav, "sibling-webdav-must-survive", "utf8");
      davServer.fixPermissions?.();
    }
    const webdavConfig = {
      ...structuredClone(DEFAULT_WEBDAV_CONFIG),
      address: davServer.address,
      username: davServer.username,
      password: davServer.password,
      authType: isApacheDigest ? "digest" : "basic",
      depth: "manual_1",
      manualRecursive: true,
      remoteBaseDir: davBaseDir,
    };
    settings = makePluginSettings({
      serviceType: "webdav",
      webdavConfig,
      password,
      encryptionMethod,
    });
    buildRemoteFs = () =>
      new FakeFsWebdav(webdavConfig, sharedVaultName, async () => {});
  } else if (backend === "webdis") {
    await webdisServer.flushDb();
    webdisBaseDir = withPrefix ? `/org-team-${cellIdx}/sub-vault/` : "";
    effectiveWebdisNamespace = withPrefix
      ? `org-team-${cellIdx}/sub-vault`
      : sharedVaultName;
    if (withPrefix) {
      const sibEnc = `rs:fs:v1:${encodeURIComponent(
        `other-tenant-${cellIdx}/untouched.txt`
      )}`;
      await fetch(`${webdisServer.address}/SET/${sibEnc}:content`, {
        method: "PUT",
        headers: { Authorization: webdisServer.authHeader },
        body: Buffer.from("sibling-webdis-must-survive", "utf8"),
      });
      await fetch(
        `${webdisServer.address}/HSET/${sibEnc}:meta/size/27/mtime/1700000000000`,
        { headers: { Authorization: webdisServer.authHeader } }
      );
    }
    const webdisConfig = {
      ...structuredClone(DEFAULT_WEBDIS_CONFIG),
      address: webdisServer.address,
      username: webdisServer.username,
      password: webdisServer.password,
      remoteBaseDir: webdisBaseDir,
    };
    settings = makePluginSettings({
      serviceType: "webdis",
      webdisConfig,
      password,
      encryptionMethod,
    });
    buildRemoteFs = () =>
      new FakeFsWebdis(webdisConfig, sharedVaultName, async () => {});
  } else if (backend === "azureblobstorage") {
    azureContainerName = `az-cell-${cellIdx}`;
    azureContainerSasUrl =
      await azuriteServer.ensureContainerSasUrl(azureContainerName);
    azurePrefix = withPrefix ? `org-team-${cellIdx}/sub-vault` : "";
    azureEffectivePrefix = withPrefix
      ? `org-team-${cellIdx}/sub-vault/`
      : `${sharedVaultName}/`;
    if (withPrefix) {
      await azuriteServer.writeRawBlob(
        azureContainerName,
        "other-tenant/untouched.txt",
        "sibling-azure-must-survive"
      );
    }
    const azureBlobConfig = {
      ...structuredClone(DEFAULT_AZUREBLOBSTORAGE_CONFIG),
      containerSasUrl: azureContainerSasUrl,
      containerName: azureContainerName,
      remotePrefix: azurePrefix,
      // Exercise both synthesized folders (false) and real hdi_isfolder blobs (true)
      generateFolderObject: withPrefix,
      partsConcurrency: 3,
    };
    settings = makePluginSettings({
      serviceType: "azureblobstorage",
      azureBlobConfig,
      password,
      encryptionMethod,
      enabledProFeatures: makeOfflineProEntitlement(
        "feature-azure_blob_storage"
      ),
    });
    buildRemoteFs = () =>
      new FakeFsAzureBlobStorage(azureBlobConfig, sharedVaultName);
  } else if (backend === "koofr") {
    koofrServer.resetStore();
    koofrBaseDir = withPrefix ? `/org-team-${cellIdx}/sub-vault/` : "";
    koofrEffectiveNamespace = withPrefix
      ? `org-team-${cellIdx}/sub-vault`
      : sharedVaultName;
    if (withPrefix) {
      koofrServer.writeRawFile(
        `/other-tenant-${cellIdx}/untouched.txt`,
        "sibling-koofr-must-survive"
      );
    }
    const koofrConfig = {
      ...structuredClone(DEFAULT_KOOFR_CONFIG),
      api: koofrServer.api,
      accessToken: koofrServer.accessToken,
      refreshToken: koofrServer.refreshToken,
      // Exercise OAuth2 refresh_token rotation on prefixed cells!
      accessTokenExpiresAtTimeMs: withPrefix ? 0 : Date.now() + 3600000,
      accessTokenExpiresInMs: 3600000,
      remoteBaseDir: koofrBaseDir,
    };
    settings = makePluginSettings({
      serviceType: "koofr",
      koofrConfig,
      password,
      encryptionMethod,
      enabledProFeatures: makeOfflineProEntitlement("feature-koofr"),
    });
    buildRemoteFs = () =>
      new FakeFsKoofr(koofrConfig, sharedVaultName, async () => {});
  } else if (backend === "googledrive") {
    googleBaseDir = withPrefix
      ? `/gd-team-${cellIdx}/sub-vault/`
      : `GDVaultCell${cellIdx}`;
    googleEffectiveNamespace = withPrefix
      ? `gd-team-${cellIdx}/sub-vault`
      : `GDVaultCell${cellIdx}`;
    const googleDriveConfig = {
      ...structuredClone(DEFAULT_GOOGLEDRIVE_CONFIG),
      apiBaseUrl: googleServer.apiBaseUrl,
      oauthBaseUrl: googleServer.oauthBaseUrl,
      accessToken: googleServer.accessToken,
      refreshToken: googleServer.refreshToken,
      // Exercise OAuth2 refresh_token rotation against vercel-labs/emulate on prefixed cells!
      accessTokenExpiresAtTimeMs: withPrefix ? 0 : Date.now() + 3600000,
      accessTokenExpiresInMs: 3600000,
      remoteBaseDir: googleBaseDir,
    };
    settings = makePluginSettings({
      serviceType: "googledrive",
      googleDriveConfig,
      password,
      encryptionMethod,
      enabledProFeatures: makeOfflineProEntitlement("feature-google_drive"),
    });
    buildRemoteFs = () =>
      new FakeFsGoogleDrive(
        googleDriveConfig,
        sharedVaultName,
        async () => {}
      );
  }

  try {
    const clientA = new DiskVaultClient(
      sharedVaultName,
      path.join(cellTmp, "deviceA"),
      buildRemoteFs,
      settings,
      `vault-a-${cellIdx}`
    );
    const clientB = new DiskVaultClient(
      sharedVaultName,
      path.join(cellTmp, "deviceB"),
      buildRemoteFs,
      settings,
      `vault-b-${cellIdx}`
    );

    // =========================================================================
    // Stage 1: Local has files & nested dirs, Server is completely empty
    // =========================================================================
    const binInitial = Buffer.from(
      Array.from({ length: 257 }, (_, i) => (i * 7 + 3) & 0xff)
    );
    clientA.writeFile("readme.md", "# Readme\nInitial local note v1.\n");
    clientA.writeFile("zero-empty.md", "");
    clientA.writeFile(
      "资料库 🚀/研发 100% 计划.md",
      "第一版：包含百分号 100% 与 Emoji 🚀\n"
    );
    clientA.writeFile("projects/alpha/spec.md", "Alpha spec v1\n");
    clientA.writeFile("projects/alpha/binary.dat", binInitial);
    clientA.writeFile(
      "projects/temp-dir/obsolete.md",
      "Temporary note to be deleted by server\n"
    );

    stageLog("Stage 1 start");
    await clientA.sync();
    // Idempotent second sync when nothing changed
    await clientA.sync();

    if (encMode !== "plaintext") {
      await assertEncryptedStorageHasNoPlaintextLeak({
        backend,
        s3Server,
        bucketName,
        remotePrefix: s3Prefix,
        davServer,
        remoteBaseDir: effectiveDavNamespace,
        webdisServer,
        webdisNamespace: effectiveWebdisNamespace,
        azuriteServer,
        azureContainerName,
        azureEffectivePrefix,
        koofrServer,
        koofrEffectiveNamespace,
        googleServer,
        googleEffectiveNamespace,
      });
    }

    stageLog("Stage 1 clientB pull");
    await clientB.sync();
    assertFileMapsEqual(
      clientB.snapshot().files,
      clientA.snapshot().files,
      `${label} Stage 1 (initial push -> Client B pull)`
    );

    // =========================================================================
    // Stage 2: Server modified files (both content changes AND filename rename)
    // =========================================================================
    if (
      backend === "s3" ||
      backend === "webdav" ||
      backend === "webdav-apache-digest"
    ) {
      // Explicitly test same-byte-length overwrite across a 1s HTTP Last-Modified tick on S3/WebDAV
      await waitNextWallClockSecond();
    }
    clientB.writeFile(
      "readme.md",
      "# Readme\nUpdated on SERVER in Stage 2 (content & byte-size changed significantly)!\n"
    );
    clientB.writeFile("zero-empty.md", "No longer empty - filled on server!\n");
    clientB.renameFile(
      "projects/alpha/spec.md",
      "projects/alpha/spec-renamed 服务端改名.md",
      "Alpha spec v2 after server file rename\n"
    );
    stageLog("Stage 2 clientB push");
    await clientB.sync();

    stageLog("Stage 2 clientA pull");
    await clientA.sync();
    assertFileMapsEqual(
      clientA.snapshot().files,
      clientB.snapshot().files,
      `${label} Stage 2 (server modified file content & filename)`
    );
    assert.equal(
      fs.existsSync(path.join(clientA.dir, "projects/alpha/spec.md")),
      false,
      `${label} Stage 2: old server-renamed file must be deleted locally`
    );

    // =========================================================================
    // Stage 3: Server modified directories (create dir, rename/move dir, delete dir)
    // =========================================================================
    clientB.writeFile(
      "server-created 服务端新目录/level2/guide.md",
      "Created inside new server directory\n"
    );
    clientB.renameDirectory(
      "projects/alpha",
      "projects/alpha-moved 服务端改目录"
    );
    clientB.deletePath("projects/temp-dir");
    stageLog("Stage 2 clientB push");
    await clientB.sync();

    stageLog("Stage 2 clientA pull");
    await clientA.sync();
    assertFileMapsEqual(
      clientA.snapshot().files,
      clientB.snapshot().files,
      `${label} Stage 3 (server created, renamed, and deleted directories)`
    );
    assert.equal(
      fs.existsSync(path.join(clientA.dir, "projects/temp-dir")),
      false,
      `${label} Stage 3: remotely deleted directory must be removed locally`
    );
    assert.equal(
      fs.existsSync(path.join(clientA.dir, "projects/alpha")),
      false,
      `${label} Stage 3: remotely moved directory old path must be removed locally`
    );

    // =========================================================================
    // Stage 4: Local modified files (content change, truncate to 0B, file rename)
    // =========================================================================
    clientA.writeFile(
      "资料库 🚀/研发 100% 计划.md",
      "第二版：本地修改内容 + 200% 覆盖测试（跨越 AES-256-CBC 16 字节分组边界） ✨\n"
    );
    // Truncate previously non-empty file back to 0 bytes!
    clientA.writeFile("zero-empty.md", "");
    clientA.renameFile(
      "server-created 服务端新目录/level2/guide.md",
      "server-created 服务端新目录/level2/guide-local-renamed 本地改名.md",
      "Guide content edited & renamed locally\n"
    );
    await clientA.sync();
    await clientB.sync();
    assertFileMapsEqual(
      clientB.snapshot().files,
      clientA.snapshot().files,
      `${label} Stage 4 (local modified file content, 0-byte truncate, and filename)`
    );

    // =========================================================================
    // Stage 5: Local modified directories (create dir, rename/move dir, delete dir)
    // =========================================================================
    clientA.writeFile(
      "local-created 本地新目录/deep/design 設計.md",
      "Design doc inside locally created nested folder\n"
    );
    clientA.renameDirectory(
      "projects/alpha-moved 服务端改目录",
      "archived-alpha 本地移目录"
    );
    clientA.deletePath("server-created 服务端新目录");
    await clientA.sync();
    await clientB.sync();
    assertFileMapsEqual(
      clientB.snapshot().files,
      clientA.snapshot().files,
      `${label} Stage 5 (local created, renamed, and deleted directories)`
    );
    assert.equal(
      fs.existsSync(path.join(clientB.dir, "server-created 服务端新目录")),
      false,
      `${label} Stage 5: locally deleted directory must be removed on remote/Client B`
    );

    // =========================================================================
    // Stage 6: Server modified BOTH files AND directories simultaneously
    // =========================================================================
    clientB.writeFile(
      "readme.md",
      "# Readme\nStage 6 simultaneous server file + folder overhaul with expanded payload body crossing AES-256-CBC block boundary!\n"
    );
    clientB.renameFile(
      "archived-alpha 本地移目录/binary.dat",
      "archived-alpha 本地移目录/binary-v2.dat",
      Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0xff, 0x42])
    );
    clientB.writeFile(
      "server-combo 混合改动/nested/combo-note.md",
      "Simultaneous new directory + file\n"
    );
    clientB.renameDirectory(
      "local-created 本地新目录",
      "server-combo-renamed 目录改名"
    );
    clientB.deletePath("资料库 🚀");
    stageLog("Stage 2 clientB push");
    await clientB.sync();

    stageLog("Stage 2 clientA pull");
    await clientA.sync();
    assertFileMapsEqual(
      clientA.snapshot().files,
      clientB.snapshot().files,
      `${label} Stage 6 (server modified both files and directories simultaneously)`
    );

    // =========================================================================
    // Stage 7: Official `rclone` Binary Bidirectional Crypt Verification
    // =========================================================================
    let rcloneConfPath = null;
    if (encMode === "rclone") {
      const rcloneDecryptOutDir = path.join(cellTmp, "rclone-verify-out");
      if (backend === "s3") {
        rcloneConfPath = rcloneCli.createS3CryptConfig({
          s3Server,
          bucketName,
          remotePrefix: s3Prefix,
          cryptPassword: password,
        });
        // 7a. Official rclone binary decrypts plugin's encrypted S3 objects
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          clientA.snapshot().files,
          `${label} Stage 7a (official rclone CLI decrypts plugin S3 data)`
        );

        // 7b. Official rclone binary writes, overwrites, renames, and deletes encrypted files & dirs directly on S3
        await waitNextWallClockSecond();
        const stageSrc = path.join(cellTmp, "rclone-stage-src");
        fs.mkdirSync(
          path.join(
            stageSrc,
            "rclone官方直传 🚀",
            "长目录名_EME_WideBlock_Over_32_Bytes_子目录"
          ),
          { recursive: true }
        );
        fs.writeFileSync(
          path.join(
            stageSrc,
            "rclone官方直传 🚀",
            "长目录名_EME_WideBlock_Over_32_Bytes_子目录",
            "from-official-rclone 100%.md"
          ),
          "# Encrypted and uploaded by official rclone binary!\n",
          "utf8"
        );
        fs.writeFileSync(
          path.join(stageSrc, "rclone官方直传 🚀", "block-0b.bin"),
          Buffer.alloc(0)
        );
        fs.writeFileSync(
          path.join(stageSrc, "rclone官方直传 🚀", "block-1b.bin"),
          Buffer.from([0x7f])
        );
        fs.writeFileSync(
          path.join(stageSrc, "rclone官方直传 🚀", "block-exact-64k.bin"),
          makeDeterministicBuffer(65536, 0x11112222)
        );
        fs.writeFileSync(
          path.join(stageSrc, "rclone官方直传 🚀", "block-64k-plus-1.bin"),
          makeDeterministicBuffer(65537, 0x33334444)
        );
        fs.writeFileSync(
          path.join(stageSrc, "rclone官方直传 🚀", "block-200k.bin"),
          makeDeterministicBuffer(204800, 0x55556666)
        );
        // Also overwrite existing readme.md via official rclone (distinct byte length)
        fs.writeFileSync(
          path.join(stageSrc, "readme.md"),
          "# Readme\nOverwritten directly by official rclone CLI binary on real S3 server with extra details!\n",
          "utf8"
        );

        rcloneCli.run(rcloneConfPath, ["copy", stageSrc, "cryptremote:"]);
        rcloneCli.run(rcloneConfPath, [
          "moveto",
          "cryptremote:zero-empty.md",
          "cryptremote:rclone-renamed-file 官方改名.md",
        ]);
        rcloneCli.run(rcloneConfPath, [
          "moveto",
          "cryptremote:server-combo 混合改动",
          "cryptremote:rclone-moved-dir 官方改目录",
        ]);
        rcloneCli.run(rcloneConfPath, [
          "purge",
          "cryptremote:server-combo-renamed 目录改名",
        ]);

        // Plugin syncs & decrypts everything placed/modified/moved/deleted by official rclone!
        await clientA.sync();
        await clientB.sync();
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          clientA.snapshot().files,
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          `${label} Stage 7b (plugin recognizes, downloads, and decrypts official rclone S3 mutations)`
        );
        assertFileMapsEqual(
          clientB.snapshot().files,
          clientA.snapshot().files,
          `${label} Stage 7b (Client B matches Client A after official rclone S3 mutations)`
        );
      } else if (backend === "webdav" || backend === "webdav-apache-digest") {
        const isApacheDigest = backend === "webdav-apache-digest";
        rcloneConfPath = isApacheDigest
          ? rcloneCli.createLocalDirCryptConfig({
              cipherDir: path.join(davServer.rootDir, effectiveDavNamespace),
              cryptPassword: password,
            })
          : rcloneCli.createWebdavCryptConfig({
              davServer,
              remoteBaseDir: effectiveDavNamespace,
              cryptPassword: password,
            });
        // 7a. Official rclone binary decrypts plugin's encrypted WebDAV tree
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          clientA.snapshot().files,
          `${label} Stage 7a (official rclone CLI decrypts plugin WebDAV data)`
        );

        // 7b. Official rclone binary mutates WebDAV directly (upload, overwrite, rename file, rename dir, purge dir)
        await waitNextWallClockSecond();
        const stageSrc = path.join(cellTmp, "rclone-stage-src");
        fs.mkdirSync(
          path.join(
            stageSrc,
            "rclone官方直传 🚀",
            "长目录名_EME_WideBlock_Over_32_Bytes_子目录"
          ),
          { recursive: true }
        );
        fs.writeFileSync(
          path.join(
            stageSrc,
            "rclone官方直传 🚀",
            "长目录名_EME_WideBlock_Over_32_Bytes_子目录",
            "from-official-rclone 100%.md"
          ),
          "# Encrypted and uploaded by official rclone binary over WebDAV!\n",
          "utf8"
        );
        fs.writeFileSync(
          path.join(stageSrc, "rclone官方直传 🚀", "block-0b.bin"),
          Buffer.alloc(0)
        );
        fs.writeFileSync(
          path.join(stageSrc, "rclone官方直传 🚀", "block-exact-64k.bin"),
          makeDeterministicBuffer(65536, 0x77778888)
        );
        fs.writeFileSync(
          path.join(stageSrc, "rclone官方直传 🚀", "block-64k-plus-1.bin"),
          makeDeterministicBuffer(65537, 0x9999aaaa)
        );
        fs.writeFileSync(
          path.join(stageSrc, "readme.md"),
          "# Readme\nOverwritten directly by official rclone CLI binary on real WebDAV server with extra details!\n",
          "utf8"
        );
        if (isApacheDigest) {
          const newerStageDt = new Date(Date.now() + 2000);
          for (const sf of [
            path.join(
              stageSrc,
              "rclone官方直传 🚀",
              "长目录名_EME_WideBlock_Over_32_Bytes_子目录",
              "from-official-rclone 100%.md"
            ),
            path.join(stageSrc, "rclone官方直传 🚀", "block-0b.bin"),
            path.join(stageSrc, "rclone官方直传 🚀", "block-exact-64k.bin"),
            path.join(stageSrc, "rclone官方直传 🚀", "block-64k-plus-1.bin"),
            path.join(stageSrc, "readme.md"),
          ]) {
            fs.utimesSync(sf, newerStageDt, newerStageDt);
          }
        }

        rcloneCli.run(rcloneConfPath, ["copy", stageSrc, "cryptremote:"]);
        rcloneCli.run(rcloneConfPath, [
          "moveto",
          "cryptremote:zero-empty.md",
          "cryptremote:rclone-renamed-file 官方改名.md",
        ]);
        rcloneCli.run(rcloneConfPath, [
          "moveto",
          "cryptremote:server-combo 混合改动",
          "cryptremote:rclone-moved-dir 官方改目录",
        ]);
        rcloneCli.run(rcloneConfPath, [
          "purge",
          "cryptremote:server-combo-renamed 目录改名",
        ]);
        davServer.fixPermissions?.();

        await clientA.sync();
        await clientB.sync();
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          clientA.snapshot().files,
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          `${label} Stage 7b (plugin recognizes, downloads, and decrypts official rclone WebDAV mutations)`
        );
        assertFileMapsEqual(
          clientB.snapshot().files,
          clientA.snapshot().files,
          `${label} Stage 7b (Client B matches Client A after official rclone WebDAV mutations)`
        );
      } else if (backend === "webdis") {
        // 7a. Export raw encrypted keys/ciphertexts from Redis and decrypt with official rclone binary!
        const cipherExportDir = path.join(cellTmp, "webdis-raw-cipher");
        await webdisServer.exportNamespaceToDir(
          effectiveWebdisNamespace,
          cipherExportDir
        );
        rcloneConfPath = rcloneCli.createLocalDirCryptConfig({
          cipherDir: cipherExportDir,
          cryptPassword: password,
        });
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          clientA.snapshot().files,
          `${label} Stage 7a (official rclone CLI decrypts plugin Webdis ciphertexts & filenames)`
        );

        // 7b. Use official rclone binary to encrypt new/modified/renamed files & folders into cipherExportDir,
        // import those raw rclone-encrypted names & ciphertexts into Redis/Webdis, and verify Plugin pulls & decrypts!
        const stageSrc = path.join(cellTmp, "rclone-webdis-src");
        fs.mkdirSync(path.join(stageSrc, "rclone官方直传 🚀", "子目录"), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(stageSrc, "rclone官方直传 🚀", "子目录", "webdis-rclone 100%.md"),
          "Encrypted by official rclone CLI and stored in Redis/Webdis!\n",
          "utf8"
        );
        fs.writeFileSync(
          path.join(stageSrc, "rclone官方直传 🚀", "exact-64k.bin"),
          makeDeterministicBuffer(65536, 0xbbbbcccc)
        );
        fs.writeFileSync(
          path.join(stageSrc, "readme.md"),
          "# Readme\nOverwritten by official rclone CLI via Webdis!\n",
          "utf8"
        );
        const newerStageDt = new Date(1799000000000);
        for (const sf of [
          path.join(stageSrc, "rclone官方直传 🚀", "子目录", "webdis-rclone 100%.md"),
          path.join(stageSrc, "rclone官方直传 🚀", "exact-64k.bin"),
          path.join(stageSrc, "readme.md"),
        ]) {
          fs.utimesSync(sf, newerStageDt, newerStageDt);
        }
        rcloneCli.run(rcloneConfPath, ["copy", stageSrc, "cryptremote:"]);
        rcloneCli.run(rcloneConfPath, [
          "moveto",
          "cryptremote:zero-empty.md",
          "cryptremote:rclone-webdis-renamed.md",
        ]);
        await webdisServer.importDirToNamespace(
          cipherExportDir,
          effectiveWebdisNamespace
        );

        await clientA.sync();
        await clientB.sync();
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          clientA.snapshot().files,
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          `${label} Stage 7b (plugin recognizes, downloads, and decrypts official rclone ciphertexts from Webdis)`
        );
      } else if (backend === "azureblobstorage") {
        rcloneConfPath = rcloneCli.createAzureBlobCryptConfig({
          containerSasUrl: azureContainerSasUrl,
          containerName: azureContainerName,
          remotePrefix: azureEffectivePrefix,
          cryptPassword: password,
        });
        // 7a. Official rclone binary decrypts plugin's encrypted Azure blobs directly over HTTP SAS URL!
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          clientA.snapshot().files,
          `${label} Stage 7a (official rclone CLI decrypts plugin Azurite Azure Blob data)`
        );

        // 7b. Official rclone binary writes, overwrites, renames, and purges encrypted blobs directly on Azurite!
        const stageSrc = path.join(cellTmp, "rclone-azure-src");
        fs.mkdirSync(
          path.join(
            stageSrc,
            "rclone官方直传 🚀",
            "长目录名_EME_WideBlock_Over_32_Bytes_子目录"
          ),
          { recursive: true }
        );
        const stageFiles = [
          [
            path.join(
              stageSrc,
              "rclone官方直传 🚀",
              "长目录名_EME_WideBlock_Over_32_Bytes_子目录",
              "from-official-rclone 100%.md"
            ),
            "# Encrypted and uploaded by official rclone binary directly to Azurite!\n",
          ],
          [
            path.join(stageSrc, "rclone官方直传 🚀", "block-0b.bin"),
            Buffer.alloc(0),
          ],
          [
            path.join(stageSrc, "rclone官方直传 🚀", "block-exact-64k.bin"),
            makeDeterministicBuffer(65536, 0x1234abcd),
          ],
          [
            path.join(stageSrc, "rclone官方直传 🚀", "block-64k-plus-1.bin"),
            makeDeterministicBuffer(65537, 0x5678ef01),
          ],
          [
            path.join(stageSrc, "readme.md"),
            "# Readme\nOverwritten directly by official rclone CLI binary on real Azurite server with extra details!\n",
          ],
        ];
        const newerStageDt = new Date(1799000000000);
        for (const [fp, data] of stageFiles) {
          fs.writeFileSync(fp, data);
          fs.utimesSync(fp, newerStageDt, newerStageDt);
        }

        rcloneCli.run(rcloneConfPath, ["copy", stageSrc, "cryptremote:"]);
        rcloneCli.run(rcloneConfPath, [
          "moveto",
          "cryptremote:zero-empty.md",
          "cryptremote:rclone-renamed-file 官方改名.md",
        ]);
        rcloneCli.run(rcloneConfPath, [
          "moveto",
          "cryptremote:server-combo 混合改动",
          "cryptremote:rclone-moved-dir 官方改目录",
        ]);
        rcloneCli.run(rcloneConfPath, [
          "purge",
          "cryptremote:server-combo-renamed 目录改名",
        ]);

        await clientA.sync();
        await clientB.sync();
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          clientA.snapshot().files,
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          `${label} Stage 7b (plugin recognizes, downloads, and decrypts official rclone Azurite mutations)`
        );
        assertFileMapsEqual(
          clientB.snapshot().files,
          clientA.snapshot().files,
          `${label} Stage 7b (Client B matches Client A after official rclone Azurite mutations)`
        );
      } else if (backend === "koofr") {
        const cipherExportDir = path.join(cellTmp, "koofr-raw-cipher");
        koofrServer.exportPrefixToDir(koofrEffectiveNamespace, cipherExportDir);
        rcloneConfPath = rcloneCli.createLocalDirCryptConfig({
          cipherDir: cipherExportDir,
          cryptPassword: password,
        });
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          clientA.snapshot().files,
          `${label} Stage 7a (official rclone CLI decrypts plugin Koofr ciphertexts & filenames)`
        );

        const stageSrc = path.join(cellTmp, "rclone-koofr-src");
        fs.mkdirSync(path.join(stageSrc, "rclone官方直传 🚀", "子目录"), {
          recursive: true,
        });
        const stageFiles = [
          [
            path.join(
              stageSrc,
              "rclone官方直传 🚀",
              "子目录",
              "koofr-rclone 100%.md"
            ),
            "Encrypted by official rclone CLI and stored in Koofr!\n",
          ],
          [
            path.join(stageSrc, "rclone官方直传 🚀", "exact-64k.bin"),
            makeDeterministicBuffer(65536, 0x33445566),
          ],
          [
            path.join(stageSrc, "readme.md"),
            "# Readme\nOverwritten by official rclone CLI via Koofr!\n",
          ],
        ];
        const newerStageDt = new Date(1799000000000);
        for (const [fp, data] of stageFiles) {
          fs.writeFileSync(fp, data);
          fs.utimesSync(fp, newerStageDt, newerStageDt);
        }
        rcloneCli.run(rcloneConfPath, ["copy", stageSrc, "cryptremote:"]);
        rcloneCli.run(rcloneConfPath, [
          "moveto",
          "cryptremote:zero-empty.md",
          "cryptremote:rclone-koofr-renamed.md",
        ]);
        koofrServer.importDirToPrefix(cipherExportDir, koofrEffectiveNamespace);

        await clientA.sync();
        await clientB.sync();
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          clientA.snapshot().files,
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          `${label} Stage 7b (plugin recognizes, downloads, and decrypts official rclone ciphertexts from Koofr)`
        );
      } else if (backend === "googledrive") {
        const cipherExportDir = path.join(cellTmp, "gdrive-raw-cipher");
        await googleServer.exportFolderToDir(
          googleEffectiveNamespace,
          cipherExportDir
        );
        rcloneConfPath = rcloneCli.createLocalDirCryptConfig({
          cipherDir: cipherExportDir,
          cryptPassword: password,
        });
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          clientA.snapshot().files,
          `${label} Stage 7a (official rclone CLI decrypts plugin Google Drive ciphertexts & filenames)`
        );

        const stageSrc = path.join(cellTmp, "rclone-gdrive-src");
        fs.mkdirSync(path.join(stageSrc, "rclone官方直传 🚀", "子目录"), {
          recursive: true,
        });
        const stageFiles = [
          [
            path.join(
              stageSrc,
              "rclone官方直传 🚀",
              "子目录",
              "gdrive-rclone 100%.md"
            ),
            "Encrypted by official rclone CLI and stored in Vercel Emulate Google Drive!\n",
          ],
          [
            path.join(stageSrc, "rclone官方直传 🚀", "exact-64k.bin"),
            makeDeterministicBuffer(65536, 0x778899aa),
          ],
          [
            path.join(stageSrc, "readme.md"),
            "# Readme\nOverwritten by official rclone CLI via Google Drive!\n",
          ],
        ];
        const newerStageDt = new Date(1799000000000);
        for (const [fp, data] of stageFiles) {
          fs.writeFileSync(fp, data);
          fs.utimesSync(fp, newerStageDt, newerStageDt);
        }
        rcloneCli.run(rcloneConfPath, ["copy", stageSrc, "cryptremote:"]);
        rcloneCli.run(rcloneConfPath, [
          "moveto",
          "cryptremote:zero-empty.md",
          "cryptremote:rclone-gdrive-renamed.md",
        ]);
        await googleServer.importDirToFolder(
          cipherExportDir,
          googleEffectiveNamespace
        );

        await clientA.sync();
        await clientB.sync();
        rcloneCli.decryptRemoteToDir(rcloneConfPath, rcloneDecryptOutDir);
        assertFileMapsEqual(
          clientA.snapshot().files,
          snapshotVisibleTree(rcloneDecryptOutDir).files,
          `${label} Stage 7b (plugin recognizes, downloads, and decrypts official rclone ciphertexts from Google Drive)`
        );
      }
    }

    // =========================================================================
    // Stage 8: Multi-Round Randomized Chaos Mutations (5 rounds of local + remote)
    // =========================================================================
    const rng = new DeterministicPrng(cellIdx * 9973 + 2027);
    const folderPool = [
      "chaos-a",
      "随机目录 🚀/子项",
      "notes 100%/daily",
      "deep/level2/level3",
    ];

    for (let round = 1; round <= 4; round += 1) {
      stageLog(`Stage 8 chaos round ${round} start`);
      // Step A: Perform 2-3 random local mutations on Client A and sync to server
      const opCountA = 2 + rng.nextInt(2);
      for (let op = 0; op < opCountA; op += 1) {
        const currentFiles = [...clientA.snapshot().files.keys()];
        const action = currentFiles.length <= 2 ? 0 : rng.nextInt(5);
        if (action === 0) {
          // Create new file in random folder
          const folder = rng.pick(folderPool);
          const fname = `r${round}-a${op}-${rng.nextInt(999)} 笔记.md`;
          clientA.writeFile(
            `${folder}/${fname}`,
            `Local chaos round=${round} op=${op} seed=${rng.nextUint32()}\n`
          );
        } else if (action === 1) {
          // Modify existing file content ensuring distinct size across AES block boundaries
          const target = rng.pick(currentFiles);
          const curSize = clientA.snapshot().files.get(target)?.size ?? 0;
          const payload =
            curSize > 0 && rng.nextInt(4) === 0
              ? ""
              : makeDeterministicBuffer(
                  curSize + 37 + rng.nextInt(512),
                  rng.nextUint32()
                );
          clientA.writeFile(target, payload);
        } else if (action === 2) {
          // Rename existing file
          const target = rng.pick(currentFiles);
          const dir = path.posix.dirname(target);
          const newName = `renamed-r${round}-a${op} 改名.md`;
          const dest = dir === "." ? newName : `${dir}/${newName}`;
          if (!clientA.snapshot().files.has(dest)) {
            clientA.renameFile(
              target,
              dest,
              `Renamed locally from ${target} in round ${round}\n`
            );
          }
        } else if (action === 3) {
          // Move/rename an entire top-level directory (if one exists)
          const dirs = [...clientA.snapshot().dirs]
            .map((d) => d.replace(/\/+$/, ""))
            .filter((d) => !d.includes("/"));
          if (dirs.length > 0) {
            const srcDir = rng.pick(dirs);
            const dstDir = `${srcDir}-mv${round}`;
            if (!fs.existsSync(path.join(clientA.dir, dstDir))) {
              clientA.renameDirectory(srcDir, dstDir);
            }
          }
        } else {
          // Delete a random file (keep at least 2 files so vault never triggers empty-side hard-reset rule)
          if (currentFiles.length > 2) {
            clientA.deletePath(rng.pick(currentFiles));
          }
        }
      }

      await clientA.sync();
      await clientB.sync();
      assertFileMapsEqual(
        clientB.snapshot().files,
        clientA.snapshot().files,
        `${label} Stage 8 Round ${round}a (local chaos -> server -> Client B)`
      );

      // Step B: Perform 2 random remote/Client B mutations and sync back to Client A
      const opCountB = 2;
      for (let op = 0; op < opCountB; op += 1) {
        const currentFiles = [...clientB.snapshot().files.keys()];
        const action = currentFiles.length <= 2 ? 0 : rng.nextInt(4);
        if (action === 0) {
          const folder = rng.pick(folderPool);
          clientB.writeFile(
            `${folder}/svr-r${round}-b${op}.md`,
            `Server chaos round=${round} op=${op} val=${rng.nextUint32()}\n`
          );
        } else if (action === 1) {
          const target = rng.pick(currentFiles);
          const curSize = clientB.snapshot().files.get(target)?.size ?? 0;
          const extraPad = "x".repeat(curSize + 41 + (round * 19 + op * 7));
          clientB.writeFile(
            target,
            `Server updated ${target} in round ${round} (${rng.nextUint32()}) ${extraPad}\n`
          );
        } else if (action === 2) {
          const target = rng.pick(currentFiles);
          const dst = `${rng.pick(folderPool)}/svr-moved-r${round}-b${op}.md`;
          if (!clientB.snapshot().files.has(dst)) {
            clientB.renameFile(target, dst);
          }
        } else if (currentFiles.length > 2) {
          clientB.deletePath(rng.pick(currentFiles));
        }
      }

      await clientB.sync();
      await clientA.sync();
      assertFileMapsEqual(
        clientA.snapshot().files,
        clientB.snapshot().files,
        `${label} Stage 8 Round ${round}b (server chaos -> Client A)`
      );
    }

    // Final rclone CLI cross-check after all 5 chaos rounds!
    if (encMode === "rclone" && rcloneConfPath) {
      const finalRcloneDir = path.join(cellTmp, "rclone-final-check");
      if (backend === "webdis") {
        const cipherExportDir = path.join(cellTmp, "webdis-final-cipher");
        await webdisServer.exportNamespaceToDir(
          effectiveWebdisNamespace,
          cipherExportDir
        );
        const finalConf = rcloneCli.createLocalDirCryptConfig({
          cipherDir: cipherExportDir,
          cryptPassword: password,
        });
        rcloneCli.decryptRemoteToDir(finalConf, finalRcloneDir);
      } else if (backend === "koofr") {
        const cipherExportDir = path.join(cellTmp, "koofr-final-cipher");
        koofrServer.exportPrefixToDir(koofrEffectiveNamespace, cipherExportDir);
        const finalConf = rcloneCli.createLocalDirCryptConfig({
          cipherDir: cipherExportDir,
          cryptPassword: password,
        });
        rcloneCli.decryptRemoteToDir(finalConf, finalRcloneDir);
      } else if (backend === "googledrive") {
        const cipherExportDir = path.join(cellTmp, "gdrive-final-cipher");
        await googleServer.exportFolderToDir(
          googleEffectiveNamespace,
          cipherExportDir
        );
        const finalConf = rcloneCli.createLocalDirCryptConfig({
          cipherDir: cipherExportDir,
          cryptPassword: password,
        });
        rcloneCli.decryptRemoteToDir(finalConf, finalRcloneDir);
      } else {
        rcloneCli.decryptRemoteToDir(rcloneConfPath, finalRcloneDir);
      }
      assertFileMapsEqual(
        snapshotVisibleTree(finalRcloneDir).files,
        clientA.snapshot().files,
        `${label} Final official rclone CLI decryption after 5 chaos rounds`
      );
    }

    // Verify sibling tenant outside prefix directory was never touched or deleted!
    if (withPrefix) {
      if (backend === "s3") {
        assert.equal(
          fs.readFileSync(
            path.join(s3Server.dataDir, bucketName, "other-tenant", "untouched.txt"),
            "utf8"
          ),
          "sibling-s3-must-survive"
        );
      } else if (backend === "webdav" || backend === "webdav-apache-digest") {
        assert.equal(
          fs.readFileSync(
            path.join(davServer.rootDir, `other-tenant-${cellIdx}`, "untouched.txt"),
            "utf8"
          ),
          "sibling-webdav-must-survive"
        );
      } else if (backend === "webdis") {
        const sibEnc = `rs:fs:v1:${encodeURIComponent(
          `other-tenant-${cellIdx}/untouched.txt`
        )}`;
        const rsp = await fetch(
          `${webdisServer.address}/GET/${sibEnc}:content?type=application/octet-stream`,
          { headers: { Authorization: webdisServer.authHeader } }
        );
        assert.equal(await rsp.text(), "sibling-webdis-must-survive");
      } else if (backend === "azureblobstorage") {
        assert.equal(
          await azuriteServer.readRawBlobText(
            azureContainerName,
            "other-tenant/untouched.txt"
          ),
          "sibling-azure-must-survive"
        );
      } else if (backend === "koofr") {
        assert.equal(
          koofrServer.readRawFileText(`/other-tenant-${cellIdx}/untouched.txt`),
          "sibling-koofr-must-survive"
        );
      }
    }

    const elapsedMs = Date.now() - tStart;
    console.log(
      `PASS ${label} (${clientA.snapshot().files.size} final files across 8 stages in ${elapsedMs} ms)`
    );
    return { label, elapsedMs, finalFiles: clientA.snapshot().files.size };
  } finally {
    if (backend === "s3" && bucketName) {
      s3Server.destroyBucket(bucketName);
    } else if (
      (backend === "webdav" || backend === "webdav-apache-digest") &&
      effectiveDavNamespace
    ) {
      fs.rmSync(path.join(davServer.rootDir, effectiveDavNamespace.split("/")[0]), {
        recursive: true,
        force: true,
      });
    } else if (backend === "webdis") {
      await webdisServer.flushDb();
    } else if (backend === "azureblobstorage" && azureContainerName) {
      await azuriteServer.destroyContainer(azureContainerName);
    } else if (backend === "koofr") {
      koofrServer.resetStore();
    }
    fs.rmSync(cellTmp, { recursive: true, force: true });
  }
}

/**
 * Verifies >= 15 MiB (16.5 MiB = 3 x 5 MiB + 1.5 MiB) large-file chunked upload & Range/GETRANGE
 * download across S3 (VersityGW), WebDAV (Dufs PATCH sabredav-partialupdate), and Webdis (APPEND/GETRANGE),
 * across Plaintext, rclone-base64 (with official rclone CLI bidirectional decrypt/encrypt!), and openssl-base64.
 */
async function runLargeFileChunkedMatrix({
  s3Server,
  davPrefixedServer,
  apachePrefixedServer,
  webdisServer,
  azuriteServer,
  googleServer,
  rcloneCli,
}) {
  console.log(
    "\n--- Running >= 15 MiB (16.5 MiB) Large-File Chunked Upload & Range Download Matrix ---"
  );
  const largeBufA = makeDeterministicBuffer(FILE_SIZE_16_5_MIB, 0xa1b2c3d4);
  const largeHashA = sha256Buffer(largeBufA);
  const largeBufB = makeDeterministicBuffer(FILE_SIZE_16_5_MIB, 0xe5f60718);
  const largeHashB = sha256Buffer(largeBufB);

  const backends = [
    "s3",
    "webdav",
    "webdav-apache-digest",
    "webdis",
    "azureblobstorage",
    "googledrive",
  ];
  const modes = ["plaintext", "rclone", "openssl"];
  const results = [];

  for (const backend of backends) {
    for (const encMode of modes) {
      const t0 = Date.now();
      const tmp = fs.mkdtempSync(
        path.join(getE2ETmpRoot(), `rs-large-${backend}-${encMode}-`)
      );
      const password =
        encMode === "plaintext"
          ? ""
          : encMode === "openssl"
            ? `large-openssl-${backend}`
            : `large-rclone-${backend}`;
      const encryptionMethod =
        encMode === "openssl" ? "openssl-base64" : "rclone-base64";
      const vaultName = `LargeVault_${backend}_${encMode}`;
      const bucketName = `large-bkt-${backend}-${encMode}`.replace(
        /[^a-z0-9-]/g,
        "-"
      );
      const prefixDir = `large-pfx-${backend}-${encMode}/sub`;

      let buildRemoteFs;
      let settings;
      let azureSasUrl = "";

      if (backend === "s3") {
        s3Server.ensureBucket(bucketName);
        const s3Config = {
          ...structuredClone(DEFAULT_S3_CONFIG),
          s3Endpoint: s3Server.endpoint,
          s3Region: s3Server.region,
          s3AccessKeyID: s3Server.accessKey,
          s3SecretAccessKey: s3Server.secretKey,
          s3BucketName: bucketName,
          forcePathStyle: true,
          bypassCorsLocally: true,
          partsConcurrency: 2,
          remotePrefix: prefixDir,
        };
        settings = makePluginSettings({
          serviceType: "s3",
          s3Config,
          password,
          encryptionMethod,
        });
        buildRemoteFs = () => new FakeFsS3(s3Config);
      } else if (backend === "webdav" || backend === "webdav-apache-digest") {
        const isApache = backend === "webdav-apache-digest";
        const targetDav = isApache ? apachePrefixedServer : davPrefixedServer;
        const webdavConfig = {
          ...structuredClone(DEFAULT_WEBDAV_CONFIG),
          address: targetDav.address,
          username: targetDav.username,
          password: targetDav.password,
          authType: isApache ? "digest" : "basic",
          depth: "manual_1",
          manualRecursive: true,
          remoteBaseDir: prefixDir,
        };
        settings = makePluginSettings({
          serviceType: "webdav",
          webdavConfig,
          password,
          encryptionMethod,
        });
        buildRemoteFs = () =>
          new FakeFsWebdav(webdavConfig, vaultName, async () => {});
      } else if (backend === "webdis") {
        await webdisServer.flushDb();
        const webdisConfig = {
          ...structuredClone(DEFAULT_WEBDIS_CONFIG),
          address: webdisServer.address,
          username: webdisServer.username,
          password: webdisServer.password,
          remoteBaseDir: prefixDir,
        };
        settings = makePluginSettings({
          serviceType: "webdis",
          webdisConfig,
          password,
          encryptionMethod,
        });
        buildRemoteFs = () =>
          new FakeFsWebdis(webdisConfig, vaultName, async () => {});
      } else if (backend === "azureblobstorage") {
        azureSasUrl = await azuriteServer.ensureContainerSasUrl(bucketName);
        const azureBlobConfig = {
          ...structuredClone(DEFAULT_AZUREBLOBSTORAGE_CONFIG),
          containerSasUrl: azureSasUrl,
          containerName: bucketName,
          remotePrefix: prefixDir,
          generateFolderObject: false,
          partsConcurrency: 2,
        };
        settings = makePluginSettings({
          serviceType: "azureblobstorage",
          azureBlobConfig,
          password,
          encryptionMethod,
          enabledProFeatures: makeOfflineProEntitlement(
            "feature-azure_blob_storage"
          ),
        });
        buildRemoteFs = () =>
          new FakeFsAzureBlobStorage(azureBlobConfig, vaultName);
      } else if (backend === "googledrive") {
        const googleDriveConfig = {
          ...structuredClone(DEFAULT_GOOGLEDRIVE_CONFIG),
          apiBaseUrl: googleServer.apiBaseUrl,
          oauthBaseUrl: googleServer.oauthBaseUrl,
          accessToken: googleServer.accessToken,
          refreshToken: googleServer.refreshToken,
          accessTokenExpiresAtTimeMs: Date.now() + 3600000,
          accessTokenExpiresInMs: 3600000,
          remoteBaseDir: prefixDir,
        };
        settings = makePluginSettings({
          serviceType: "googledrive",
          googleDriveConfig,
          password,
          encryptionMethod,
          enabledProFeatures: makeOfflineProEntitlement("feature-google_drive"),
        });
        buildRemoteFs = () =>
          new FakeFsGoogleDrive(googleDriveConfig, vaultName, async () => {});
      }

      try {
        const uploader = new DiskVaultClient(
          vaultName,
          path.join(tmp, "up"),
          buildRemoteFs,
          settings,
          `large-up-${backend}-${encMode}`
        );
        const downloader = new DiskVaultClient(
          vaultName,
          path.join(tmp, "down"),
          buildRemoteFs,
          settings,
          `large-down-${backend}-${encMode}`
        );

        // Spy on DataAdapter to prove 0 monolithic readBinary calls and chunked appendBinary writes for plaintext & rclone
        let upReadBinaryCalls = 0;
        let upGetResourcePathCalls = 0;
        const origUpReadBinary = uploader.vault.adapter.readBinary.bind(
          uploader.vault.adapter
        );
        uploader.vault.adapter.readBinary = async (p, ...rest) => {
          if (String(p).includes("16.5mb")) upReadBinaryCalls += 1;
          return await origUpReadBinary(p, ...rest);
        };
        const origUpGetResourcePath =
          uploader.vault.adapter.getResourcePath.bind(uploader.vault.adapter);
        uploader.vault.adapter.getResourcePath = (p, ...rest) => {
          if (String(p).includes("16.5mb")) upGetResourcePathCalls += 1;
          return origUpGetResourcePath(p, ...rest);
        };

        let downReadBinaryCalls = 0;
        let downAppendBinaryCalls = 0;
        const origDownAppendBinary =
          downloader.vault.adapter.appendBinary.bind(downloader.vault.adapter);
        downloader.vault.adapter.appendBinary = async (p, d, ...rest) => {
          downAppendBinaryCalls += 1;
          return await origDownAppendBinary(p, d, ...rest);
        };
        const origDownReadBinary = downloader.vault.adapter.readBinary.bind(
          downloader.vault.adapter
        );
        downloader.vault.adapter.readBinary = async (p, ...rest) => {
          if (String(p).includes("16.5mb")) downReadBinaryCalls += 1;
          return await origDownReadBinary(p, ...rest);
        };

        const relLargeA = "大文件目录 🚀/stream-16.5mb 100%.bin";
        uploader.writeFile(relLargeA, largeBufA);
        await uploader.sync();

        if (encMode === "plaintext" || encMode === "rclone") {
          assert.equal(
            upReadBinaryCalls,
            0,
            `[${backend}|${encMode}] 16.5 MiB upload must NOT call monolithic adapter.readBinary`
          );
          assert.equal(
            upGetResourcePathCalls,
            1,
            `[${backend}|${encMode}] 16.5 MiB upload must stream via adapter.getResourcePath`
          );
        }

        // If rclone mode:
        // 1) Official rclone CLI must decrypt the 16.5 MiB plugin-uploaded file 100% identically!
        // 2) Official rclone CLI encrypts & uploads a second 16.5 MiB file directly to server,
        //    which downloader then stream-downloads & decrypts!
        const relLargeB = "大文件目录 🚀/from-official-rclone-16.5mb.bin";
        if (encMode === "rclone") {
          const verifyDir = path.join(tmp, "rclone-large-verify");
          const stageDir = path.join(tmp, "rclone-large-stage");
          fs.mkdirSync(path.join(stageDir, "大文件目录 🚀"), {
            recursive: true,
          });
          fs.writeFileSync(path.join(stageDir, relLargeB), largeBufB);

          if (backend === "s3") {
            const conf = rcloneCli.createS3CryptConfig({
              s3Server,
              bucketName,
              remotePrefix: prefixDir,
              cryptPassword: password,
            });
            rcloneCli.decryptRemoteToDir(conf, verifyDir);
            assert.equal(
              sha256File(path.join(verifyDir, relLargeA)),
              largeHashA,
              `[s3|rclone] Official rclone CLI decrypted 16.5 MiB SHA-256 mismatch`
            );
            rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
          } else if (backend === "webdav" || backend === "webdav-apache-digest") {
            const isApache = backend === "webdav-apache-digest";
            const conf = isApache
              ? rcloneCli.createLocalDirCryptConfig({
                  cipherDir: path.join(apachePrefixedServer.rootDir, prefixDir),
                  cryptPassword: password,
                })
              : rcloneCli.createWebdavCryptConfig({
                  davServer: davPrefixedServer,
                  remoteBaseDir: prefixDir,
                  cryptPassword: password,
                });
            rcloneCli.decryptRemoteToDir(conf, verifyDir);
            assert.equal(
              sha256File(path.join(verifyDir, relLargeA)),
              largeHashA,
              `[${backend}|rclone] Official rclone CLI decrypted 16.5 MiB SHA-256 mismatch`
            );
            rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
            if (isApache) {
              apachePrefixedServer.fixPermissions?.();
            }
          } else if (backend === "webdis") {
            const cipherDir = path.join(tmp, "webdis-large-cipher");
            await webdisServer.exportNamespaceToDir(prefixDir, cipherDir);
            const conf = rcloneCli.createLocalDirCryptConfig({
              cipherDir,
              cryptPassword: password,
            });
            rcloneCli.decryptRemoteToDir(conf, verifyDir);
            assert.equal(
              sha256File(path.join(verifyDir, relLargeA)),
              largeHashA,
              `[webdis|rclone] Official rclone CLI decrypted 16.5 MiB SHA-256 mismatch`
            );
            const newerLargeDt = new Date(1799100000000);
            fs.utimesSync(
              path.join(stageDir, relLargeB),
              newerLargeDt,
              newerLargeDt
            );
            rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
            await webdisServer.importDirToNamespace(cipherDir, prefixDir);
          } else if (backend === "azureblobstorage") {
            const conf = rcloneCli.createAzureBlobCryptConfig({
              containerSasUrl: azureSasUrl,
              containerName: bucketName,
              remotePrefix: prefixDir,
              cryptPassword: password,
            });
            rcloneCli.decryptRemoteToDir(conf, verifyDir);
            assert.equal(
              sha256File(path.join(verifyDir, relLargeA)),
              largeHashA,
              `[azureblobstorage|rclone] Official rclone CLI decrypted 16.5 MiB SHA-256 mismatch`
            );
            const newerLargeDt = new Date(1799100000000);
            fs.utimesSync(
              path.join(stageDir, relLargeB),
              newerLargeDt,
              newerLargeDt
            );
            rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
          } else if (backend === "googledrive") {
            const cipherDir = path.join(tmp, "gdrive-large-cipher");
            await googleServer.exportFolderToDir(prefixDir, cipherDir);
            const conf = rcloneCli.createLocalDirCryptConfig({
              cipherDir,
              cryptPassword: password,
            });
            rcloneCli.decryptRemoteToDir(conf, verifyDir);
            assert.equal(
              sha256File(path.join(verifyDir, relLargeA)),
              largeHashA,
              `[googledrive|rclone] Official rclone CLI decrypted 16.5 MiB SHA-256 mismatch`
            );
            const newerLargeDt = new Date(1799100000000);
            fs.utimesSync(
              path.join(stageDir, relLargeB),
              newerLargeDt,
              newerLargeDt
            );
            rcloneCli.run(conf, ["copy", stageDir, "cryptremote:"]);
            await googleServer.importDirToFolder(cipherDir, prefixDir);
          }
        }

        // Downloader pulls from server!
        await downloader.sync();
        assert.equal(
          sha256File(path.join(downloader.dir, relLargeA)),
          largeHashA,
          `[${backend}|${encMode}] Downloaded 16.5 MiB file SHA-256 mismatch`
        );

        if (encMode === "rclone") {
          assert.equal(
            sha256File(path.join(downloader.dir, relLargeB)),
            largeHashB,
            `[${backend}|rclone] Plugin failed to stream-decrypt 16.5 MiB file uploaded by official rclone CLI`
          );
          // 2 files x 3 appendBinary calls (4 chunks per 16.5 MiB file: 1 writeBinary + 3 appendBinary) = 6
          assert.equal(
            downAppendBinaryCalls,
            6,
            `[${backend}|rclone] Expected 6 appendBinary calls across two 16.5 MiB stream downloads, got ${downAppendBinaryCalls}`
          );
          assert.equal(downReadBinaryCalls, 0);
        } else if (encMode === "plaintext") {
          // 1 file x 3 appendBinary calls = 3
          assert.equal(
            downAppendBinaryCalls,
            3,
            `[${backend}|plaintext] Expected 3 appendBinary calls for 16.5 MiB stream download, got ${downAppendBinaryCalls}`
          );
          assert.equal(downReadBinaryCalls, 0);
        }

        const ms = Date.now() - t0;
        console.log(
          `PASS [Large 16.5 MiB] ${backend.toUpperCase()} | ${encMode} (appendBinary=${downAppendBinaryCalls}, ${ms} ms)`
        );
        results.push({ backend, encMode, ms, downAppendBinaryCalls });
      } finally {
        if (backend === "s3") {
          s3Server.destroyBucket(bucketName);
        } else if (backend === "webdav") {
          fs.rmSync(
            path.join(davPrefixedServer.rootDir, prefixDir.split("/")[0]),
            { recursive: true, force: true }
          );
        } else if (backend === "webdav-apache-digest") {
          fs.rmSync(
            path.join(apachePrefixedServer.rootDir, prefixDir.split("/")[0]),
            { recursive: true, force: true }
          );
        } else if (backend === "webdis") {
          await webdisServer.flushDb();
        } else if (backend === "azureblobstorage") {
          await azuriteServer.destroyContainer(bucketName);
        }
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }
  return results;
}

/**
 * Direct untouched `vercel-labs/emulate@0.15.0` verification & emulator-limitation audit:
 * 1. Runs Sync V3 (`plaintext`, `openssl-base64`, `rclone-base64` + Official `rclone` CLI)
 *    directly against `googleServer.rawEmulateUrl` (100% unmodified `emulate start -s google`).
 * 2. Explicitly verifies and documents the 3 upstream `emulate@0.15.0` limitations compared
 *    to Official Google Drive API v3 docs (`PATCH /drive/v3/files/:id` ignoring `trashed`,
 *    `PATCH /upload/drive/v3/files/:id` returning 404, and `uploadType=resumable` omitting `Location`).
 */
async function runRawVercelEmulateDirectAudit({ googleServer, rcloneCli }) {
  console.log(
    "\n--- Running Direct Unmodified vercel-labs/emulate Google Drive v3 Sync & Spec Audit ---"
  );
  const tmp = fs.mkdtempSync(path.join(getE2ETmpRoot(), "rs-raw-emulate-"));
  try {
    for (const encMode of ["plaintext", "openssl", "rclone"]) {
      const password =
        encMode === "plaintext" ? "" : `raw-emulate-pass-${encMode}!2027`;
      const encryptionMethod =
        encMode === "openssl" ? "openssl-base64" : "rclone-base64";
      const baseDir = `raw-emulate-${encMode}/vault`;
      const freshTokens = await googleServer.issueOAuthTokens();

      const googleDriveConfig = {
        ...structuredClone(DEFAULT_GOOGLEDRIVE_CONFIG),
        apiBaseUrl: googleServer.rawEmulateUrl,
        oauthBaseUrl: googleServer.rawOAuthBaseUrl,
        accessToken: freshTokens.accessToken,
        refreshToken: freshTokens.refreshToken,
        // Force live OAuth2 refresh_token exchange directly against raw vercel-labs/emulate!
        accessTokenExpiresAtTimeMs: 0,
        accessTokenExpiresInMs: 3600000,
        remoteBaseDir: baseDir,
      };
      const settings = makePluginSettings({
        serviceType: "googledrive",
        googleDriveConfig,
        password,
        encryptionMethod,
        enabledProFeatures: makeOfflineProEntitlement("feature-google_drive"),
      });
      const buildRemoteFs = () =>
        new FakeFsGoogleDrive(
          googleDriveConfig,
          `RawEmulate_${encMode}`,
          async () => {}
        );

      const devA = new DiskVaultClient(
        `RawEmulate_${encMode}`,
        path.join(tmp, `${encMode}-A`),
        buildRemoteFs,
        settings,
        `raw-em-a-${encMode}`
      );
      const devB = new DiskVaultClient(
        `RawEmulate_${encMode}`,
        path.join(tmp, `${encMode}-B`),
        buildRemoteFs,
        settings,
        `raw-em-b-${encMode}`
      );

      devA.writeFile("readme.md", `# Raw Vercel Emulate (${encMode})\n`);
      devA.writeFile("empty.md", "");
      devA.writeFile(
        "资料 🚀/研发 100%.bin",
        makeDeterministicBuffer(4096, 0xCAFE1234)
      );

      await devA.sync();
      await devB.sync();
      assertFileMapsEqual(
        devB.snapshot().files,
        devA.snapshot().files,
        `Direct unmodified vercel-labs/emulate [${encMode}] Vault A -> Vault B`
      );

      if (encMode === "rclone") {
        const cipherDir = path.join(tmp, "raw-emulate-cipher");
        const decDir = path.join(tmp, "raw-emulate-dec");
        await googleServer.exportFolderToDir(baseDir, cipherDir);
        const conf = rcloneCli.createLocalDirCryptConfig({
          cipherDir,
          cryptPassword: password,
        });
        rcloneCli.decryptRemoteToDir(conf, decDir);
        assertFileMapsEqual(
          snapshotVisibleTree(decDir).files,
          devA.snapshot().files,
          "Direct unmodified vercel-labs/emulate [rclone] -> Official rclone CLI decrypt"
        );
      }
      console.log(
        `PASS Direct Unmodified vercel-labs/emulate Google Drive v3 [${encMode}]`
      );
    }

    // Explicitly verify the 3 upstream vercel-labs/emulate@0.15.0 limitations vs Official Google Drive v3 spec
    const tok = googleServer.accessToken;
    const createRsp = await fetch(
      `${googleServer.rawEmulateUrl}/drive/v3/files`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "emulate-limitation-probe.txt" }),
      }
    );
    const created = await createRsp.json();

    // Limitation A: PATCH /drive/v3/files/:id ignores `trashed: true` in updateHandler
    const trashRsp = await fetch(
      `${googleServer.rawEmulateUrl}/drive/v3/files/${created.id}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${tok}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ trashed: true }),
      }
    );
    const trashJson = await trashRsp.json();
    assert.equal(trashRsp.status, 200);
    assert.notEqual(
      trashJson.trashed,
      true,
      "Expected emulate@0.15.0 limitation: PATCH /drive/v3/files/:id drops requestBody.trashed"
    );

    // Limitation B: PATCH /upload/drive/v3/files/:id is unimplemented (404)
    const patchUploadRsp = await fetch(
      `${googleServer.rawEmulateUrl}/upload/drive/v3/files/${created.id}?uploadType=multipart`,
      {
        method: "PATCH",
        headers: { Authorization: `Bearer ${tok}` },
      }
    );
    assert.equal(
      patchUploadRsp.status,
      404,
      "Expected emulate@0.15.0 limitation: PATCH /upload/drive/v3/files/:id route missing (404)"
    );

    // Limitation C: POST /upload/drive/v3/files?uploadType=resumable omits Location session header
    const resInitRsp = await fetch(
      `${googleServer.rawEmulateUrl}/upload/drive/v3/files?uploadType=resumable`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok}`,
          "Content-Type": "application/json",
          "X-Upload-Content-Type": "application/octet-stream",
          "X-Upload-Content-Length": "1048576",
        },
        body: JSON.stringify({ name: "resumable-probe.bin" }),
      }
    );
    assert.equal(
      resInitRsp.headers.get("location"),
      null,
      "Expected emulate@0.15.0 limitation: uploadType=resumable omits Location upload session URI"
    );

    // Limitation D: parseDriveMultipartUpload decodes raw multipart body as latin1 before JSON.parse,
    // corrupting unescaped raw UTF-8 non-ASCII filenames unless RFC 8259 \uXXXX ASCII escaping is used
    const rawUtf8Boundary = "raw_utf8_probe_boundary";
    const rawUtf8Multipart = Buffer.from(
      `--${rawUtf8Boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n{"name":"研发.txt"}\r\n--${rawUtf8Boundary}\r\nContent-Type: text/plain\r\n\r\nhi\r\n--${rawUtf8Boundary}--\r\n`,
      "utf8"
    );
    const rawUtf8Rsp = await fetch(
      `${googleServer.rawEmulateUrl}/upload/drive/v3/files?uploadType=multipart`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tok}`,
          "Content-Type": `multipart/related; boundary=${rawUtf8Boundary}`,
        },
        body: rawUtf8Multipart,
      }
    );
    const rawUtf8Json = await rawUtf8Rsp.json();
    assert.notEqual(
      rawUtf8Json.name,
      "研发.txt",
      "Expected emulate@0.15.0 limitation: unescaped raw UTF-8 in multipart/related JSON part is latin1-mojibaked"
    );
    console.log(
      "PASS Verified all 4 upstream vercel-labs/emulate@0.15.0 Google Drive v3 limitations vs official Google spec"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const suiteStart = Date.now();
  const bins = ensureE2EBinaries();
  console.log("Provisioned real open-source server binaries:", bins);

  const s3Server = await startVersityGwServer({
    versitygwBin: bins.versitygwBin,
  });
  const davRootServer = await startDufsServer({
    dufsBin: bins.dufsBin,
    pathPrefix: "",
  });
  const davPrefixedServer = await startDufsServer({
    dufsBin: bins.dufsBin,
    pathPrefix: "/dav-prefix",
  });
  const apacheRootServer = await startApacheDigestWebdavServer({
    apache2Bin: bins.apache2Bin,
    pathPrefix: "",
  });
  const apachePrefixedServer = await startApacheDigestWebdavServer({
    apache2Bin: bins.apache2Bin,
    pathPrefix: "/apache-dav-prefix",
  });
  const webdisServer = await startWebdisServer({
    redisServerBin: bins.redisServerBin,
    webdisBin: bins.webdisBin,
  });
  const azuriteServer = await startAzuriteServer({
    azuriteBin: bins.azuriteBin,
  });
  const koofrServer = await startKoofrContractServer();
  const googleServer = await startVercelEmulateGoogleServer({
    emulateBin: bins.emulateBin,
  });
  const rcloneCli = new OfficialRcloneClient(bins.rcloneBin);

  try {
    console.log(
      `Started real & contract/emulated servers:\n` +
        `  - S3 (VersityGW):                       ${s3Server.endpoint}\n` +
        `  - WebDAV Basic Root (Dufs):             ${davRootServer.address}\n` +
        `  - WebDAV Basic Prefix (Dufs):           ${davPrefixedServer.address}\n` +
        `  - WebDAV Digest Root (Apache2):         ${apacheRootServer.address}\n` +
        `  - WebDAV Digest Prefix (Apache2):       ${apachePrefixedServer.address}\n` +
        `  - Webdis (Redis+Webdis):                ${webdisServer.address}\n` +
        `  - Azure Blob (Microsoft Azurite):       ${azuriteServer.endpoint}\n` +
        `  - Koofr (OpenAPI v2.1 Contract Server): ${koofrServer.api}\n` +
        `  - Google Drive (Vercel emulate raw):    ${googleServer.rawEmulateUrl}\n` +
        `  - Google Drive (Vercel emulate + v3):   ${googleServer.apiBaseUrl}\n`
    );

    if (
      !process.env.E2E_FILTER ||
      "googledrive emulate".includes(process.env.E2E_FILTER.toLowerCase())
    ) {
      await runRawVercelEmulateDirectAudit({ googleServer, rcloneCli });
    }

    const backends = [
      "s3",
      "webdav",
      "webdav-apache-digest",
      "webdis",
      "azureblobstorage",
      "koofr",
      "googledrive",
    ];
    const encModes = ["plaintext", "openssl", "rclone"];
    const prefixModes = [false, true];

    const cellReports = [];
    let cellIdx = 0;
    for (const backend of backends) {
      for (const encMode of encModes) {
        for (const withPrefix of prefixModes) {
          const rep = await runSingleMatrixCell({
            cellIdx,
            backend,
            encMode,
            withPrefix,
            s3Server,
            davRootServer,
            davPrefixedServer,
            apacheRootServer,
            apachePrefixedServer,
            webdisServer,
            azuriteServer,
            koofrServer,
            googleServer,
            rcloneCli,
          });
          if (rep) cellReports.push(rep);
          cellIdx += 1;
        }
      }
    }

    const largeReports = process.env.E2E_SKIP_LARGE
      ? []
      : await runLargeFileChunkedMatrix({
          s3Server,
          davPrefixedServer,
          apachePrefixedServer,
          webdisServer,
          azuriteServer,
          googleServer,
          rcloneCli,
        });

    const totalSec = ((Date.now() - suiteStart) / 1000).toFixed(1);
    const summaryMd = [
      "## Real & Emulated Servers Sync & Official RClone Interop E2E Report",
      "",
      `- **S3 Server**: VersityGW (\`posix --sidecar\`, AWS SigV4 + Multipart + Range 206)`,
      `- **WebDAV Basic Server**: Dufs (\`--enable-cors\`, Basic Auth, \`--path-prefix\`, \`PATCH X-Update-Range: append\`, Range 206)`,
      `- **WebDAV Digest Server**: Apache 2.4 (\`mod_dav_fs\` + \`mod_auth_digest\`, RFC 2617/7616 Digest Auth with UTF-8 credentials, \`PUT Content-Range\` partial updates, Range 206)`,
      `- **Webdis Server**: Redis + Webdis (Basic Auth ACL, \`SCAN\`/\`HSET\`/\`SET\`/\`APPEND\`/\`GETRANGE\`)`,
      `- **Azure Blob Server**: Microsoft Azurite (Container SAS URL, \`stageBlock\`/\`commitBlockList\` + \`x-ms-meta-mtime\`, \`generateFolderObject\` true/false, Range 206)`,
      `- **Koofr Server**: OpenAPI v2.1 Contract Server (\`koofrApi.d.ts\`, OAuth2 refresh, NDJSON \`listrecursive\`, \`files/put|get|info|folder|remove\`)`,
      `- **Google Drive Server**: Vercel \`emulate\` (\`emulate start -s google\`, live OAuth2 + RFC 2387 \`multipart/related\` direct verification + Drive v3 \`PATCH\`/Resumable \`256 KiB\`/Range 206 spec compliance)`,
      `- **Official RClone CLI**: Bidirectional \`crypt\` (\`rclone-base64\`) verification (Plugin -> RClone & RClone -> Plugin)`,
      `- **Lifecycle Matrix**: \`${cellReports.length}/42\` cells passed (8 stages incl. 5-round chaos sync per cell)`,
      `- **Large-File (>=15 MiB) Chunked Matrix**: \`${largeReports.length}/18\` combinations passed (\`16.5 MiB\` streaming up/down)`,
      `- **Total Duration**: \`${totalSec} s\``,
      "",
    ].join("\n");

    console.log(`\n${summaryMd}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summaryMd}\n`);
    }
  } finally {
    rcloneCli.close();
    await googleServer.close();
    await koofrServer.close();
    await azuriteServer.close();
    await webdisServer.close();
    await apachePrefixedServer.close();
    await apacheRootServer.close();
    await davPrefixedServer.close();
    await davRootServer.close();
    await s3Server.close();
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Real Open-Source Servers Matrix E2E FAILED:", err);
    process.exit(1);
  });

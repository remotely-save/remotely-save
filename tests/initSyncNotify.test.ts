import {
  Notice,
  createDiskBackedObsidianVault,
  createInMemoryInternalDBs,
  obsidianMockModule,
} from "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import fs from "fs";
import http from "http";
import os from "os";
import path from "path";
import cloneDeep from "lodash/cloneDeep";
import type { App, PluginManifest } from "obsidian";
import { I18n } from "../src/i18n";
import RemotelySavePlugin, {
  DEFAULT_SETTINGS,
  shouldShowSyncNotice,
} from "../src/main";

describe("Startup auto-sync optional toast notifications (#940, #1057)", () => {
  it("evaluates shouldShowSyncNotice accurately across all trigger sources", () => {
    assert.equal(shouldShowSyncNotice("manual", false), true);
    assert.equal(shouldShowSyncNotice("manual", true), true);
    assert.equal(shouldShowSyncNotice("dry", false), true);
    assert.equal(shouldShowSyncNotice("dry", true), true);

    // Startup auto-sync defaults to silent, shows notices when enabled
    assert.equal(shouldShowSyncNotice("auto_once_init", false), false);
    assert.equal(shouldShowSyncNotice("auto_once_init", undefined), false);
    assert.equal(shouldShowSyncNotice("auto_once_init", true), true);

    // Periodic auto-sync and sync-on-save remain silent even when startup notice is enabled
    assert.equal(shouldShowSyncNotice("auto", false), false);
    assert.equal(shouldShowSyncNotice("auto", true), false);
    assert.equal(shouldShowSyncNotice("auto_sync_on_save", false), false);
    assert.equal(shouldShowSyncNotice("auto_sync_on_save", true), false);
  });

  it("emits start/finish and error Notice toasts during auto_once_init only when notifyOnInitSync is enabled", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "rs-init-notify-"));
    let failRemote = false;

    // Minimal WebDAV responder for end-to-end syncRun("auto_once_init")
    const server = http.createServer((req, res) => {
      if (failRemote) {
        res.statusCode = 500;
        res.end("Internal Server Error");
        return;
      }
      if (req.method === "PROPFIND") {
        res.statusCode = 207;
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        res.end(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/InitNotifyVault/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>`);
        return;
      }
      res.statusCode = 200;
      res.end();
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve)
    );
    const port = (server.address() as { port: number }).port;

    const recordedNotices: string[] = [];
    const OrigNotice = obsidianMockModule.Notice;
    const g = globalThis as typeof globalThis & { window?: Window };
    if (g.window) {
      g.window.moment = obsidianMockModule.moment;
    }
    obsidianMockModule.Notice = class RecordingNotice extends Notice {
      constructor(msg: string) {
        super(msg);
        recordedNotices.push(String(msg));
      }
    };

    try {
      const { vault, fileManager } = createDiskBackedObsidianVault(
        tmpDir,
        "InitNotifyVault"
      );
      const app = { vault, fileManager } as Partial<App> as App;
      const plugin = new RemotelySavePlugin(app, {
        id: "remotely-save",
        name: "Remotely Save",
        version: "0.5.27",
      } as Partial<PluginManifest> as PluginManifest);
      plugin.db = createInMemoryInternalDBs();
      plugin.vaultRandomID = "vault-init-notify";
      plugin.isSyncing = false;
      plugin.i18n = new I18n("en", async () => {});

      const baseSettings = cloneDeep(DEFAULT_SETTINGS);
      baseSettings.agreeToUseSyncV3 = true;
      baseSettings.serviceType = "webdav";
      baseSettings.webdav.address = `http://127.0.0.1:${port}`;
      baseSettings.webdav.username = "u";
      baseSettings.webdav.password = "p";
      baseSettings.webdav.depth = "manual_1";
      plugin.settings = baseSettings;

      // 1. Default (notifyOnInitSync = false): silent on success AND silent on failure
      await plugin.syncRun("auto_once_init");
      assert.equal(recordedNotices.length, 0);

      failRemote = true;
      await plugin.syncRun("auto_once_init");
      assert.equal(recordedNotices.length, 0);

      // 2. Enabled (notifyOnInitSync = true): emits start & finish notices on success
      plugin.settings.notifyOnInitSync = true;
      failRemote = false;
      await plugin.syncRun("auto_once_init");
      assert.equal(
        recordedNotices.length,
        2,
        `expected exact start and finish notices, got ${JSON.stringify(recordedNotices)}`
      );
      assert.ok(recordedNotices[0].toLowerCase().includes("webdav"));
      assert.ok(
        recordedNotices[1].toLowerCase().includes("finish") ||
          recordedNotices[1].toLowerCase().includes("done"),
        `expected completion notice, got ${JSON.stringify(recordedNotices)}`
      );

      // 3. Enabled (notifyOnInitSync = true): surfaces error toast when startup sync fails
      recordedNotices.length = 0;
      failRemote = true;
      await plugin.syncRun("auto_once_init");
      assert.ok(
        recordedNotices.some(
          (m) =>
            m.includes("500") ||
            m.toLowerCase().includes("error") ||
            m.toLowerCase().includes("invalid")
        ),
        `expected error notice on startup failure, got ${JSON.stringify(recordedNotices)}`
      );

      // 4. Periodic background "auto" remains silent even when notifyOnInitSync is true
      recordedNotices.length = 0;
      failRemote = false;
      await plugin.syncRun("auto");
      assert.equal(recordedNotices.length, 0);
    } finally {
      obsidianMockModule.Notice = OrigNotice;
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

import { createInMemoryInternalDBs } from "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import type { App, Events as ObsidianEvents, PluginManifest } from "obsidian";
import type {
  RemotelySavePluginSettings,
  SyncTriggerSourceType,
} from "../src/baseTypes";
import { upsertLastSuccessSyncTimeByVault } from "../src/localdb";
import RemotelySavePlugin, {
  SYNC_ON_SAVE_MIN_DELAY_MS,
  resolveSyncOnSaveDelayMs,
} from "../src/main";

type EventHandler = (...args: unknown[]) => unknown;

describe("Sync On Save idle debounce & configurable interval (#867, #979, #1050)", () => {
  it("normalizes legacy and custom syncOnSaveAfterMilliseconds values safely", () => {
    assert.equal(resolveSyncOnSaveDelayMs(undefined), -1);
    assert.equal(resolveSyncOnSaveDelayMs(null), -1);
    assert.equal(resolveSyncOnSaveDelayMs(Number.NaN), -1);
    assert.equal(resolveSyncOnSaveDelayMs(-1), -1);
    assert.equal(resolveSyncOnSaveDelayMs(0), -1);
    // Legacy "Enable" stored 1000ms; must normalize to minimum 3000ms debounce
    assert.equal(resolveSyncOnSaveDelayMs(1000), SYNC_ON_SAVE_MIN_DELAY_MS);
    assert.equal(resolveSyncOnSaveDelayMs(3000), 3000);
    assert.equal(resolveSyncOnSaveDelayMs(10000), 10000);
    assert.equal(resolveSyncOnSaveDelayMs(60000), 60000);
  });

  it("debounces continuous save bursts until idle, hot-updates delay without duplicate listeners, and cancels on unload", async () => {
    // Deterministic fake clock for fast multi-second debounce testing
    const origDateNow = Date.now;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let fakeNow = 1_000_000;
    let nextTimerId = 1;
    const timers = new Map<number, { due: number; cb: () => void }>();

    Date.now = () => fakeNow;
    const timerGlobal = globalThis as unknown as {
      setTimeout: (cb: () => void, ms?: number) => number;
      clearTimeout: (id: number) => void;
    };
    timerGlobal.setTimeout = (cb: () => void, ms = 0) => {
      const id = nextTimerId++;
      timers.set(id, { due: fakeNow + Number(ms), cb });
      return id;
    };
    timerGlobal.clearTimeout = (id: number) => {
      timers.delete(id);
    };

    const advanceTime = async (deltaMs: number) => {
      const target = fakeNow + deltaMs;
      while (true) {
        let earliestId: number | undefined = undefined;
        let earliestDue = Number.POSITIVE_INFINITY;
        for (const [id, t] of timers.entries()) {
          if (t.due <= target && t.due < earliestDue) {
            earliestDue = t.due;
            earliestId = id;
          }
        }
        if (earliestId === undefined) {
          break;
        }
        const entry = timers.get(earliestId)!;
        timers.delete(earliestId);
        fakeNow = entry.due;
        entry.cb();
        await Promise.resolve();
        await Promise.resolve();
      }
      fakeNow = target;
      await Promise.resolve();
      await Promise.resolve();
    };

    try {
      const vaultListeners = new Map<string, Set<EventHandler>>();
      const activeFile = { path: "note.md", stat: { mtime: fakeNow } };
      const app = {
        vault: {
          configDir: ".obsidian",
          on(evt: string, fn: EventHandler) {
            if (!vaultListeners.has(evt)) {
              vaultListeners.set(evt, new Set());
            }
            vaultListeners.get(evt)!.add(fn);
            return { evt, fn };
          },
          off(evt: string, fn: EventHandler) {
            vaultListeners.get(evt)?.delete(fn);
          },
        },
        workspace: {
          onLayoutReady(cb: () => void) {
            cb();
          },
          getActiveFile() {
            return activeFile;
          },
        },
      };

      const plugin = new RemotelySavePlugin(
        app as unknown as App,
        {
          id: "remotely-save",
          name: "Remotely Save",
          version: "0.5.27",
        } as Partial<PluginManifest> as PluginManifest
      );
      const syncEventListeners = new Map<string, Set<EventHandler>>();
      plugin.db = createInMemoryInternalDBs();
      plugin.vaultRandomID = "vault-debounce-test";
      plugin.isSyncing = false;
      plugin.hasPendingSyncOnSave = false;
      plugin.syncEvent = {
        on(evt: string, fn: EventHandler) {
          if (!syncEventListeners.has(evt)) {
            syncEventListeners.set(evt, new Set());
          }
          syncEventListeners.get(evt)!.add(fn);
          return { evt, fn };
        },
        off(evt: string, fn: EventHandler) {
          syncEventListeners.get(evt)?.delete(fn);
        },
        trigger(evt: string, ...args: unknown[]) {
          for (const fn of syncEventListeners.get(evt) ?? []) {
            fn(...args);
          }
        },
      } as unknown as ObsidianEvents;
      plugin.settings = {
        syncOnSaveAfterMilliseconds: 10000, // 10s debounce
      } as Partial<RemotelySavePluginSettings> as RemotelySavePluginSettings;

      await upsertLastSuccessSyncTimeByVault(
        plugin.db,
        plugin.vaultRandomID,
        fakeNow - 500
      );

      const syncCalls: string[] = [];
      plugin.syncRun = async (source?: SyncTriggerSourceType) => {
        syncCalls.push(`${source}@${fakeNow}`);
      };

      plugin.toggleSyncOnSaveIfSet();
      assert.equal(vaultListeners.get("modify")?.size, 1);

      const emitModify = () => {
        activeFile.stat.mtime = fakeNow;
        for (const fn of vaultListeners.get("modify") ?? []) {
          fn(activeFile);
        }
      };

      // User types & Obsidian saves every 2 seconds for 16 seconds straight (9 saves).
      // Under old 3s throttle this would have fired ~5 syncs mid-typing; under 10s debounce it MUST fire 0 times while typing!
      for (let step = 0; step < 9; step++) {
        await advanceTime(2000);
        emitModify();
      }
      assert.equal(
        syncCalls.length,
        0,
        "must not trigger sync while continuous saves arrive within debounce window"
      );

      // 9.9 seconds after last keystroke: still quiet
      await advanceTime(9900);
      assert.equal(syncCalls.length, 0);

      // Reach 10.0 seconds of idle: triggers exactly 1 sync!
      await advanceTime(100);
      assert.equal(syncCalls.length, 1);

      // Reconfiguring interval to 30s hot-replaces listener without duplicating handlers
      plugin.settings.syncOnSaveAfterMilliseconds = 30000;
      plugin.toggleSyncOnSaveIfSet();
      assert.equal(
        vaultListeners.get("modify")?.size,
        1,
        "changing interval must detach previous listener instead of duplicating"
      );

      await advanceTime(1000);
      emitModify();
      await advanceTime(15000);
      assert.equal(
        syncCalls.length,
        1,
        "must wait full 30s after interval change"
      );
      await advanceTime(15000);
      assert.equal(syncCalls.length, 2);

      // Pending save while a slow sync is in flight is not lost even if sync finishes at a later timestamp
      plugin.isSyncing = true;
      await advanceTime(1000);
      emitModify();
      await advanceTime(30000); // debounce expires while isSyncing === true
      assert.equal(plugin.hasPendingSyncOnSave, true);
      assert.equal(syncCalls.length, 2);

      // Slow sync finishes 5s later and updates lastSuccessSyncMillis > activeFile.stat.mtime
      await advanceTime(5000);
      await upsertLastSuccessSyncTimeByVault(
        plugin.db,
        plugin.vaultRandomID,
        fakeNow
      );
      plugin.isSyncing = false;
      plugin.syncEvent!.trigger("SYNC_DONE");

      await advanceTime(30000);
      assert.equal(
        syncCalls.length,
        3,
        "save queued during in-flight sync must still trigger once sync finishes and debounce elapses"
      );

      // Unload cancels any pending timer cleanly
      await advanceTime(1000);
      emitModify();
      await plugin.onunload();
      await advanceTime(60000);
      assert.equal(
        syncCalls.length,
        3,
        "unloaded plugin must cancel pending debounce"
      );
    } finally {
      Date.now = origDateNow;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });
});

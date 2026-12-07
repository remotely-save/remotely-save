import { strict as assert } from "assert";

import type { Entity } from "../src/baseTypes";
import { getAllPrevSyncRecordsByVaultAndProfile } from "../src/localdb";
import {
  computeDangerSummaryHash,
  countRegularFiles,
  findPushBackDangerKeys,
  findRemoteDeletionDangerKeys,
  isEntityUnchangedComparedToPrevSync,
  isRemoteEntityUnchangedComparedToPrevSync,
  shouldBlockBecauseDanger,
  shouldCheckPushBack,
  shouldCheckRemoteDeletion,
  shouldRunSafetyCheck,
  shouldSkipAutoSyncDueToPause,
} from "../src/syncSafety";

const entity = (key: string, mtime: number, size: number): Entity => ({
  key,
  keyRaw: key,
  keyEnc: key,
  mtimeCli: mtime,
  mtimeSvr: mtime,
  size,
  sizeRaw: size,
  sizeEnc: size,
});

describe("countRegularFiles", () => {
  it("should count files and ignore folders and empty keys", () => {
    const entities: Entity[] = [
      entity("a.md", 1, 1),
      entity("folder/", 1, 1),
      entity("", 1, 1),
      entity("b.md", 1, 1),
    ];
    assert.equal(countRegularFiles(entities), 2);
  });
});

describe("isEntityUnchangedComparedToPrevSync", () => {
  it("should match when mtime and size are the same", () => {
    const prevSync = entity("a.md", 100, 10);
    assert.ok(isEntityUnchangedComparedToPrevSync(entity("a.md", 100, 10), prevSync));
  });

  it("should not match when mtime or size differ", () => {
    const prevSync = entity("a.md", 100, 10);
    assert.ok(!isEntityUnchangedComparedToPrevSync(entity("a.md", 101, 10), prevSync));
    assert.ok(!isEntityUnchangedComparedToPrevSync(entity("a.md", 100, 11), prevSync));
  });

  it("should not match when there is no previous record", () => {
    assert.ok(!isEntityUnchangedComparedToPrevSync(entity("a.md", 100, 10), undefined));
  });
});

describe("findPushBackDangerKeys", () => {
  const mtime = 100;
  const size = 10;

  it("should flag local-only files without a previous record", () => {
    const result = findPushBackDangerKeys({
      prevSyncRecords: [],
      localEntities: [entity("old.md", mtime, size), entity("keep.md", mtime, size)],
      remoteEntities: [entity("keep.md", mtime, size)],
    });
    assert.deepEqual(result, [{ key: "old.md", reason: "no_prev_sync_record" }]);
  });

  it("should not flag a local-only file whose previous record still matches", () => {
    const result = findPushBackDangerKeys({
      prevSyncRecords: [entity("old.md", mtime, size)],
      localEntities: [entity("old.md", mtime, size)],
      remoteEntities: [],
    });
    assert.deepEqual(result, []);
  });

  it("should flag a local-only file whose previous record does not match", () => {
    const result = findPushBackDangerKeys({
      prevSyncRecords: [entity("old.md", mtime, size)],
      localEntities: [entity("old.md", mtime + 1, size)],
      remoteEntities: [],
    });
    assert.deepEqual(result, [
      { key: "old.md", reason: "prev_sync_record_does_not_match" },
    ]);
  });

  it("should not flag files that exist on both sides", () => {
    const result = findPushBackDangerKeys({
      prevSyncRecords: [],
      localEntities: [entity("both.md", mtime, size)],
      remoteEntities: [entity("both.md", mtime, size)],
    });
    assert.deepEqual(result, []);
  });
});

describe("findRemoteDeletionDangerKeys", () => {
  const mtime = 100;
  const size = 10;

  it("should flag a remote-only file whose previous record still matches", () => {
    const result = findRemoteDeletionDangerKeys({
      prevSyncRecords: [entity("gone.md", mtime, size)],
      localEntities: [],
      remoteEntities: [entity("gone.md", mtime, size)],
    });
    assert.deepEqual(result, [{ key: "gone.md" }]);
  });

  it("should not flag a remote-only file without a previous record", () => {
    const result = findRemoteDeletionDangerKeys({
      prevSyncRecords: [],
      localEntities: [],
      remoteEntities: [entity("new.md", mtime, size)],
    });
    assert.deepEqual(result, []);
  });

  it("should not flag a remote-only file whose previous record no longer matches", () => {
    const result = findRemoteDeletionDangerKeys({
      prevSyncRecords: [entity("changed.md", mtime, size)],
      localEntities: [],
      remoteEntities: [entity("changed.md", mtime + 1, size)],
    });
    assert.deepEqual(result, []);
  });
});

describe("isRemoteEntityUnchangedComparedToPrevSync", () => {
  it("should compare against the server-side mtime", () => {
    const prevSync = entity("a.md", 100, 10);
    const remote = { ...entity("a.md", 100, 10), mtimeCli: 999 };
    assert.ok(isRemoteEntityUnchangedComparedToPrevSync(remote, prevSync));
  });
});

describe("shouldCheckRemoteDeletion", () => {
  it("should check only when the direction can delete remote files", () => {
    assert.ok(shouldCheckRemoteDeletion("bidirectional"));
    assert.ok(shouldCheckRemoteDeletion("incremental_push_and_delete_only"));
    assert.ok(!shouldCheckRemoteDeletion("incremental_push_only"));
    assert.ok(!shouldCheckRemoteDeletion("incremental_pull_only"));
    assert.ok(!shouldCheckRemoteDeletion("incremental_pull_and_delete_only"));
  });
});

describe("shouldBlockBecauseDanger", () => {
  it("should not block when there is no danger", () => {
    assert.ok(!shouldBlockBecauseDanger(0, 1000));
  });

  it("should block when the danger count reaches the minimum", () => {
    assert.ok(shouldBlockBecauseDanger(10, 1000));
    assert.ok(!shouldBlockBecauseDanger(9, 1000));
  });

  it("should block on the one-percent threshold for large vaults", () => {
    assert.ok(shouldBlockBecauseDanger(20, 2000));
    assert.ok(!shouldBlockBecauseDanger(19, 2000));
  });
});

describe("shouldRunSafetyCheck", () => {
  const now = 1700000000000;
  const threeDays = 3 * 24 * 60 * 60 * 1000;

  it("should run when there are no previous records", () => {
    assert.ok(shouldRunSafetyCheck({ prevSyncCount: 0, baselinePrevSyncCount: undefined, lastSuccessSyncMillis: undefined, lastFailedSyncMillis: undefined, nowMillis: now }));
  });

  it("should run when records dropped more than five percent", () => {
    assert.ok(shouldRunSafetyCheck({ prevSyncCount: 94, baselinePrevSyncCount: 100, lastSuccessSyncMillis: now - 1000, lastFailedSyncMillis: undefined, nowMillis: now }));
  });

  it("should not run for a healthy, recently-synced vault", () => {
    assert.ok(!shouldRunSafetyCheck({ prevSyncCount: 100, baselinePrevSyncCount: 100, lastSuccessSyncMillis: now - 1000, lastFailedSyncMillis: undefined, nowMillis: now }));
  });

  it("should run when the last successful sync is older than three days", () => {
    assert.ok(shouldRunSafetyCheck({ prevSyncCount: 100, baselinePrevSyncCount: 100, lastSuccessSyncMillis: now - threeDays - 1, lastFailedSyncMillis: undefined, nowMillis: now }));
  });

  it("should run when the last sync failed", () => {
    assert.ok(shouldRunSafetyCheck({ prevSyncCount: 100, baselinePrevSyncCount: 100, lastSuccessSyncMillis: now - 1000, lastFailedSyncMillis: now, nowMillis: now }));
  });
});

describe("computeDangerSummaryHash", () => {
  it("should be deterministic and order-independent", () => {
    assert.equal(computeDangerSummaryHash(["a.md", "b.md"]), computeDangerSummaryHash(["b.md", "a.md"]));
  });

  it("should differ when the set differs", () => {
    assert.notEqual(computeDangerSummaryHash(["a.md"]), computeDangerSummaryHash(["a.md", "b.md"]));
  });
});

describe("shouldSkipAutoSyncDueToPause", () => {
  it("should skip auto triggers when paused", () => {
    assert.ok(shouldSkipAutoSyncDueToPause("auto", true));
    assert.ok(shouldSkipAutoSyncDueToPause("auto_once_init", true));
    assert.ok(shouldSkipAutoSyncDueToPause("auto_sync_on_save", true));
  });

  it("should never skip manual or dry triggers", () => {
    assert.ok(!shouldSkipAutoSyncDueToPause("manual", true));
    assert.ok(!shouldSkipAutoSyncDueToPause("dry", true));
  });

  it("should not skip when not paused", () => {
    assert.ok(!shouldSkipAutoSyncDueToPause("auto", false));
    assert.ok(!shouldSkipAutoSyncDueToPause("auto", undefined));
  });
});

describe("shouldCheckPushBack", () => {
  it("should check only when the direction can push", () => {
    assert.ok(shouldCheckPushBack("bidirectional"));
    assert.ok(shouldCheckPushBack("incremental_push_only"));
    assert.ok(shouldCheckPushBack("incremental_push_and_delete_only"));
    assert.ok(!shouldCheckPushBack("incremental_pull_only"));
    assert.ok(!shouldCheckPushBack("incremental_pull_and_delete_only"));
  });
});

describe("getAllPrevSyncRecordsByVaultAndProfile returns unprefixed keys", () => {
  it("should return the stored entity with its original key", async () => {
    const fakeDB = {
      prevSyncRecordsTbl: {
        getItems: async () => ({
          "vid\tprofile\tnote-01.md": {
            key: "note-01.md",
            keyRaw: "note-01.md",
            size: 1,
            sizeRaw: 1,
            sizeEnc: 1,
            mtimeCli: 100,
            mtimeSvr: 100,
          },
        }),
      },
    };

    const records = await getAllPrevSyncRecordsByVaultAndProfile(
      fakeDB as any,
      "vid",
      "profile"
    );

    assert.equal(records.length, 1);
    assert.equal(records[0].key, "note-01.md");
  });
});

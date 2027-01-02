import { strict as assert } from "assert";
import { checkIsSkipItemOrNotByName, getSkipItemsByList } from "../src/sync";

describe("Sync: checkIsSkipItemOrNotByName", () => {
  it("should be ok everywhere for empty config", async () => {
    let isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ [],
      /* onlyAllowPaths */ []
    ).finalIsIgnored;
    assert.ok(!isSkip);

    isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ [""],
      /* onlyAllowPaths */ ["", "\n"]
    ).finalIsIgnored;
    assert.ok(!isSkip);
  });

  it("should be ok for deny list", async () => {
    let isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ ["xxx"],
      /* onlyAllowPaths */ []
    ).finalIsIgnored;
    assert.ok(isSkip);

    isSkip = checkIsSkipItemOrNotByName(
      "yyy.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ ["xxx"],
      /* onlyAllowPaths */ []
    ).finalIsIgnored;
    assert.ok(!isSkip);

    isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ ["xxx$"],
      /* onlyAllowPaths */ []
    ).finalIsIgnored;
    assert.ok(!isSkip);

    // When a folder itself is explicitly ignored (`xxx/$`), getSkipItemsByList propagates it to all sub-files
    const denyFolderMap = Object.fromEntries(
      ["xxx/", "xxx/yyy.md", "zzz.md"].map((k) => [
        k,
        checkIsSkipItemOrNotByName(
          k,
          false,
          false,
          false,
          ".obsidian",
          /*    ignorePaths */ ["^xxx/$"],
          /* onlyAllowPaths */ []
        ),
      ])
    );
    const denySkipped = new Set(getSkipItemsByList(denyFolderMap));
    assert.equal(denySkipped.has("xxx/"), true);
    assert.equal(denySkipped.has("xxx/yyy.md"), true);
    assert.equal(denySkipped.has("zzz.md"), false);
  });

  it("should be ok for allow list", async () => {
    let isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ [],
      /* onlyAllowPaths */ ["xxx"]
    ).finalIsIgnored;
    assert.ok(!isSkip);

    isSkip = checkIsSkipItemOrNotByName(
      "yyy.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ [""],
      /* onlyAllowPaths */ ["xxx"]
    ).finalIsIgnored;
    assert.ok(isSkip);

    isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ [],
      /* onlyAllowPaths */ ["xxx$"]
    ).finalIsIgnored;
    assert.ok(isSkip);

    // When a deep sub-file is explicitly allowed (`xxx/yyy.md`), getSkipItemsByList un-ignores all ancestor folders
    const allowChildMap = Object.fromEntries(
      [
        "xxx/",
        "xxx/sub/",
        "xxx/sub/yyy.md",
        "xxx/sub/other.md",
        "unrelated/",
      ].map((k) => [
        k,
        checkIsSkipItemOrNotByName(
          k,
          false,
          false,
          false,
          ".obsidian",
          /*    ignorePaths */ [],
          /* onlyAllowPaths */ ["^xxx/sub/yyy\\.md$"]
        ),
      ])
    );
    const allowSkipped = new Set(getSkipItemsByList(allowChildMap));
    assert.equal(allowSkipped.has("xxx/"), false);
    assert.equal(allowSkipped.has("xxx/sub/"), false);
    assert.equal(allowSkipped.has("xxx/sub/yyy.md"), false);
    assert.equal(allowSkipped.has("xxx/sub/other.md"), true);
    assert.equal(allowSkipped.has("unrelated/"), true);
  });

  it("should detect the name by two lists together", async () => {
    // should skip because we ignore the path
    let isSkip = checkIsSkipItemOrNotByName(
      "xxx.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ ["xxx"],
      /* onlyAllowPaths */ ["yyy"]
    ).finalIsIgnored;
    assert.ok(isSkip);

    // should skip because we disallow the whole folder
    isSkip = checkIsSkipItemOrNotByName(
      "xxx/yyy.md",
      false,
      false,
      false,
      ".obsidian",
      /*    ignorePaths */ ["xxx"],
      /* onlyAllowPaths */ ["xxx/yyy.md"]
    ).finalIsIgnored;
    assert.ok(isSkip);

    // Row 5 & Row 6 truth-table check: explicit folder ignore (`^secret/$`) must beat child allow (`\.md$`)
    // without letting the child un-ignore `secret/`, and disabled `.obsidian` must stay explicitly ignored.
    const combinedMap = Object.fromEntries(
      [
        "secret/",
        "secret/plan.md",
        "public/",
        "public/readme.md",
        ".obsidian/",
        ".obsidian/app.json",
      ].map((k) => [
        k,
        checkIsSkipItemOrNotByName(
          k,
          false,
          false,
          false,
          ".obsidian",
          /*    ignorePaths */ ["^secret/$"],
          /* onlyAllowPaths */ ["\\.md$", "\\.json$"]
        ),
      ])
    );
    assert.equal(combinedMap["secret/"].isExplictlyIgnored, true);
    assert.equal(combinedMap[".obsidian/"].isExplictlyIgnored, true);
    assert.equal(combinedMap[".obsidian/app.json"].isExplictlyIgnored, true);
    const combinedSkipped = new Set(getSkipItemsByList(combinedMap));
    assert.equal(combinedSkipped.has("secret/"), true);
    assert.equal(combinedSkipped.has("secret/plan.md"), true);
    assert.equal(combinedSkipped.has(".obsidian/"), true);
    assert.equal(combinedSkipped.has(".obsidian/app.json"), true);
    assert.equal(combinedSkipped.has("public/"), false);
    assert.equal(combinedSkipped.has("public/readme.md"), false);
  });
});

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

  it("should sync only .obsidian/snippets (and optionally bookmarks.json) via regex while ignoring all other .obsidian files (#1022)", async () => {
    const candidatePaths = [
      "Notes/",
      "Notes/daily.md",
      ".git/",
      ".git/config",
      ".obsidian/",
      ".obsidian/app.json",
      ".obsidian/appearance.json",
      ".obsidian/community-plugins.json",
      ".obsidian/bookmarks.json",
      ".obsidian/plugins/",
      ".obsidian/plugins/dataview/",
      ".obsidian/plugins/dataview/main.js",
      ".obsidian/plugins/remotely-save/",
      ".obsidian/plugins/remotely-save/data.json",
      ".obsidian/themes/",
      ".obsidian/themes/Minimal/theme.css",
      ".obsidian/snippets/",
      ".obsidian/snippets/callout.css",
      ".obsidian/snippets/ipad/",
      ".obsidian/snippets/ipad/layout.css",
      ".obsidian/snippets-backup/",
      ".obsidian/snippets-backup/old.css",
    ];

    // 1. Recommended ignorePaths regex: sync only .obsidian/snippets/** inside .obsidian
    const ignoreOnlySnippetsRegex = ["^\\.obsidian/(?!snippets(?:/|$)).+"];
    const ignoreModeMap = Object.fromEntries(
      candidatePaths.map((k) => [
        k,
        checkIsSkipItemOrNotByName(
          k,
          /* syncConfigDir */ true,
          /* syncBookmarks */ false,
          /* syncUnderscoreItems */ false,
          ".obsidian",
          ignoreOnlySnippetsRegex,
          []
        ),
      ])
    );
    const ignoreModeSkipped = new Set(getSkipItemsByList(ignoreModeMap));

    for (const kept of [
      "Notes/",
      "Notes/daily.md",
      ".obsidian/",
      ".obsidian/snippets/",
      ".obsidian/snippets/callout.css",
      ".obsidian/snippets/ipad/",
      ".obsidian/snippets/ipad/layout.css",
    ]) {
      assert.equal(
        ignoreModeSkipped.has(kept),
        false,
        `Expected ${kept} NOT to be skipped in snippets-only ignorePaths mode`
      );
    }
    for (const skipped of [
      ".git/",
      ".git/config",
      ".obsidian/app.json",
      ".obsidian/appearance.json",
      ".obsidian/community-plugins.json",
      ".obsidian/bookmarks.json",
      ".obsidian/plugins/",
      ".obsidian/plugins/dataview/",
      ".obsidian/plugins/dataview/main.js",
      ".obsidian/plugins/remotely-save/",
      ".obsidian/plugins/remotely-save/data.json",
      ".obsidian/themes/",
      ".obsidian/themes/Minimal/theme.css",
      ".obsidian/snippets-backup/",
      ".obsidian/snippets-backup/old.css",
    ]) {
      assert.equal(
        ignoreModeSkipped.has(skipped),
        true,
        `Expected ${skipped} to be skipped in snippets-only ignorePaths mode`
      );
    }

    // 2. Combined snippets + bookmarks.json ignorePaths regex
    const ignoreExceptSnippetsAndBookmarksRegex = [
      "^\\.obsidian/(?!(?:snippets(?:/|$)|bookmarks\\.json$)).+",
    ];
    const withBookmarksMap = Object.fromEntries(
      candidatePaths.map((k) => [
        k,
        checkIsSkipItemOrNotByName(
          k,
          /* syncConfigDir */ true,
          /* syncBookmarks */ true,
          /* syncUnderscoreItems */ false,
          ".obsidian",
          ignoreExceptSnippetsAndBookmarksRegex,
          []
        ),
      ])
    );
    const withBookmarksSkipped = new Set(getSkipItemsByList(withBookmarksMap));
    assert.equal(withBookmarksSkipped.has(".obsidian/bookmarks.json"), false);
    assert.equal(
      withBookmarksSkipped.has(".obsidian/snippets/callout.css"),
      false
    );
    assert.equal(withBookmarksSkipped.has(".obsidian/app.json"), true);
    assert.equal(
      withBookmarksSkipped.has(".obsidian/plugins/dataview/main.js"),
      true
    );

    // 3. Alternative onlyAllowPaths regex: allow non-.obsidian vault items + .obsidian/snippets/**
    const allowModeMap = Object.fromEntries(
      candidatePaths.map((k) => [
        k,
        checkIsSkipItemOrNotByName(
          k,
          /* syncConfigDir */ true,
          /* syncBookmarks */ false,
          /* syncUnderscoreItems */ false,
          ".obsidian",
          [],
          ["^(?!\\.obsidian/)", "^\\.obsidian/snippets(?:/|$)"]
        ),
      ])
    );
    const allowModeSkipped = new Set(getSkipItemsByList(allowModeMap));
    for (const kept of [
      "Notes/",
      "Notes/daily.md",
      ".obsidian/",
      ".obsidian/snippets/",
      ".obsidian/snippets/callout.css",
      ".obsidian/snippets/ipad/",
      ".obsidian/snippets/ipad/layout.css",
    ]) {
      assert.equal(
        allowModeSkipped.has(kept),
        false,
        `Expected ${kept} NOT to be skipped in snippets onlyAllowPaths mode`
      );
    }
    for (const skipped of [
      ".git/",
      ".git/config",
      ".obsidian/app.json",
      ".obsidian/bookmarks.json",
      ".obsidian/plugins/",
      ".obsidian/plugins/dataview/main.js",
      ".obsidian/themes/Minimal/theme.css",
      ".obsidian/snippets-backup/",
      ".obsidian/snippets-backup/old.css",
    ]) {
      assert.equal(
        allowModeSkipped.has(skipped),
        true,
        `Expected ${skipped} to be skipped in snippets onlyAllowPaths mode`
      );
    }
  });
});

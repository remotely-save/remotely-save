import type { ListedFiles, Vault } from "obsidian";
import type { Entity } from "./baseTypes";

import { Queue } from "@fyears/tsqueue";
import chunk from "lodash/chunk";
import flatten from "lodash/flatten";
import { getXRegExp } from "./lazyXRegExp";
import {
  isSpecialFolderNameToSkip,
  resolveAdapterPath,
  statFix,
} from "./misc";

const isPluginDirItself = (x: string, pluginId: string) => {
  return (
    x === pluginId ||
    x === `${pluginId}/` ||
    x.endsWith(`/${pluginId}`) ||
    x.endsWith(`/${pluginId}/`)
  );
};

const isLikelyPluginSubFiles = (x: string) => {
  const reqFiles = [
    "data.json",
    "main.js",
    "manifest.json",
    ".gitignore",
    "styles.css",
  ];
  for (const iterator of reqFiles) {
    if (x === iterator || x.endsWith(`/${iterator}`)) {
      return true;
    }
  }
  return false;
};

export const listFilesInObsFolder = async (
  configDir: string,
  vault: Vault,
  pluginId: string,
  bookmarksOnly: boolean
): Promise<Entity[]> => {
  const q = new Queue([configDir]);
  const CHUNK_SIZE = 10;
  let contents: Entity[] = [];

  let iterRound = 0;

  while (q.length > 0) {
    const itemsToFetch: string[] = [];
    while (q.length > 0) {
      itemsToFetch.push(q.pop()!);
    }

    const itemsToFetchChunks = chunk(itemsToFetch, CHUNK_SIZE);
    for (const singleChunk of itemsToFetchChunks) {
      const r = singleChunk.map(async (x) => {
        const resolvedX = await resolveAdapterPath(vault, x);
        const statRes = await statFix(vault, resolvedX);

        if (statRes === undefined || statRes === null) {
          throw Error("something goes wrong while listing hidden folder");
        }
        const isFolder = statRes.type === "folder";
        let children: ListedFiles | undefined = undefined;
        if (isFolder) {
          children = await vault.adapter.list(resolvedX);
        }

        if (
          !isFolder &&
          (statRes.mtime === undefined ||
            statRes.mtime === null ||
            statRes.mtime === 0)
        ) {
          throw Error(
            `File in Obsidian ${configDir} has last modified time 0: ${x}, don't know how to deal with it.`
          );
        }

        const canonicalX = x.normalize("NFC");
        const canonicalKey = isFolder ? `${canonicalX}/` : canonicalX;

        return {
          itself: {
            key: canonicalKey, // local always unencrypted, canonical NFC
            keyRaw: canonicalKey,
            mtimeCli: statRes.mtime,
            mtimeSvr: statRes.mtime,
            size: statRes.size, // local always unencrypted
            sizeRaw: statRes.size,
          },
          children: children,
        };
      });
      const r2 = flatten(await Promise.all(r));

      for (const iter of r2) {
        contents.push(iter.itself);
        const isInsideSelfPlugin = isPluginDirItself(iter.itself.key, pluginId);
        if (iter.children !== undefined) {
          for (const iter2 of iter.children.folders) {
            if (
              isSpecialFolderNameToSkip(iter2, ["workspace", "workspace.json"])
            ) {
              continue;
            }
            if (isInsideSelfPlugin && !isLikelyPluginSubFiles(iter2)) {
              // special treatment for remotely-save folder
              continue;
            }
            q.push(iter2);
          }
          for (const iter2 of iter.children.files) {
            if (
              isSpecialFolderNameToSkip(iter2, ["workspace", "workspace.json"])
            ) {
              continue;
            }
            if (isInsideSelfPlugin && !isLikelyPluginSubFiles(iter2)) {
              // special treatment for remotely-save folder
              continue;
            }
            q.push(iter2);
          }
        }
      }
    }

    if (bookmarksOnly && iterRound > 1) {
      // list until bookmarks.json is found or next level is arrived.
      break;
    }

    iterRound += 1;
  }

  // console.debug(`contents in obs config: ${JSON.stringify(contents)}`);

  if (bookmarksOnly) {
    contents = contents.filter(
      (e) =>
        e.key === `${configDir}/` || e.key === `${configDir}/bookmarks.json`
    );
  }

  return contents;
};

const NON_HIDDEN_ALLOW_PROBE = "__rs_non_hidden_probe_9f3a__/file.txt";

export const isDotSegmentTargetedByAllowList = (
  dotSegment: string,
  onlyAllowPaths: readonly string[]
): boolean => {
  const bareName = dotSegment.replace(/^\.+/, "");
  if (bareName === "") {
    return false;
  }
  const xre = getXRegExp();
  for (const raw of onlyAllowPaths) {
    const pattern = raw.trim();
    if (pattern === "") {
      continue;
    }
    const compiled = xre(pattern, "A");
    if (compiled.test(NON_HIDDEN_ALLOW_PROBE)) {
      // Reject generic catch-alls like `.*` so they never expose hidden dot-files (#1134)
      continue;
    }
    if (
      compiled.test(dotSegment) ||
      compiled.test(`${dotSegment}/`) ||
      pattern.includes(bareName)
    ) {
      return true;
    }
  }
  return false;
};

/**
 * Discover local hidden dot-files and dot-folders (e.g. `.claude/...`) on disk when
 * explicitly targeted by `onlyAllowPaths`, since Obsidian's `vault.getAllLoadedFiles()`
 * omits dot-prefixed entries (#1134).
 */
export const listAllowedHiddenPathsInVault = async (
  vault: Vault,
  configDir: string,
  onlyAllowPaths: readonly string[]
): Promise<Entity[]> => {
  const activePatterns = (onlyAllowPaths ?? [])
    .map((p) => p.trim())
    .filter((p) => p !== "");
  if (activePatterns.length === 0) {
    return [];
  }

  const candidateSearchDirs = new Set<string>([""]);
  for (const p of activePatterns) {
    // Also inspect explicit literal non-hidden parent prefixes before `/.` (e.g. `Projects/\.claude`)
    const idx = p.search(/\/\\?\./);
    if (idx > 0) {
      const literalPrefix = p
        .slice(0, idx)
        .replace(/^\^+/, "")
        .replace(/\\(.)/g, "$1")
        .replace(/^\/+|\/+$/g, "");
      if (
        literalPrefix !== "" &&
        !/[*?+()[\]{}|^$]/.test(literalPrefix) &&
        !literalPrefix.startsWith(".")
      ) {
        candidateSearchDirs.add(literalPrefix);
      }
    }
  }

  const rootSeeds: string[] = [];
  for (const dir of candidateSearchDirs) {
    try {
      const resolvedDir =
        dir === "" ? "" : await resolveAdapterPath(vault, dir);
      if (dir !== "" && !(await vault.adapter.exists(resolvedDir))) {
        continue;
      }
      const listed = await vault.adapter.list(resolvedDir);
      for (const childPath of [...listed.folders, ...listed.files]) {
        const cleanChild = childPath.replace(/^\/+|\/+$/g, "");
        const baseName = cleanChild.split("/").pop() ?? "";
        if (!baseName.startsWith(".")) {
          continue;
        }
        if (
          cleanChild === configDir ||
          cleanChild.startsWith(`${configDir}/`) ||
          baseName === ".trash" ||
          cleanChild === ".trash" ||
          cleanChild.startsWith(".trash/") ||
          isSpecialFolderNameToSkip(cleanChild, [])
        ) {
          continue;
        }
        if (isDotSegmentTargetedByAllowList(baseName, activePatterns)) {
          rootSeeds.push(cleanChild);
        }
      }
    } catch {
      // ignore missing optional prefix dirs
    }
  }

  if (rootSeeds.length === 0) {
    return [];
  }

  const q = new Queue(rootSeeds);
  const results: Entity[] = [];
  const visited = new Set<string>();

  while (q.length > 0) {
    const relPath = q.pop()!;
    const normCheck = relPath.replace(/\/+$/, "").normalize("NFC");
    if (visited.has(normCheck)) {
      continue;
    }
    visited.add(normCheck);

    if (
      normCheck === configDir ||
      normCheck.startsWith(`${configDir}/`) ||
      normCheck === ".trash" ||
      normCheck.startsWith(".trash/") ||
      isSpecialFolderNameToSkip(normCheck, [])
    ) {
      continue;
    }

    const resolved = await resolveAdapterPath(vault, relPath);
    let statRes: Awaited<ReturnType<typeof statFix>>;
    try {
      statRes = await statFix(vault, resolved);
    } catch {
      continue;
    }
    if (!statRes) {
      continue;
    }

    const isFolder = statRes.type === "folder";
    const canonicalKey = isFolder ? `${normCheck}/` : normCheck;
    const mtimeVal =
      (statRes.mtime && statRes.mtime > 0 ? statRes.mtime : statRes.ctime) ||
      Date.now();

    results.push({
      key: canonicalKey,
      keyRaw: canonicalKey,
      mtimeCli: isFolder ? undefined : mtimeVal,
      mtimeSvr: isFolder ? undefined : mtimeVal,
      size: isFolder ? 0 : statRes.size,
      sizeRaw: isFolder ? 0 : statRes.size,
    });

    if (isFolder) {
      const children = await vault.adapter.list(resolved);
      for (const f of children.folders) {
        if (!isSpecialFolderNameToSkip(f, [])) {
          q.push(f);
        }
      }
      for (const f of children.files) {
        if (!isSpecialFolderNameToSkip(f, [])) {
          q.push(f);
        }
      }
    }
  }

  return results;
};

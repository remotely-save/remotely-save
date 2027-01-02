import { nanoid } from "nanoid";
import {
  type CheckConnectCallbackFunc,
  DEFAULT_DEBUG_FOLDER,
  type Entity,
} from "./baseTypes";
import {
  DEFAULT_STREAM_CHUNK_SIZE,
  FakeFs,
  rechunkAsyncIterable,
} from "./fsAll";

import {
  type FileManager,
  Platform,
  TFile,
  TFolder,
  type Vault,
} from "obsidian";
import {
  bufferToArrayBuffer,
  mkdirpInVault,
  resolveAdapterPath,
  resolveWriteAdapterPath,
  statFix,
  unixTimeToStr,
} from "./misc";
import {
  listAllowedHiddenPathsInVault,
  listFilesInObsFolder,
} from "./obsFolderLister";
import type { Profiler } from "./profiler";

export class FakeFsLocal extends FakeFs {
  vault: Vault;
  syncConfigDir: boolean;
  syncBookmarks: boolean;
  configDir: string;
  pluginID: string;
  profiler: Profiler | undefined;
  deleteToWhere: "obsidian" | "system";
  fileManager?: FileManager;
  isMobile: boolean;
  onlyAllowPaths: string[];
  restrictInvalidPathChars: boolean;
  kind: "local";
  constructor(
    vault: Vault,
    syncConfigDir: boolean,
    syncBookmarks: boolean,
    configDir: string,
    pluginID: string,
    profiler: Profiler | undefined,
    deleteToWhere: "obsidian" | "system",
    fileManager?: FileManager,
    isMobile = false,
    onlyAllowPaths: string[] = [],
    restrictInvalidPathChars?: boolean
  ) {
    super();

    this.vault = vault;
    this.syncConfigDir = syncConfigDir;
    this.syncBookmarks = syncBookmarks;
    this.configDir = configDir;
    this.pluginID = pluginID;
    this.profiler = profiler;
    this.deleteToWhere = deleteToWhere;
    this.fileManager = fileManager;
    this.isMobile = isMobile;
    this.onlyAllowPaths = onlyAllowPaths;
    this.restrictInvalidPathChars =
      restrictInvalidPathChars ??
      Boolean(
        (Platform as { isWin?: boolean; isAndroid?: boolean }).isWin ||
          (Platform as { isWin?: boolean; isAndroid?: boolean }).isAndroid ||
          (Platform as { isAndroidApp?: boolean }).isAndroidApp
      );
    this.kind = "local";
  }

  async walk(): Promise<Entity[]> {
    this.profiler?.addIndent();
    this.profiler?.insert("enter walk for local");
    const local: Entity[] = [];

    const localTAbstractFiles = this.vault.getAllLoadedFiles();
    this.profiler?.insert("finish getting walk for local");
    for (const entry of localTAbstractFiles) {
      let r: Entity | undefined = undefined;
      let key = entry.path.normalize("NFC");
      if (key.startsWith("/")) {
        // why?
        // just remove leading slash /
        key = key.slice(1);
      }

      if (entry.path === "/" || entry.path === "") {
        // ignore
        continue;
      } else if (entry instanceof TFile) {
        let mtimeLocal: number | undefined = entry.stat.mtime;
        if (mtimeLocal <= 0) {
          mtimeLocal = entry.stat.ctime;
        }
        if (mtimeLocal === 0) {
          mtimeLocal = undefined;
        }
        if (mtimeLocal === undefined) {
          throw Error(
            `Your file has last modified time 0: ${key}, don't know how to deal with it`
          );
        }
        r = {
          key: key, // local always unencrypted
          keyRaw: key,
          mtimeCli: mtimeLocal,
          mtimeSvr: mtimeLocal,
          size: entry.stat.size, // local always unencrypted
          sizeRaw: entry.stat.size,
        };
      } else if (entry instanceof TFolder) {
        key = `${key}/`;
        r = {
          key: key,
          keyRaw: key,
          size: 0,
          sizeRaw: 0,
        };
      } else {
        throw Error(`unexpected ${entry}`);
      }

      if (r.keyRaw.startsWith(DEFAULT_DEBUG_FOLDER)) {
        // skip listing the debug folder,
        // which should always not involved in sync
        // continue;
      } else {
        local.push(r);
      }
    }

    this.profiler?.insert("finish transforming walk for local");

    if (this.syncConfigDir || this.syncBookmarks) {
      this.profiler?.insert("into syncConfigDir or syncBookmarks");
      const bookmarksOnly = !this.syncConfigDir;
      const syncFiles = await listFilesInObsFolder(
        this.configDir,
        this.vault,
        this.pluginID,
        bookmarksOnly
      );
      // console.debug(`syncFiles in obs: ${JSON.stringify(syncFiles, null, 2)}`);
      for (const f of syncFiles) {
        local.push(f);
      }
      this.profiler?.insert("finish syncConfigDir");
    }

    if (
      this.onlyAllowPaths !== undefined &&
      this.onlyAllowPaths.some((p) => p.trim() !== "")
    ) {
      const seenKeys = new Set(local.map((e) => e.key ?? e.keyRaw));
      const allowedHidden = await listAllowedHiddenPathsInVault(
        this.vault,
        this.configDir,
        this.onlyAllowPaths
      );
      for (const f of allowedHidden) {
        const k = f.key ?? f.keyRaw;
        if (!seenKeys.has(k)) {
          seenKeys.add(k);
          local.push(f);
        }
      }
    }

    this.profiler?.insert("finish walk for local");
    this.profiler?.removeIndent();
    return local;
  }

  async walkPartial(): Promise<Entity[]> {
    return await this.walk();
  }

  async stat(key: string): Promise<Entity> {
    const cleanKey = key.replace(/\/+$/, "");
    const statRes = await statFix(this.vault, cleanKey);
    if (statRes === undefined || statRes === null) {
      throw Error(`${key} does not exist! cannot stat for local`);
    }
    const isFolder = statRes.type === "folder";
    const canonicalBase = cleanKey.normalize("NFC");
    const canonicalKey = isFolder ? `${canonicalBase}/` : canonicalBase;
    return {
      key: canonicalKey, // local always unencrypted
      keyRaw: canonicalKey,
      ctimeCli: statRes.ctime,
      mtimeCli: statRes.mtime,
      mtimeSvr: statRes.mtime,
      ctimeCliFmt: unixTimeToStr(statRes.ctime),
      mtimeCliFmt: unixTimeToStr(statRes.mtime),
      mtimeSvrFmt: unixTimeToStr(statRes.mtime),
      size: statRes.size, // local always unencrypted
      sizeRaw: statRes.size,
    };
  }

  async mkdir(key: string, mtime?: number, ctime?: number): Promise<Entity> {
    // console.debug(`mkdir: ${key}`);
    const canonicalFolder = `${key.replace(/\/+$/, "").normalize("NFC")}/`;
    await mkdirpInVault(canonicalFolder, this.vault);
    return await this.stat(canonicalFolder);
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    const targetPath = await resolveWriteAdapterPath(this.vault, key);
    await mkdirpInVault(targetPath, this.vault);
    await this.vault.adapter.writeBinary(targetPath, content, {
      mtime: mtime,
      ctime: ctime,
    });
    return await this.stat(key.normalize("NFC"));
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    const resolvedPath = await resolveAdapterPath(this.vault, key);
    return await this.vault.adapter.readBinary(resolvedPath);
  }

  override supportsChunkedRead(): boolean {
    return (
      typeof this.vault.adapter.getResourcePath === "function" &&
      typeof fetch === "function"
    );
  }

  override supportsChunkedWrite(): boolean {
    return typeof this.vault.adapter.appendBinary === "function";
  }

  override async *readFileChunks(
    key: string,
    totalSize: number,
    chunkSize: number = DEFAULT_STREAM_CHUNK_SIZE
  ): AsyncGenerator<Uint8Array> {
    if (totalSize === 0) {
      return;
    }
    const resolvedKey = await resolveAdapterPath(this.vault, key);
    const resourceUrl = this.vault.adapter.getResourcePath(resolvedKey);
    const resp = await fetch(resourceUrl);
    if (!resp.ok) {
      throw new Error(
        `Failed to stream local file ${key}: HTTP ${resp.status}`
      );
    }

    let emittedBytes = 0;
    if (resp.body !== null && typeof resp.body.getReader === "function") {
      const reader = resp.body.getReader();
      const rawReaderGen = async function* (): AsyncGenerator<Uint8Array> {
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            if (value !== undefined && value.byteLength > 0) {
              yield value;
            }
          }
        } finally {
          reader.releaseLock();
        }
      };

      for await (const chunk of rechunkAsyncIterable(
        rawReaderGen(),
        chunkSize
      )) {
        emittedBytes += chunk.byteLength;
        yield chunk;
      }
    } else {
      const fullAb = await resp.arrayBuffer();
      const fullArr = new Uint8Array(fullAb);
      for (let offset = 0; offset < fullArr.byteLength; offset += chunkSize) {
        const slice = fullArr.subarray(
          offset,
          Math.min(offset + chunkSize, fullArr.byteLength)
        );
        emittedBytes += slice.byteLength;
        yield slice;
      }
    }

    if (emittedBytes !== totalSize) {
      throw new Error(
        `Local streamed byte count mismatch for ${key}: expected ${totalSize}, got ${emittedBytes}`
      );
    }
  }

  override async writeFileStream(
    key: string,
    chunks: AsyncIterable<Uint8Array>,
    totalSize: number,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    const targetKey = await resolveWriteAdapterPath(this.vault, key);
    await mkdirpInVault(targetKey, this.vault);
    const tempDir = ".trash";
    if (!(await this.vault.adapter.exists(tempDir))) {
      await this.vault.adapter.mkdir(tempDir);
    }
    const tempPath = `${tempDir}/.rs-part-${nanoid()}`;

    const removeTempBestEffort = async () => {
      try {
        if (await this.vault.adapter.exists(tempPath)) {
          if (typeof this.vault.adapter.remove === "function") {
            await this.vault.adapter.remove(tempPath);
          } else {
            await this.vault.adapter.trashLocal(tempPath);
          }
        }
      } catch {
        // ignore cleanup error
      }
    };

    try {
      let writtenBytes = 0;
      let chunkIdx = 0;
      for await (const chunk of chunks) {
        if (chunk.byteLength === 0) {
          continue;
        }
        const ab = bufferToArrayBuffer(chunk);
        if (chunkIdx === 0) {
          await this.vault.adapter.writeBinary(tempPath, ab, {
            mtime,
            ctime,
          });
        } else {
          await this.vault.adapter.appendBinary(tempPath, ab, {
            mtime,
            ctime,
          });
        }
        writtenBytes += chunk.byteLength;
        chunkIdx += 1;
      }

      if (chunkIdx === 0) {
        await this.vault.adapter.writeBinary(tempPath, new ArrayBuffer(0), {
          mtime,
          ctime,
        });
      }

      if (writtenBytes !== totalSize) {
        throw new Error(
          `Streamed download size mismatch for ${key}: expected ${totalSize}, got ${writtenBytes}`
        );
      }

      if (await this.vault.adapter.exists(targetKey)) {
        if (typeof this.vault.adapter.remove === "function") {
          await this.vault.adapter.remove(targetKey);
        } else {
          await this.vault.adapter.trashLocal(targetKey);
        }
      }
      await this.vault.adapter.rename(tempPath, targetKey);
      return await this.stat(key.normalize("NFC"));
    } catch (err) {
      await removeTempBestEffort();
      throw err;
    }
  }

  async rename(key1: string, key2: string): Promise<void> {
    const resolvedSrc = await resolveAdapterPath(this.vault, key1);
    const resolvedDst = await resolveWriteAdapterPath(this.vault, key2);
    return await this.vault.adapter.rename(resolvedSrc, resolvedDst);
  }

  async appendFile(
    key: string,
    chunk: ArrayBuffer,
    mtime?: number,
    ctime?: number
  ): Promise<void> {
    const targetKey = await resolveWriteAdapterPath(this.vault, key);
    if (typeof this.vault.adapter.appendBinary === "function") {
      await this.vault.adapter.appendBinary(targetKey, chunk, {
        mtime,
        ctime,
      });
    } else {
      const existing = (await this.vault.adapter.exists(targetKey))
        ? await this.vault.adapter.readBinary(targetKey)
        : new ArrayBuffer(0);
      const merged = new Uint8Array(existing.byteLength + chunk.byteLength);
      merged.set(new Uint8Array(existing), 0);
      merged.set(new Uint8Array(chunk), existing.byteLength);
      await this.vault.adapter.writeBinary(targetKey, merged.buffer, {
        mtime,
        ctime,
      });
    }
  }

  async rm(key: string): Promise<void> {
    const cleanPath = key.replace(/\/+$/, "");
    const resolvedKey = await resolveAdapterPath(this.vault, key);
    const abstractFile =
      cleanPath !== "" ? this.vault.getAbstractFileByPath(cleanPath) : null;
    if (this.deleteToWhere === "obsidian") {
      await this.vault.adapter.trashLocal(resolvedKey);
    } else {
      // "system" — try OS trash first, then Obsidian FileManager.trashFile (@since 1.6.6), then .trash fallback
      if (!(await this.vault.adapter.trashSystem(resolvedKey))) {
        if (
          abstractFile !== null &&
          typeof this.fileManager?.trashFile === "function"
        ) {
          await this.fileManager.trashFile(abstractFile);
        }
        if (await this.vault.adapter.exists(resolvedKey)) {
          await this.vault.adapter.trashLocal(resolvedKey);
        }
      }
    }
  }
  async checkConnect(
    _callbackFunc?: CheckConnectCallbackFunc
  ): Promise<boolean> {
    return true;
  }

  async getUserDisplayName(): Promise<string> {
    throw new Error("Method not implemented.");
  }

  async revokeAuth(): Promise<void> {
    throw new Error("Method not implemented.");
  }

  allowEmptyFile(): boolean {
    return true;
  }
}

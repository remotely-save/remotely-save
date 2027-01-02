import fs from "fs";
import http from "http";
import https from "https";
import Module from "module";
import path from "path";
import { Readable } from "stream";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const nodeBufferMod = require("buffer");
if (!nodeBufferMod.SlowBuffer) {
  nodeBufferMod.SlowBuffer = nodeBufferMod.Buffer;
}
const moment = require("moment");

if (typeof globalThis.window === "undefined") {
  globalThis.window = globalThis;
}
if (typeof globalThis.self === "undefined") {
  globalThis.self = globalThis;
}
globalThis.window.moment = moment;
const lsStore = new Map();
Object.defineProperty(globalThis.window, "localStorage", {
  configurable: true,
  value: {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => lsStore.set(k, String(v)),
    removeItem: (k) => lsStore.delete(k),
    clear: () => lsStore.clear(),
  },
});

// Global defaults used by DefinePlugin in bundled builds
for (const key of [
  "DEFAULT_DROPBOX_APP_KEY",
  "DEFAULT_ONEDRIVE_CLIENT_ID",
  "DEFAULT_ONEDRIVE_AUTHORITY",
  "DEFAULT_REMOTELYSAVE_WEBSITE",
  "DEFAULT_REMOTELYSAVE_CLIENT_ID",
  "DEFAULT_GOOGLEDRIVE_CLIENT_ID",
  "DEFAULT_GOOGLEDRIVE_CLIENT_SECRET",
  "DEFAULT_BOX_CLIENT_ID",
  "DEFAULT_BOX_CLIENT_SECRET",
  "DEFAULT_PCLOUD_CLIENT_ID",
  "DEFAULT_PCLOUD_CLIENT_SECRET",
  "DEFAULT_YANDEXDISK_CLIENT_ID",
  "DEFAULT_YANDEXDISK_CLIENT_SECRET",
  "DEFAULT_KOOFR_CLIENT_ID",
  "DEFAULT_KOOFR_CLIENT_SECRET",
]) {
  if (!(key in globalThis)) {
    globalThis[key] = "test-placeholder";
  }
}

export const recordedObsidianRequests = [];
let urlRewrites = new Map();

export function setObsidianUrlRewrites(entries) {
  urlRewrites = new Map(entries);
}

export function clearRecordedObsidianRequests() {
  recordedObsidianRequests.length = 0;
}

function rewriteUrl(rawUrl) {
  const str = String(rawUrl);
  for (const [prefix, target] of urlRewrites.entries()) {
    if (str.startsWith(prefix)) {
      return target + str.slice(prefix.length);
    }
  }
  return str;
}

const localVaultResourceResolvers = new Map();
let localVaultSeq = 0;

const origFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (typeof input === "string" || input instanceof URL) {
    const rawStr = String(input);
    for (const [prefix, resolver] of localVaultResourceResolvers.entries()) {
      if (rawStr.startsWith(prefix)) {
        const rel = decodeURIComponent(rawStr.slice(prefix.length));
        const diskPath = resolver(rel);
        if (!fs.existsSync(diskPath)) {
          return new Response("Not Found", { status: 404 });
        }
        const nodeStream = fs.createReadStream(diskPath, {
          highWaterMark: 64 * 1024,
        });
        return new Response(Readable.toWeb(nodeStream), { status: 200 });
      }
    }
    return origFetch(rewriteUrl(rawStr), init);
  }
  return origFetch(input, init);
};

export class TAbstractFile {
  constructor(vault, relPath) {
    this.vault = vault;
    this.path = relPath;
    this.name = path.posix.basename(relPath);
    this.parent = null;
  }
}

export class TFile extends TAbstractFile {
  constructor(vault, relPath, stat) {
    super(vault, relPath);
    const ext = path.posix.extname(relPath);
    this.extension = ext.startsWith(".") ? ext.slice(1) : ext;
    this.basename = ext ? this.name.slice(0, -ext.length) : this.name;
    this.stat = stat;
  }
}

export class TFolder extends TAbstractFile {
  constructor(vault, relPath) {
    super(vault, relPath);
    this.children = [];
  }
  isRoot() {
    return this.path === "" || this.path === "/";
  }
}

export const Platform = {
  isDesktop: true,
  isDesktopApp: true,
  isMobile: false,
  isMobileApp: false,
  isIosApp: false,
  isAndroidApp: false,
  isPhone: false,
  isTablet: false,
  isMacOS: false,
  isWin: false,
  isLinux: true,
  isSafari: false,
};

/**
 * High-fidelity simulation of Obsidian's Electron SimpleURLLoader / Capacitor native requestUrl().
 * Enforces strict header, throw, and lazy JSON parsing rules.
 */
export async function requestUrl(rawParam) {
  const param = typeof rawParam === "string" ? { url: rawParam } : rawParam;
  const method = (param.method || "GET").toUpperCase();
  const headers = {};
  if (param.headers) {
    for (const [k, v] of Object.entries(param.headers)) {
      if (v !== undefined) {
        headers[k] = String(v);
      }
    }
  }

  const lowerContentTypeHeader = Object.entries(headers).find(
    ([k]) => k.toLowerCase() === "content-type"
  )?.[1];
  const effectiveContentType = param.contentType ?? lowerContentTypeHeader;

  // Rule 1: Body-less GET / HEAD must NOT carry Content-Type (#1143 / Electron SimpleURLLoader)
  if (
    (method === "GET" || method === "HEAD") &&
    param.body === undefined &&
    effectiveContentType !== undefined
  ) {
    throw new Error(
      `Strict requestUrl contract violation: body-less ${method} ${param.url} sent Content-Type="${effectiveContentType}"`
    );
  }

  // Rule 2: Multi-valued Content-Type without multipart boundary is illegal (#1110)
  if (
    effectiveContentType &&
    effectiveContentType.includes(",") &&
    !effectiveContentType.toLowerCase().includes("boundary=")
  ) {
    throw new Error(
      `Strict requestUrl contract violation: multi-valued Content-Type="${effectiveContentType}" on ${method} ${param.url}`
    );
  }

  if (param.contentType && !lowerContentTypeHeader) {
    headers["Content-Type"] = param.contentType;
  }

  const finalUrl = rewriteUrl(param.url);
  recordedObsidianRequests.push({
    method,
    originalUrl: param.url,
    finalUrl,
    headers: { ...headers },
    throwFlag: param.throw,
  });

  let bodyBuf;
  if (param.body !== undefined && param.body !== null) {
    if (typeof param.body === "string") {
      bodyBuf = Buffer.from(param.body, "utf8");
    } else if (param.body instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(param.body);
    } else if (ArrayBuffer.isView(param.body)) {
      bodyBuf = Buffer.from(
        param.body.buffer,
        param.body.byteOffset,
        param.body.byteLength
      );
    } else {
      bodyBuf = Buffer.from(String(param.body));
    }
    headers["Content-Length"] = String(bodyBuf.byteLength);
  }

  const parsed = new URL(finalUrl);
  const transport = parsed.protocol === "https:" ? https : http;

  const rawResp = await new Promise((resolve, reject) => {
    const req = transport.request(
      parsed,
      {
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          const outHeaders = {};
          for (const [hk, hv] of Object.entries(res.headers)) {
            if (Array.isArray(hv)) {
              outHeaders[hk] = hv.join(", ");
            } else if (hv !== undefined) {
              outHeaders[hk] = hv;
            }
          }
          resolve({
            status: res.statusCode || 200,
            headers: outHeaders,
            buffer: buf,
          });
        });
      }
    );
    req.on("error", reject);
    if (bodyBuf && bodyBuf.byteLength > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });

  const ab = rawResp.buffer.buffer.slice(
    rawResp.buffer.byteOffset,
    rawResp.buffer.byteOffset + rawResp.buffer.byteLength
  );
  const text = rawResp.buffer.toString("utf8");

  // Rule 3: Obsidian throws by default when status >= 400 unless throw === false
  if (rawResp.status >= 400 && param.throw !== false) {
    const err = new Error(`Request failed, status ${rawResp.status}`);
    err.status = rawResp.status;
    err.headers = rawResp.headers;
    err.text = text;
    err.arrayBuffer = ab;
    throw err;
  }

  return {
    status: rawResp.status,
    headers: rawResp.headers,
    arrayBuffer: ab,
    text,
    get json() {
      return JSON.parse(text);
    },
  };
}

class MockComponent {
  registerEvent() {}
  registerDomEvent() {}
  registerInterval(id) {
    return id;
  }
  addChild(c) {
    return c;
  }
}

export class Plugin extends MockComponent {
  constructor(app, manifest) {
    super();
    this.app = app;
    this.manifest = manifest;
  }
  addRibbonIcon() {
    return { setAttribute() {}, addClass() {}, removeClass() {} };
  }
  addStatusBarItem() {
    return { setText() {}, empty() {}, createEl() {} };
  }
  addCommand(cmd) {
    return cmd;
  }
  addSettingTab() {}
  registerObsidianProtocolHandler() {}
  async loadData() {
    return {};
  }
  async saveData() {}
}

export class PluginSettingTab {
  constructor(app, plugin) {
    this.app = app;
    this.plugin = plugin;
    this.containerEl = {
      empty() {},
      createEl() {},
      createDiv() {},
      classList: { add() {}, remove() {} },
      style: { setProperty() {}, removeProperty() {} },
    };
  }
  hide() {}
}

export class Modal {
  constructor(app) {
    this.app = app;
    this.modalEl = {
      classList: { add() {}, remove() {} },
    };
    this.contentEl = {
      empty() {},
      createEl() {},
      createDiv() {},
      addEventListener() {},
      classList: { add() {}, remove() {} },
    };
  }
  open() {}
  close() {}
}

export class FuzzySuggestModal extends Modal {}
export class SuggestModal extends Modal {}

export class Setting {
  constructor() {}
  setName() {
    return this;
  }
  setDesc() {
    return this;
  }
  setClass() {
    return this;
  }
  setHeading() {
    return this;
  }
  addText(cb) {
    cb?.({
      inputEl: {},
      setPlaceholder() {
        return this;
      },
      setValue() {
        return this;
      },
      onChange() {
        return this;
      },
    });
    return this;
  }
  addTextArea(cb) {
    cb?.({
      inputEl: {},
      setPlaceholder() {
        return this;
      },
      setValue() {
        return this;
      },
      onChange() {
        return this;
      },
    });
    return this;
  }
  addToggle(cb) {
    cb?.({
      setValue() {
        return this;
      },
      onChange() {
        return this;
      },
    });
    return this;
  }
  addDropdown(cb) {
    cb?.({
      addOption() {
        return this;
      },
      addOptions() {
        return this;
      },
      setValue() {
        return this;
      },
      onChange() {
        return this;
      },
    });
    return this;
  }
  addButton(cb) {
    cb?.({
      setButtonText() {
        return this;
      },
      setCta() {
        return this;
      },
      setWarning() {
        return this;
      },
      onClick() {
        return this;
      },
    });
    return this;
  }
  addExtraButton(cb) {
    cb?.({
      setIcon() {
        return this;
      },
      setTooltip() {
        return this;
      },
      onClick() {
        return this;
      },
    });
    return this;
  }
}

export class Notice {
  constructor(msg) {
    this.message = msg;
  }
  hide() {}
}

export class Menu {
  addItem(cb) {
    cb?.({
      setTitle() {
        return this;
      },
      setIcon() {
        return this;
      },
      onClick() {
        return this;
      },
    });
    return this;
  }
}

export class Events {
  on() {
    return {};
  }
  off() {}
  trigger() {}
}

export class FileSystemAdapter {
  getBasePath() {
    return "/";
  }
}

export const obsidianMockModule = {
  Platform,
  requestUrl,
  request: async (param) => (await requestUrl(param)).text,
  requireApiVersion: () => true,
  addIcon: () => {},
  getLanguage: () => "en",
  moment,
  Events,
  FileSystemAdapter,
  TAbstractFile,
  TFile,
  TFolder,
  Plugin,
  PluginSettingTab,
  Modal,
  FuzzySuggestModal,
  SuggestModal,
  Setting,
  Notice,
  Menu,
  Component: MockComponent,
  normalizePath: (p) => p.replace(/\\/g, "/").replace(/\/+/g, "/"),
  setIcon: () => {},
  debounce: (fn) => fn,
  sanitizeHTMLToDom: (s) => s,
};

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "obsidian") {
    return obsidianMockModule;
  }
  if (typeof request === "string" && /\.worker(?:\.ts)?$/.test(request)) {
    const { Cipher: RCloneCipher } = require("@fyears/rclone-crypt");
    class MockInlineWorker {
      constructor() {
        this._cipher = new RCloneCipher("base64");
      }
      postMessage(data, transfer) {
        const port = Array.isArray(transfer) ? transfer[0] : undefined;
        if (!port || typeof port.postMessage !== "function") {
          return;
        }
        (async () => {
          try {
            const {
              action,
              dataKeyBuf,
              nameKeyBuf,
              nameTweakBuf,
              inputName,
              inputContent,
              nonceBuf,
            } = data || {};
            if (action === "prepare") {
              this._cipher.updateInternalKey(
                new Uint8Array(dataKeyBuf),
                new Uint8Array(nameKeyBuf),
                new Uint8Array(nameTweakBuf)
              );
              port.postMessage({ status: "ok" });
            } else if (action === "encryptName") {
              const outputName = await this._cipher.encryptFileName(inputName);
              port.postMessage({ status: "ok", outputName });
            } else if (action === "decryptName") {
              const outputName = await this._cipher.decryptFileName(inputName);
              port.postMessage({ status: "ok", outputName });
            } else if (action === "encryptContent") {
              const nonce =
                nonceBuf !== undefined ? new Uint8Array(nonceBuf) : undefined;
              const enc = await this._cipher.encryptData(
                new Uint8Array(inputContent),
                nonce
              );
              const out = enc.buffer.slice(
                enc.byteOffset,
                enc.byteOffset + enc.byteLength
              );
              port.postMessage({ status: "ok", outputContent: out });
            } else if (action === "decryptContent") {
              const dec = await this._cipher.decryptData(
                new Uint8Array(inputContent)
              );
              const out = dec.buffer.slice(
                dec.byteOffset,
                dec.byteOffset + dec.byteLength
              );
              port.postMessage({ status: "ok", outputContent: out });
            } else {
              port.postMessage({
                status: "error",
                error: `Unknown worker action=${action}`,
              });
            }
          } catch (error) {
            port.postMessage({ status: "error", error });
          }
        })();
      }
      terminate() {}
      addEventListener() {}
      removeEventListener() {}
    }
    return { __esModule: true, default: MockInlineWorker };
  }
  return origLoad.call(this, request, parent, isMain);
};

/**
 * Create a real disk-backed temporary Obsidian Vault + DataAdapter + FileManager for integration tests.
 */
export function createDiskBackedObsidianVault(rootDir, vaultName = "TestVault") {
  fs.mkdirSync(rootDir, { recursive: true });
  const trashedPaths = [];
  const adapterStats = {
    readBinaryCalls: 0,
    writeBinaryCalls: 0,
    appendBinaryCalls: 0,
    getResourcePathCalls: 0,
  };
  const resourcePrefix = `app://local-vault-${++localVaultSeq}/`;

  const toDiskPath = (rel) => {
    const clean = rel.replace(/^\/+/, "").replace(/\/+$/, "");
    return clean === "" ? rootDir : path.join(rootDir, clean);
  };
  localVaultResourceResolvers.set(resourcePrefix, toDiskPath);

  const applyTimes = (diskPath, options) => {
    if (options && (options.mtime || options.ctime)) {
      const mtimeSec = (options.mtime ?? Date.now()) / 1000;
      const atimeSec = (options.ctime ?? options.mtime ?? Date.now()) / 1000;
      try {
        fs.utimesSync(diskPath, atimeSec, mtimeSec);
      } catch {
        // ignore if unsupported
      }
    }
  };

  const adapter = {
    async exists(rel) {
      return fs.existsSync(toDiskPath(rel));
    },
    async stat(rel) {
      const dp = toDiskPath(rel);
      if (!fs.existsSync(dp)) {
        return null;
      }
      const st = fs.statSync(dp);
      return {
        type: st.isDirectory() ? "folder" : "file",
        ctime: Math.floor(st.birthtimeMs || st.ctimeMs),
        mtime: Math.floor(st.mtimeMs),
        size: st.isDirectory() ? 0 : st.size,
      };
    },
    async list(rel) {
      const dp = toDiskPath(rel);
      if (!fs.existsSync(dp)) {
        return { files: [], folders: [] };
      }
      const prefix = rel.replace(/^\/+/, "").replace(/\/+$/, "");
      const files = [];
      const folders = [];
      for (const entry of fs.readdirSync(dp, { withFileTypes: true })) {
        if (entry.name === ".trash") continue;
        const childRel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          folders.push(childRel);
        } else {
          files.push(childRel);
        }
      }
      return { files, folders };
    },
    async mkdir(rel) {
      fs.mkdirSync(toDiskPath(rel), { recursive: true });
    },
    getResourcePath(rel) {
      adapterStats.getResourcePathCalls += 1;
      const clean = rel.replace(/^\/+/, "");
      return `${resourcePrefix}${encodeURIComponent(clean)}`;
    },
    async readBinary(rel) {
      adapterStats.readBinaryCalls += 1;
      const buf = fs.readFileSync(toDiskPath(rel));
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    },
    async writeBinary(rel, content, options) {
      adapterStats.writeBinaryCalls += 1;
      const dp = toDiskPath(rel);
      fs.mkdirSync(path.dirname(dp), { recursive: true });
      fs.writeFileSync(dp, Buffer.from(content));
      applyTimes(dp, options);
    },
    async appendBinary(rel, chunk, options) {
      adapterStats.appendBinaryCalls += 1;
      const dp = toDiskPath(rel);
      fs.mkdirSync(path.dirname(dp), { recursive: true });
      fs.appendFileSync(dp, Buffer.from(chunk));
      applyTimes(dp, options);
    },
    async remove(rel) {
      const dp = toDiskPath(rel);
      fs.rmSync(dp, { recursive: true, force: true });
    },
    async rename(rel1, rel2) {
      const dp1 = toDiskPath(rel1);
      const dp2 = toDiskPath(rel2);
      fs.mkdirSync(path.dirname(dp2), { recursive: true });
      fs.renameSync(dp1, dp2);
    },
    async trashLocal(rel) {
      const clean = rel.replace(/^\/+/, "").replace(/\/+$/, "");
      trashedPaths.push(`local:${clean}`);
      const dp = toDiskPath(clean);
      if (fs.existsSync(dp)) {
        const trashDest = path.join(rootDir, ".trash", clean);
        fs.mkdirSync(path.dirname(trashDest), { recursive: true });
        fs.rmSync(trashDest, { recursive: true, force: true });
        fs.renameSync(dp, trashDest);
      }
    },
    async trashSystem(_rel) {
      // Simulate mobile / headless environment without OS recycle bin so FileManager.trashFile is exercised
      return false;
    },
  };

  const vault = {
    adapter,
    configDir: ".obsidian",
    getName() {
      return vaultName;
    },
    getAllLoadedFiles() {
      const results = [new TFolder(vault, "/")];
      const walkDisk = (dir, relPrefix) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === ".trash" || entry.name === ".obsidian") continue;
          const full = path.join(dir, entry.name);
          const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          const st = fs.statSync(full);
          if (entry.isDirectory()) {
            results.push(new TFolder(vault, rel));
            walkDisk(full, rel);
          } else {
            results.push(
              new TFile(vault, rel, {
                ctime: Math.floor(st.birthtimeMs || st.ctimeMs),
                mtime: Math.floor(st.mtimeMs),
                size: st.size,
              })
            );
          }
        }
      };
      walkDisk(rootDir, "");
      return results;
    },
    getAbstractFileByPath(rel) {
      const clean = rel.replace(/^\/+/, "").replace(/\/+$/, "");
      const dp = toDiskPath(clean);
      if (!fs.existsSync(dp)) return null;
      const st = fs.statSync(dp);
      if (st.isDirectory()) {
        return new TFolder(vault, clean);
      }
      return new TFile(vault, clean, {
        ctime: Math.floor(st.birthtimeMs || st.ctimeMs),
        mtime: Math.floor(st.mtimeMs),
        size: st.size,
      });
    },
  };

  const fileManager = {
    async trashFile(file) {
      trashedPaths.push(`fileManager:${file.path}`);
      await adapter.trashLocal(file.path);
    },
  };

  return { vault, fileManager, trashedPaths, toDiskPath, adapterStats };
}

/**
 * Create an in-memory InternalDBs implementation matching LocalForage + getitems/removeitems plugins.
 */
export function createInMemoryInternalDBs() {
  const makeTable = () => {
    const map = new Map();
    return {
      async getItem(key) {
        return map.has(key) ? structuredClone(map.get(key)) : null;
      },
      async setItem(key, val) {
        const cloned = structuredClone(val);
        map.set(key, cloned);
        return cloned;
      },
      async removeItem(key) {
        map.delete(key);
      },
      async clear() {
        map.clear();
      },
      async length() {
        return map.size;
      },
      async keys() {
        return [...map.keys()];
      },
      async iterate(iteratee) {
        let i = 1;
        for (const [k, v] of map.entries()) {
          const out = iteratee(structuredClone(v), k, i++);
          if (out !== undefined) return out;
        }
      },
      async getItems(keys) {
        const res = {};
        if (!keys) {
          for (const [k, v] of map.entries()) {
            res[k] = structuredClone(v);
          }
        } else {
          for (const k of keys) {
            if (map.has(k)) {
              res[k] = structuredClone(map.get(k));
            }
          }
        }
        return res;
      },
      async removeItems(keys) {
        for (const k of keys || []) {
          map.delete(k);
        }
      },
    };
  };

  return {
    versionTbl: makeTable(),
    syncPlansTbl: makeTable(),
    vaultRandomIDMappingTbl: makeTable(),
    loggerOutputTbl: makeTable(),
    simpleKVForMiscTbl: makeTable(),
    prevSyncRecordsTbl: makeTable(),
    profilerResultsTbl: makeTable(),
    fileContentHistoryTbl: makeTable(),
    fileHistoryTbl: makeTable(),
    syncMappingTbl: makeTable(),
  };
}

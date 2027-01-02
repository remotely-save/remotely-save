import { Buffer } from "buffer";
import { Queue } from "@fyears/tsqueue";
import { getReasonPhrase } from "http-status-codes/build/cjs/utils-functions";
import chunk from "lodash/chunk";
import cloneDeep from "lodash/cloneDeep";
import flatten from "lodash/flatten";
import { nanoid } from "nanoid";
import { Platform, type RequestUrlParam, requestUrl } from "obsidian";
import {
  AuthType,
  type BufferLike,
  type CreateDirectoryOptions,
  type FileStat,
  type ProgressEvent,
  type RequestOptionsWithState,
  type WebDAVClient,
  createClient,
  getPatcher,
} from "webdav/web";
import type {
  CheckConnectCallbackFunc,
  Entity,
  SaveConfigFunc,
  WebdavConfig,
} from "./baseTypes";
import { VALID_REQURL } from "./baseTypesObs";
import {
  DEFAULT_STREAM_CHUNK_SIZE,
  FakeFs,
  rechunkAsyncIterable,
} from "./fsAll";
import {
  bufferToArrayBuffer,
  delay,
  splitFileSizeToChunkRanges,
  withRetryOnStatusCodes,
} from "./misc";
import { isValidHttpHeaderName } from "./pathAndNetworkUtils";
import { chooseWebdavAddress } from "./webdavFallback";

export const WEBDAV_RETRYABLE_STATUS_CODES = [425, 429] as const;

const EXTRA_HTTP_REASON_PHRASES: Record<number, string> = {
  208: "Already Reported",
  226: "IM Used",
  425: "Too Early",
  508: "Loop Detected",
};

/**
 * Safely resolve an HTTP reason phrase without throwing on status codes
 * omitted from `http-status-codes` (such as RFC 8470 `425 Too Early` returned
 * by ownCloud Infinite Scale / OpenCloud during async post-processing, or
 * reverse-proxy codes like `520`/`522`/`524`).
 */
export function safeGetReasonPhrase(status: number): string {
  if (Object.prototype.hasOwnProperty.call(EXTRA_HTTP_REASON_PHRASES, status)) {
    return EXTRA_HTTP_REASON_PHRASES[status];
  }
  try {
    return getReasonPhrase(status);
  } catch {
    return "";
  }
}

/**
 * https://stackoverflow.com/questions/32850898/how-to-check-if-a-string-has-any-non-iso-8859-1-characters-with-javascript
 * @param str
 * @returns true if all code units are within ISO-8859-1 (U+0000..U+00FF), valid for Fetch `ResponseInit` ByteString headers
 */
function onlyLatin1(str: string): boolean {
  return !/[^\u0000-\u00ff]/.test(str);
}

function onlyTrueAscii(str: string): boolean {
  return !/[^\u0000-\u007f]/.test(str);
}

/**
 * https://stackoverflow.com/questions/12539574/
 * @param obj
 * @returns
 */
function objKeyToLower(obj: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(obj).map(([k, v]) => [k.toLowerCase(), v])
  );
}

if (VALID_REQURL) {
  getPatcher().patch(
    "request",
    async (rawOptions: unknown): Promise<globalThis.Response> => {
      const options = rawOptions as RequestOptionsWithState;
      const transformedHeaders = objKeyToLower({ ...options.headers });
      delete transformedHeaders["host"];
      delete transformedHeaders["content-length"];
      const methodUpper = (options.method || "GET").toUpperCase();
      if (
        (methodUpper === "GET" || methodUpper === "HEAD") &&
        options.data === undefined
      ) {
        delete transformedHeaders["content-type"];
      }

      const reqContentType = transformedHeaders["content-type"];

      const retractedHeaders = { ...transformedHeaders };
      if (retractedHeaders.hasOwnProperty("authorization")) {
        retractedHeaders["authorization"] = "<retracted>";
      }

      // console.debug(`before request:`);
      // console.debug(`url: ${options.url}`);
      // console.debug(`method: ${options.method}`);
      // console.debug(`headers: ${JSON.stringify(retractedHeaders, null, 2)}`);
      // console.debug(`reqContentType: ${reqContentType}`);

      const p: RequestUrlParam = {
        url: options.url,
        method: options.method,
        body: options.data as string | ArrayBuffer,
        headers: transformedHeaders,
        contentType: reqContentType,
        throw: false,
      };

      let r = await requestUrl(p);

      if (
        r.status === 401 &&
        Platform.isIosApp &&
        !options.url.endsWith("/") &&
        !options.url.endsWith(".md") &&
        options.method.toUpperCase() === "PROPFIND"
      ) {
        // don't ask me why,
        // some webdav servers have some mysterious behaviours,
        // if a folder doesn't exist without slash, the servers return 401 instead of 404
        // here is a dirty hack that works
        console.debug(`so we have 401, try appending request url with slash`);
        p.url = `${options.url}/`;
        r = await requestUrl(p);
      }

      // console.debug(`after request:`);
      const rawRspHeaders = objKeyToLower({ ...r.headers });
      const rspHeaders: Record<string, string> = {};
      for (const key of Object.keys(rawRspHeaders)) {
        if (!isValidHttpHeaderName(key)) {
          // Drop non-RFC-7230 token header names (e.g. Android HTTP/2 ':status' or empty keys, #953)
          continue;
        }
        const rawVal = rawRspHeaders[key];
        if (rawVal === undefined || rawVal === null) {
          continue;
        }
        const strVal = String(rawVal);
        rspHeaders[key] = onlyLatin1(strVal)
          ? strVal
          : encodeURIComponent(strVal);
      }

      let r2: Response | undefined = undefined;
      const statusText = safeGetReasonPhrase(r.status);
      // console.debug(`statusText: ${statusText}`);
      if ([101, 103, 204, 205, 304].includes(r.status)) {
        // A null body status is a status that is 101, 103, 204, 205, or 304.
        // https://fetch.spec.whatwg.org/#statuses
        // fix this: Failed to construct 'Response': Response with null body status cannot have body
        r2 = new Response(null, {
          status: r.status,
          statusText: statusText,
          headers: rspHeaders,
        });
      } else {
        r2 = new Response(r.arrayBuffer, {
          status: r.status,
          statusText: statusText,
          headers: rspHeaders,
        });
      }

      return r2;
    }
  );
}

export { DEFAULT_WEBDAV_CONFIG } from "./baseTypes";

const normalizeWebdavBaseDir = (dir: string) =>
  dir
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/+/g, "/");

const getWebdavPath = (fileOrFolderPath: string, remoteBaseDir: string) => {
  const basePrefix = remoteBaseDir === "" ? "" : `/${remoteBaseDir}`;
  let key = fileOrFolderPath;
  if (fileOrFolderPath === "/" || fileOrFolderPath === "") {
    // special
    key = `${basePrefix}/`;
  } else if (fileOrFolderPath.startsWith("/")) {
    console.warn(
      `why the path ${fileOrFolderPath} starts with '/'? but we just go on.`
    );
    key = `${basePrefix}${fileOrFolderPath}`;
  } else {
    key = `${basePrefix}/${fileOrFolderPath}`;
  }
  return key;
};

/**
 * sometimes the path startswith /../../......
 * we want to make sure the path is compatible, including when webdav-client's
 * `relative(decodeURIComponent(serverBase), decodeURIComponent(href))` emits
 * `/../<baseSegment>/...` due to NFC vs. NFD differences between the configured
 * server URL and Nextcloud/SabreDAV's NFC-normalized `<d:href>` (#1054).
 */
const stripLeadingPath = (x: string, serverBasePath?: string) => {
  let y = x;
  let upCount = 0;
  while (y === "/.." || y.startsWith("/../")) {
    y = y.slice("/..".length);
    upCount += 1;
  }
  if (upCount > 0 && serverBasePath) {
    const baseSegs = serverBasePath
      .split("/")
      .filter((s) => s !== "")
      .map((s) => s.normalize("NFC"));
    const ySegs = y.split("/").filter((s) => s !== "");
    if (upCount <= baseSegs.length && ySegs.length >= upCount) {
      const expectedTail = baseSegs.slice(baseSegs.length - upCount);
      const actualHead = ySegs.slice(0, upCount).map((s) => s.normalize("NFC"));
      if (expectedTail.every((seg, idx) => seg === actualHead[idx])) {
        const rest = ySegs.slice(upCount).join("/");
        return rest === "" ? "/" : `/${rest}`;
      }
    }
  }
  while (y.startsWith("/..")) {
    y = y.slice("/..".length);
  }
  return y === "" ? "/" : y;
};

const getDecodedServerBasePath = (address: string): string => {
  try {
    return decodeURIComponent(new URL(address).pathname);
  } catch {
    return "";
  }
};

const getNormPath = (
  fileOrFolderPath: string,
  remoteBaseDir: string,
  serverBasePath?: string
) => {
  const strippedFileOrFolderPath = stripLeadingPath(
    fileOrFolderPath,
    serverBasePath
  );
  if (remoteBaseDir === "") {
    if (!strippedFileOrFolderPath.startsWith("/")) {
      throw Error(
        `"${fileOrFolderPath}" after stripping doesn't starts with "/"`
      );
    }
    return strippedFileOrFolderPath.slice(1);
  }
  if (strippedFileOrFolderPath === `/${remoteBaseDir}`) {
    return "";
  }
  if (strippedFileOrFolderPath.startsWith(`/${remoteBaseDir}/`)) {
    return strippedFileOrFolderPath.slice(`/${remoteBaseDir}/`.length);
  }

  const strippedNfc = strippedFileOrFolderPath.normalize("NFC");
  const baseNfc = remoteBaseDir.normalize("NFC");
  if (strippedNfc === `/${baseNfc}`) {
    return "";
  }
  if (strippedNfc.startsWith(`/${baseNfc}/`)) {
    return strippedNfc.slice(`/${baseNfc}/`.length);
  }

  throw Error(
    `"${fileOrFolderPath}" after stripping doesn't starts with "/${remoteBaseDir}/"`
  );
};

const fromWebdavItemToEntity = (
  x: FileStat,
  remoteBaseDir: string,
  serverBasePath?: string,
  rawWebdavPathMap?: Map<string, string>
): Entity => {
  const rawRelKey = getNormPath(x.filename, remoteBaseDir, serverBasePath);
  let rawFormattedKey = rawRelKey;
  if (
    x.type === "directory" &&
    rawFormattedKey !== "" &&
    !rawFormattedKey.endsWith("/")
  ) {
    rawFormattedKey = `${rawFormattedKey}/`;
  }
  const canonicalKey = rawFormattedKey.normalize("NFC");

  if (
    rawWebdavPathMap !== undefined &&
    canonicalKey !== "" &&
    canonicalKey !== "/"
  ) {
    const rawServerPath = stripLeadingPath(x.filename, serverBasePath);
    const formattedServerPath =
      x.type === "directory" && !rawServerPath.endsWith("/")
        ? `${rawServerPath}/`
        : rawServerPath;
    // Prefer exact NFC server path if both NFC and NFD exist; otherwise remember exact server path
    if (
      !rawWebdavPathMap.has(canonicalKey) ||
      rawFormattedKey === canonicalKey
    ) {
      rawWebdavPathMap.set(canonicalKey, formattedServerPath);
    }
  }

  const mtimeSvr = Date.parse(x.lastmod).valueOf();
  return {
    key: canonicalKey,
    keyRaw: canonicalKey,
    mtimeSvr: mtimeSvr,
    mtimeCli: mtimeSvr, // TODO: no universal way to set mtime in webdav
    size: x.size,
    sizeRaw: x.size,
  };
};

const dedupWebdavFileStatsToEntities = (
  items: FileStat[],
  remoteBaseDir: string,
  serverBasePath: string,
  rawWebdavPathMap: Map<string, string>
): Entity[] => {
  const byKey = new Map<string, { entity: Entity; isExactNfc: boolean }>();
  for (const x of items) {
    const rawRelKey = getNormPath(x.filename, remoteBaseDir, serverBasePath);
    const rawFormatted =
      x.type === "directory" && rawRelKey !== "" && !rawRelKey.endsWith("/")
        ? `${rawRelKey}/`
        : rawRelKey;
    const canonicalKey = rawFormatted.normalize("NFC");
    if (canonicalKey === "" || canonicalKey === "/") {
      continue;
    }
    const isExactNfc = rawFormatted === canonicalKey;
    const existing = byKey.get(canonicalKey);
    if (existing !== undefined && existing.isExactNfc && !isExactNfc) {
      continue;
    }
    const entity = fromWebdavItemToEntity(
      x,
      remoteBaseDir,
      serverBasePath,
      rawWebdavPathMap
    );
    byKey.set(canonicalKey, { entity, isExactNfc });
  }
  return [...byKey.values()].map((v) => v.entity);
};

const tryEncodeURI = (x: string) => {
  if (!x) {
    return x;
  }
  if (x.includes("%")) {
    // Encode any remaining raw whitespace or non-ASCII characters without double-encoding existing %XX sequences
    return x.replace(/[^\u0021-\u007e]+/g, (seg) => encodeURI(seg));
  }
  return encodeURI(x);
};

const encodeWebdavPathSegment = (seg: string): string =>
  encodeURIComponent(seg).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );

const buildNextcloudDestUrl = (
  baseAddress: string,
  remoteKey: string
): string => {
  const base = baseAddress.replace(/\/+$/, "");
  const rel = remoteKey.startsWith("/") ? remoteKey : `/${remoteKey}`;
  const encodedRel = rel
    .split("/")
    .map((seg) => encodeWebdavPathSegment(seg))
    .join("/");
  return `${base}${encodedRel}`;
};

/**
 * Convert a credential string into a 1-byte-per-UTF-8-octet binary string for
 * `webdav`'s Basic Auth (`AuthType.Password`), whose underlying `base-64`
 * encoder operates on Latin-1 code units (like `btoa`) without UTF-8 encoding.
 *
 * - Pure ASCII (`U+0000..U+007F`, including `@`, `$`, `:`, `!`, `#`, etc.) is
 *   returned unchanged (UTF-8 and ASCII bytes are identical).
 * - Non-ASCII characters — including Latin-1 Supplement (`U+0080..U+00FF` such
 *   as `§`, `£`, `°`, `ä`, `ö`, `ü`, `ß`, `é`) as well as `> U+00FF` (`€`, CJK,
 *   Emoji) — are encoded as UTF-8 bytes per RFC 7617 (#1038).
 */
export const encodeWebdavBasicAuthCredential = (x: string): string => {
  if (onlyTrueAscii(x)) {
    return x;
  }
  const utf8Bytes = new TextEncoder().encode(x);
  let binary = "";
  for (let i = 0; i < utf8Bytes.length; i += 1) {
    binary += String.fromCharCode(utf8Bytes[i]);
  }
  return binary;
};

/**
 * Build `createClient` authentication options for `webdav`:
 * - `basic` (`AuthType.Password`): pre-converts credentials to UTF-8 binary
 *   strings for `base-64` per RFC 7617.
 * - `digest` (`AuthType.Digest`): passes raw JS Unicode strings untouched,
 *   because `webdav`'s internal `md5` implementation already encodes strings
 *   as UTF-8 (pre-encoding would double-encode non-ASCII bytes and break HA1).
 */
export const buildWebdavClientAuthOptions = (
  username: string,
  password: string,
  authType?: WebdavConfig["authType"]
): {
  username: string;
  password: string;
  authType: AuthType;
} => {
  if (authType === "digest") {
    return {
      username,
      password,
      authType: AuthType.Digest,
    };
  }
  return {
    username: encodeWebdavBasicAuthCredential(username),
    password: encodeWebdavBasicAuthCredential(password),
    authType: AuthType.Password,
  };
};

const parseCustomHeaders = (x: string): Record<string, string> => {
  const y = x.trim();
  if (y === "") {
    return {};
  }
  const z = y.split("\n");

  const res: Record<string, string> = {};

  for (const kv of z) {
    if (!kv.includes(":")) {
      continue;
    }

    const [keyRaw, ...valueArr] = kv.split(":");
    const key = keyRaw.trim();
    const value = valueArr.join(":").trim();
    res[key] = value;
  }

  return res;
};

export class FakeFsWebdav extends FakeFs {
  kind: "webdav";

  webdavConfig: WebdavConfig;
  remoteBaseDir: string;
  client!: WebDAVClient;
  vaultFolderExists: boolean;
  saveUpdatedConfigFunc: SaveConfigFunc;

  supportApachePartial: boolean;
  supportSabrePartial: boolean;
  isNextcloud: boolean;
  nextcloudUploadServerAddress: string;
  private rawWebdavPathMap: Map<string, string>;

  constructor(
    webdavConfig: WebdavConfig,
    vaultName: string,
    saveUpdatedConfigFunc: SaveConfigFunc
  ) {
    super();
    this.kind = "webdav";
    this.webdavConfig = cloneDeep(webdavConfig);
    this.webdavConfig.address = tryEncodeURI(this.webdavConfig.address);
    if (this.webdavConfig.fallbackAddress) {
      this.webdavConfig.fallbackAddress = tryEncodeURI(
        this.webdavConfig.fallbackAddress
      );
    }
    this.remoteBaseDir = normalizeWebdavBaseDir(
      this.webdavConfig.remoteBaseDir || vaultName || ""
    );
    this.vaultFolderExists = false;
    this.saveUpdatedConfigFunc = saveUpdatedConfigFunc;

    this.supportApachePartial = false;
    this.supportSabrePartial = false;
    this.isNextcloud = false;
    this.nextcloudUploadServerAddress = "";
    this.rawWebdavPathMap = new Map<string, string>();
  }

  private _resolveWebdavPath(key: string): string {
    if (key === "/" || key === "") {
      return getWebdavPath(key, this.remoteBaseDir);
    }
    const canonicalKey = key.normalize("NFC");
    const mapped = this.rawWebdavPathMap.get(canonicalKey);
    if (mapped !== undefined) {
      return mapped;
    }
    return getWebdavPath(canonicalKey, this.remoteBaseDir);
  }

  private initialization?: Promise<void>;
  retrySleep?: (ms: number) => Promise<void>;

  private async withRetry<T>(
    fn: () => Promise<T>,
    retries = 5,
    initialDelay = 1000
  ): Promise<T> {
    return await withRetryOnStatusCodes(
      fn,
      WEBDAV_RETRYABLE_STATUS_CODES,
      retries,
      initialDelay,
      30000,
      this.retrySleep,
      true
    );
  }

  async _init() {
    this.initialization ??= this.initializeClient();
    await this.initialization;
  }

  private clientForAddress(address: string): WebDAVClient {
    const cacheHeader = {
      "Cache-Control": "no-cache",
    };
    const customHeaders = parseCustomHeaders(
      this.webdavConfig.customHeaders ?? ""
    );
    const headers = { ...cacheHeader, ...customHeaders };

    if (
      this.webdavConfig.username !== "" &&
      this.webdavConfig.password !== ""
    ) {
      return createClient(address, {
        ...buildWebdavClientAuthOptions(
          this.webdavConfig.username,
          this.webdavConfig.password,
          this.webdavConfig.authType
        ),
        headers: headers,
      });
    } else {
      console.info("no password");
      return createClient(address, {
        headers: headers,
      });
    }
  }

  private async initializeClient() {
    const address = await chooseWebdavAddress(
      this.webdavConfig.address,
      this.webdavConfig.fallbackAddress,
      async (candidate) => {
        const result = (await this.clientForAddress(candidate).stat(
          `/${this.remoteBaseDir}/`,
          { details: false }
        )) as FileStat;
        return result.type === "directory";
      }
    );
    // webdavConfig is a per-instance clone. Persisted primary address stays unchanged.
    this.webdavConfig.address = address;
    this.client = this.clientForAddress(address);

    // check vault folder
    if (this.vaultFolderExists || this.remoteBaseDir === "") {
      this.vaultFolderExists = true;
    } else {
      const res = await this.withRetry(
        async () => await this.client.exists(`/${this.remoteBaseDir}/`)
      );
      if (res) {
        // console.info("remote vault folder exits!");
        this.vaultFolderExists = true;
      } else {
        console.info("remote vault folder not exists, creating");
        const segments = this.remoteBaseDir.split("/").filter((s) => s !== "");
        let cumulative = "";
        for (const seg of segments) {
          cumulative = `${cumulative}/${seg}`;
          const segExists = await this.withRetry(
            async () => await this.client.exists(`${cumulative}/`)
          );
          if (!segExists) {
            await this.withRetry(
              async () =>
                await this.client.createDirectory(`${cumulative}/`, {
                  recursive: false,
                })
            );
          }
        }
        console.info("remote vault folder created!");
        this.vaultFolderExists = true;
      }
    }

    // adjust depth parameter
    if (
      this.webdavConfig.depth === "auto" ||
      this.webdavConfig.depth === "auto_1" ||
      this.webdavConfig.depth === "auto_infinity" ||
      this.webdavConfig.depth === "auto_unknown"
    ) {
      this.webdavConfig.depth = "manual_1";
      this.webdavConfig.manualRecursive = true;
      if (this.saveUpdatedConfigFunc !== undefined) {
        await this.saveUpdatedConfigFunc();
        console.info(
          `webdav depth="auto_???" is changed to ${this.webdavConfig.depth}`
        );
      }
    }

    await this._checkPartialSupport();
  }

  /**
   * <server>/remote.php/dav/files/<userid>
   * => <server>/remote.php/dav/uploads/<userid>
   */
  _getnextcloudUploadServerAddress = () => {
    let k = this.webdavConfig.address;
    if (k.endsWith("/")) {
      // no tailing slash
      k = k.substring(0, k.length - 1);
    }
    const s = k.split("/");
    if (
      s.length > 3 &&
      s[s.length - 3] === "dav" &&
      s[s.length - 2] === "files" &&
      s[s.length - 1] !== ""
    ) {
      s[s.length - 2] = "uploads";
      return s.join("/");
    }
    throw Error(`cannot construct upload address for ${s}`);
  };

  async _checkPartialSupport() {
    const baseDirUrl =
      this.remoteBaseDir === "" ? "/" : `/${this.remoteBaseDir}/`;
    const optRsp = await this.withRetry(
      async () =>
        (await this.client.customRequest(baseDirUrl, {
          method: "OPTIONS",
        })) as unknown as Response
    );
    const davHeader =
      optRsp.headers?.get("DAV") ?? optRsp.headers?.get("dav") ?? "";
    const serverHeader =
      optRsp.headers?.get("Server") ?? optRsp.headers?.get("server") ?? "";
    const allowHeader =
      optRsp.headers?.get("Allow") ?? optRsp.headers?.get("allow") ?? "";
    const compliance = {
      compliance: davHeader.split(",").map((x) => x.trim()),
      server: serverHeader,
    };
    const allowMethods = new Set(
      allowHeader
        .split(",")
        .map((x) => x.trim().toUpperCase())
        .filter((x) => x !== "")
    );

    for (const c of compliance.compliance) {
      // nextcloud AND with an account
      if (
        c.toLocaleLowerCase().includes("nextcloud") &&
        this.webdavConfig.username !== "" &&
        this.webdavConfig.password !== ""
      ) {
        // the address is parsable (strip optional trailing slash first)
        const trimmedAddr = this.webdavConfig.address.replace(/\/+$/, "");
        const s = trimmedAddr.split("/");
        if (
          s.length > 3 &&
          s[s.length - 3] === "dav" &&
          s[s.length - 2] === "files" &&
          s[s.length - 1] !== ""
        ) {
          this.isNextcloud = true;
          this.nextcloudUploadServerAddress =
            this._getnextcloudUploadServerAddress();
          console.debug(
            `isNextcloud=${this.isNextcloud}, uploadFolder=${this.nextcloudUploadServerAddress}`
          );
          return true;
        } else {
          return false;
        }
      }
    }

    // taken from https://github.com/perry-mitchell/webdav-client/blob/master/source/operations/partialUpdateFileContents.ts
    // which is under MIT license
    if (
      compliance.server.includes("Apache") &&
      compliance.compliance.includes("<http://apache.org/dav/propset/fs/1>")
    ) {
      this.supportApachePartial = true;
      console.debug(
        `supportApachePartial=true, compliance=${JSON.stringify(compliance)}`
      );
      return true;
    }

    if (
      compliance.compliance.includes("sabredav-partialupdate") ||
      (allowMethods.has("PATCH") && allowMethods.has("CHECKAUTH"))
    ) {
      this.supportSabrePartial = true;
      console.debug(
        `supportSabrePartial=true, compliance=${JSON.stringify(compliance)}`
      );
      return true;
    }

    return false;
  }

  async walk(): Promise<Entity[]> {
    await this._init();
    this.rawWebdavPathMap.clear();
    const serverBasePath = getDecodedServerBasePath(this.webdavConfig.address);
    const normBfsDirKey = (p: string) =>
      stripLeadingPath(p, serverBasePath).replace(/\/+$/, "").normalize("NFC");

    let contents = [] as FileStat[];
    if (
      this.webdavConfig.depth === "auto" ||
      this.webdavConfig.depth === "auto_unknown" ||
      this.webdavConfig.depth === "auto_1" ||
      this.webdavConfig.depth === "auto_infinity" /* don't trust auto now */ ||
      this.webdavConfig.depth === "manual_1" ||
      this.webdavConfig.address.includes("jianguoyun.com") ||
      this.webdavConfig.address.includes("teracloud.jp")
    ) {
      // the remote doesn't support infinity propfind,
      // we need to do a bfs here
      const rootDir = `/${this.remoteBaseDir}`;
      const visitedDirs = new Set<string>([normBfsDirKey(rootDir)]);
      const q = new Queue([rootDir]);
      const CHUNK_SIZE = 10;
      while (q.length > 0) {
        const itemsToFetch: string[] = [];
        while (q.length > 0) {
          itemsToFetch.push(q.pop()!);
        }
        const itemsToFetchChunks = chunk(itemsToFetch, CHUNK_SIZE);
        // console.debug(itemsToFetchChunks);
        const subContents = [] as FileStat[];
        for (const singleChunk of itemsToFetchChunks) {
          const r = singleChunk.map(async (x) => {
            const xNorm = normBfsDirKey(x);
            return this.withRetry(async () => {
              let k = (await this.client.getDirectoryContents(x, {
                deep: false,
                details: false /* no need for verbose details here */,
              })) as FileStat[];
              k = k.filter((sub) => normBfsDirKey(sub.filename) !== xNorm);
              return k;
            });
          });
          const r3 = await Promise.all(r);
          for (const r4 of r3) {
            if (
              this.webdavConfig.address.includes("jianguoyun.com") &&
              r4.length >= 749
            ) {
              // https://help.jianguoyun.com/?p=2064
              // no more than 750 per request
              throw Error(
                `出错：坚果云 api 有限制，文件列表加载不全。终止同步！`
              );
            }
          }
          const r2 = flatten(r3);
          subContents.push(...r2);
        }
        for (let i = 0; i < subContents.length; ++i) {
          const f = subContents[i];
          contents.push(f);
          if (f.type === "directory") {
            const nextDir = stripLeadingPath(
              f.filename,
              serverBasePath
            ).replace(/\/+$/, "");
            const nextNorm = normBfsDirKey(nextDir);
            if (!visitedDirs.has(nextNorm)) {
              visitedDirs.add(nextNorm);
              q.push(nextDir);
            }
          }
        }
      }
    } else {
      // the remote supports infinity propfind
      contents = await this.withRetry(async () => {
        return (await this.client.getDirectoryContents(
          `/${this.remoteBaseDir}`,
          {
            deep: true,
            details: false /* no need for verbose details here */,
          }
        )) as FileStat[];
      });
    }

    return dedupWebdavFileStatsToEntities(
      contents,
      this.remoteBaseDir,
      serverBasePath,
      this.rawWebdavPathMap
    );
  }

  async walkPartial(): Promise<Entity[]> {
    await this._init();
    const serverBasePath = getDecodedServerBasePath(this.webdavConfig.address);
    const normRoot = `/${this.remoteBaseDir}`.replace(/\/+$/, "").normalize("NFC");

    const contents = await this.withRetry(async () => {
      return (await this.client.getDirectoryContents(`/${this.remoteBaseDir}`, {
        deep: false, // partial, no need to recursive here
        details: false /* no need for verbose details here */,
      })) as FileStat[];
    });
    const filtered = contents.filter(
      (sub) =>
        stripLeadingPath(sub.filename, serverBasePath)
          .replace(/\/+$/, "")
          .normalize("NFC") !== normRoot
    );
    return dedupWebdavFileStatsToEntities(
      filtered,
      this.remoteBaseDir,
      serverBasePath,
      this.rawWebdavPathMap
    );
  }

  async stat(key: string): Promise<Entity> {
    await this._init();
    const fullPath = this._resolveWebdavPath(key);
    return await this._statFromRoot(fullPath);
  }

  async _statFromRoot(key: string): Promise<Entity> {
    const serverBasePath = getDecodedServerBasePath(this.webdavConfig.address);
    const res = await this.withRetry(async () => {
      return (await this.client.stat(key, {
        details: false,
      })) as FileStat;
    });
    return fromWebdavItemToEntity(res, this.remoteBaseDir, serverBasePath);
  }

  async mkdir(key: string, mtime?: number, ctime?: number): Promise<Entity> {
    if (!key.endsWith("/")) {
      throw Error(`you should not call mkdir on ${key}`);
    }
    await this._init();
    const uploadFile = this._resolveWebdavPath(key);
    return await this._mkdirFromRoot(uploadFile, mtime, ctime);
  }

  async _mkdirFromRoot(
    key: string,
    mtime?: number,
    ctime?: number
  ): Promise<Entity> {
    // the sync algorithm should do recursive manually already.
    // if we set recursive: true here, Digest auth will return some error inside the PROPFIND
    await this.withRetry(async () => {
      await this.client.createDirectory(key, {
        recursive: false,
      });
    });
    return await this._statFromRoot(key);
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    if (key.endsWith("/")) {
      throw Error(`you should not call writeFile on ${key}`);
    }
    await this._init();
    const uploadFile = this._resolveWebdavPath(key);
    return await this._writeFileFromRoot(
      uploadFile,
      content,
      mtime,
      ctime,
      key
    );
  }

  async _writeFileFromRoot(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number,
    origKey: string
  ): Promise<Entity> {
    // less than 10 MB
    if (content.byteLength <= 10 * 1024 * 1024) {
      return await this._writeFileFromRootFull(
        key,
        content,
        mtime,
        ctime,
        origKey
      );
    }

    // larger than 10 MB
    if (
      !this.isNextcloud &&
      !this.supportApachePartial &&
      !this.supportSabrePartial
    ) {
      // give up and upload by whole, and directly return
      return await this._writeFileFromRootFull(
        key,
        content,
        mtime,
        ctime,
        origKey
      );
    }

    // try to upload by chunks
    try {
      if (this.isNextcloud) {
        return await this._writeFileFromRootNextcloud(
          key,
          content,
          mtime,
          ctime,
          origKey
        );
      } else if (this.supportApachePartial) {
        return await this._writeFileFromRootApachePartial(
          key,
          content,
          mtime,
          ctime,
          origKey
        );
      } else if (this.supportSabrePartial) {
        return await this._writeFileFromRootSabrePartial(
          key,
          content,
          mtime,
          ctime,
          origKey
        );
      }
      throw Error(`Error: partial upload / update method is not implemented??`);
    } catch (e) {
      console.error(
        `we fail to write file partially for nextcloud or apache or sabre/dav, stop!`
      );
      console.error(e);
      throw e;
      // this.isNextcloud = false;
      // this.supportApachePartial = false;
      // return await this._writeFileFromRootFull(
      //   key,
      //   content,
      //   mtime,
      //   ctime,
      //   origKey
      // );
    }
  }

  async _writeFileFromRootFull(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number,
    origKey: string
  ): Promise<Entity> {
    // console.debug(`start _writeFileFromRootFull`);
    await this.withRetry(async () => {
      await this.client.putFileContents(key, content, {
        overwrite: true,
        onUploadProgress: (progress: ProgressEvent) => {
          console.info(
            `Uploaded ${progress.loaded} bytes of ${progress.total}`
          );
        },
      });
    });
    const k = await this._statFromRoot(key);
    // console.debug(`end _writeFileFromRootFull`);
    return k;
  }

  /**
   * https://docs.nextcloud.com/server/latest/developer_manual/client_apis/WebDAV/chunking.html
   * @param key
   * @param content
   * @param mtime
   * @param ctime
   * @returns
   */
  async _writeFileFromRootNextcloud(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number,
    origKey: string
  ): Promise<Entity> {
    if (key.endsWith("/")) {
      throw Error(
        `key=${key} should not have tailing slash in _writeFileFromRootNextcloud`
      );
    }
    const destUrl = buildNextcloudDestUrl(this.webdavConfig.address, key);
    console.debug(`destUrl=${destUrl}`);

    const uploadServerAddress = this.nextcloudUploadServerAddress;
    console.debug(`uploadServerAddress=${uploadServerAddress}`);
    const tmpFolderName = `rs-nc-${nanoid()}`;
    console.debug(`tmpFolderName=${tmpFolderName}`);

    const customHeaders = parseCustomHeaders(
      this.webdavConfig.customHeaders ?? ""
    );
    const clientForUpload = createClient(uploadServerAddress, {
      ...buildWebdavClientAuthOptions(
        this.webdavConfig.username,
        this.webdavConfig.password,
        this.webdavConfig.authType
      ),
      headers: {
        "Cache-Control": "no-cache",
        ...customHeaders,
      },
    });

    // create folder
    await this.withRetry(async () => {
      await clientForUpload.createDirectory(tmpFolderName, {
        method: "MKCOL",
        headers: {
          Destination: destUrl,
        },
      } as CreateDirectoryOptions);
    });
    console.debug(`finish creating folder`);

    try {
      // upload by chunks
      const sizePerChunk = 5 * 1024 * 1024; // 5 mb
      const chunkRanges = splitFileSizeToChunkRanges(
        content.byteLength,
        sizePerChunk
      );
      for (let i = 0; i < chunkRanges.length; ++i) {
        const { start, end } = chunkRanges[i];
        const tmpFileName = `${i + 1}`.padStart(5, "0");
        const tmpFileNameWithFolder = `${tmpFolderName}/${tmpFileName}`;
        console.debug(
          `start to upload chunk ${
            i + 1
          } to ${tmpFileNameWithFolder} with startInclusive=${start}, endInclusive=${end}`
        );
        await this.withRetry(async () => {
          await clientForUpload.putFileContents(
            tmpFileNameWithFolder,
            content.slice(start, end + 1),
            {
              headers: {
                Destination: destUrl,
                "OC-Total-Length": `${content.byteLength}`,
              },
            }
          );
        });
      }
      console.debug(`finish upload all chunks`);

      // move to assemble
      const fakeFileToMoveUrl = `${tmpFolderName}/.file`;
      console.debug(`fakeFileToMoveUrl=${fakeFileToMoveUrl}`);
      await this.withRetry(async () => {
        await clientForUpload.customRequest(fakeFileToMoveUrl, {
          method: "MOVE",
          headers: {
            Destination: destUrl,
            "OC-Total-Length": `${content.byteLength}`,
          },
        });
      });
      console.debug(`finish moving file`);
    } catch (err) {
      try {
        await clientForUpload.deleteFile(tmpFolderName);
      } catch {
        // best-effort cleanup of incomplete Nextcloud chunk directory
      }
      throw err;
    }
    // TODO: setting X-OC-Mtime

    // stat
    console.debug(`before stat origKey=${origKey}`);
    const k = await this.stat(origKey);
    console.debug(`after stat`);
    if (k.sizeRaw !== content.byteLength) {
      // we failed!
      this.isNextcloud = false; // give up next time!
      const err = `unable to upload file ${key} by chunks to nextcloud`;
      console.error(err);
      throw Error(err);
    }
    console.debug(`after stat, k=${JSON.stringify(k, null, 2)}`);

    return k;
  }

  async _writeFileFromRootApachePartial(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number,
    origKey: string
  ): Promise<Entity> {
    // firstly upload a 0-byte data
    await this._writeFileFromRootFull(
      key,
      new ArrayBuffer(0),
      mtime,
      ctime,
      origKey
    );

    // then "update" by chunks
    const sizePerChunk = 5 * 1024 * 1024; // 5 mb
    const chunkRanges = splitFileSizeToChunkRanges(
      content.byteLength,
      sizePerChunk
    );

    // TODO: parallel
    for (let i = 0; i < chunkRanges.length; ++i) {
      const { start, end } = chunkRanges[i];
      await this.withRetry(async () => {
        await this.client.partialUpdateFileContents(
          key,
          start,
          end,
          content.slice(start, end + 1)
        );
      });
    }

    // lastly return
    return await this.stat(origKey);
  }

  async _writeFileFromRootSabrePartial(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number,
    origKey: string
  ): Promise<Entity> {
    // firstly upload a 0-byte data
    await this._writeFileFromRootFull(
      key,
      new ArrayBuffer(0),
      mtime,
      ctime,
      origKey
    );

    // then "update" by chunks
    const sizePerChunk = 5 * 1024 * 1024; // 5 mb
    const chunkRanges = splitFileSizeToChunkRanges(
      content.byteLength,
      sizePerChunk
    );

    // diff from apachePartial: we use "append" header here for dufs...
    // we cannot parallel here
    for (let i = 0; i < chunkRanges.length; ++i) {
      const { start, end } = chunkRanges[i];
      await this.client.customRequest(key, {
        method: "PATCH",
        headers: {
          "X-Update-Range": "append",
          "Content-Type": "application/x-sabredav-partialupdate",
        },
        data: content.slice(start, end + 1),
      });
    }

    // lastly return
    return await this.stat(origKey);
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    if (key.endsWith("/")) {
      throw Error(`you should not call readFile on ${key}`);
    }
    await this._init();
    const downloadFile = this._resolveWebdavPath(key);
    return await this._readFileFromRoot(downloadFile);
  }

  async _readFileFromRoot(key: string): Promise<ArrayBuffer> {
    const buff = await this.withRetry(async () => {
      return (await this.client.getFileContents(key)) as BufferLike;
    });
    if (buff instanceof ArrayBuffer) {
      return buff;
    } else if (buff instanceof Buffer) {
      return bufferToArrayBuffer(buff);
    }
    throw Error(`unexpected file content result with type ${typeof buff}`);
  }

  override async supportsChunkedWrite(): Promise<boolean> {
    await this._init();
    return (
      this.isNextcloud || this.supportApachePartial || this.supportSabrePartial
    );
  }

  override supportsChunkedRead(): boolean {
    return true;
  }

  override async writeFileStream(
    key: string,
    chunks: AsyncIterable<Uint8Array>,
    totalSize: number,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    if (key.endsWith("/")) {
      throw Error(`you should not call writeFileStream on ${key}`);
    }
    await this._init();
    const remoteKey = this._resolveWebdavPath(key);

    if (this.isNextcloud) {
      const destUrl = buildNextcloudDestUrl(
        this.webdavConfig.address,
        remoteKey
      );
      const tmpFolderName = `rs-nc-${nanoid()}`;
      const customHeaders = parseCustomHeaders(
        this.webdavConfig.customHeaders ?? ""
      );
      const clientForUpload = createClient(this.nextcloudUploadServerAddress, {
        ...buildWebdavClientAuthOptions(
          this.webdavConfig.username,
          this.webdavConfig.password,
          this.webdavConfig.authType
        ),
        headers: {
          "Cache-Control": "no-cache",
          ...customHeaders,
        },
      });

      await this.withRetry(async () => {
        await clientForUpload.createDirectory(tmpFolderName, {
          method: "MKCOL",
          headers: {
            Destination: destUrl,
          },
        } as CreateDirectoryOptions);
      });

      try {
        let chunkIdx = 0;
        let uploadedBytes = 0;
        for await (const chunkBuf of rechunkAsyncIterable(
          chunks,
          DEFAULT_STREAM_CHUNK_SIZE
        )) {
          if (chunkBuf.byteLength === 0) {
            continue;
          }
          chunkIdx += 1;
          const tmpFileName = `${chunkIdx}`.padStart(5, "0");
          await this.withRetry(async () => {
            await clientForUpload.putFileContents(
              `${tmpFolderName}/${tmpFileName}`,
              bufferToArrayBuffer(chunkBuf),
              {
                headers: {
                  Destination: destUrl,
                  "OC-Total-Length": `${totalSize}`,
                },
              }
            );
          });
          uploadedBytes += chunkBuf.byteLength;
        }

        if (uploadedBytes !== totalSize) {
          throw new Error(
            `Nextcloud chunked size mismatch for ${key}: expected ${totalSize}, got ${uploadedBytes}`
          );
        }

        await this.withRetry(async () => {
          await clientForUpload.customRequest(`${tmpFolderName}/.file`, {
            method: "MOVE",
            headers: {
              Destination: destUrl,
              "OC-Total-Length": `${totalSize}`,
            },
          });
        });
      } catch (err) {
        try {
          await clientForUpload.deleteFile(tmpFolderName);
        } catch {
          // best-effort cleanup of incomplete Nextcloud chunk directory
        }
        throw err;
      }

      const entity = await this.stat(key);
      if (entity.sizeRaw !== totalSize) {
        this.isNextcloud = false;
        throw new Error(
          `unable to upload file ${remoteKey} by chunks to nextcloud`
        );
      }
      return entity;
    }

    if (this.supportApachePartial) {
      await this._writeFileFromRootFull(
        remoteKey,
        new ArrayBuffer(0),
        mtime,
        ctime,
        key
      );
      let offset = 0;
      for await (const chunkBuf of rechunkAsyncIterable(
        chunks,
        DEFAULT_STREAM_CHUNK_SIZE
      )) {
        if (chunkBuf.byteLength === 0) {
          continue;
        }
        await this.withRetry(async () => {
          await this.client.partialUpdateFileContents(
            remoteKey,
            offset,
            offset + chunkBuf.byteLength - 1,
            bufferToArrayBuffer(chunkBuf)
          );
        });
        offset += chunkBuf.byteLength;
      }
      if (offset !== totalSize) {
        throw new Error(
          `Apache WebDAV partial size mismatch for ${key}: expected ${totalSize}, got ${offset}`
        );
      }
      return await this.stat(key);
    }

    if (this.supportSabrePartial) {
      await this._writeFileFromRootFull(
        remoteKey,
        new ArrayBuffer(0),
        mtime,
        ctime,
        key
      );
      let offset = 0;
      for await (const chunkBuf of rechunkAsyncIterable(
        chunks,
        DEFAULT_STREAM_CHUNK_SIZE
      )) {
        if (chunkBuf.byteLength === 0) {
          continue;
        }
        await this.client.customRequest(remoteKey, {
          method: "PATCH",
          headers: {
            "X-Update-Range": "append",
            "Content-Type": "application/x-sabredav-partialupdate",
          },
          data: bufferToArrayBuffer(chunkBuf),
        });
        offset += chunkBuf.byteLength;
      }
      if (offset !== totalSize) {
        throw new Error(
          `SabreDAV partial size mismatch for ${key}: expected ${totalSize}, got ${offset}`
        );
      }
      return await this.stat(key);
    }

    throw new Error(
      `WebDAV server does not advertise partial upload capability for ${key}`
    );
  }

  override async *readFileChunks(
    key: string,
    totalSize: number,
    chunkSize: number = DEFAULT_STREAM_CHUNK_SIZE
  ): AsyncGenerator<Uint8Array> {
    if (key.endsWith("/")) {
      throw Error(`you should not call readFileChunks on ${key}`);
    }
    if (totalSize === 0) {
      return;
    }
    await this._init();
    const downloadFile = this._resolveWebdavPath(key);
    let offset = 0;
    while (offset < totalSize) {
      const end = Math.min(offset + chunkSize, totalSize) - 1;
      const expectedLen = end - offset + 1;
      const rsp = await this.withRetry(async () => {
        return (await this.client.customRequest(downloadFile, {
          method: "GET",
          headers: {
            Range: `bytes=${offset}-${end}`,
          },
        })) as unknown as Response;
      });
      if (rsp.status < 200 || rsp.status >= 300) {
        throw new Error(`WebDAV Range GET failed (${rsp.status}) for ${key}`);
      }
      const arr = new Uint8Array(await rsp.arrayBuffer());
      if (
        offset === 0 &&
        arr.byteLength === totalSize &&
        totalSize > expectedLen
      ) {
        // WebDAV server ignored Range and returned 200 OK with full file
        yield arr;
        return;
      }
      if (arr.byteLength === 0) {
        throw new Error(`WebDAV Range GET returned 0 bytes for ${key}`);
      }
      yield arr;
      offset += arr.byteLength;
    }
  }

  async rename(key1: string, key2: string): Promise<void> {
    if (key1 === "/" || key2 === "/") {
      return;
    }
    const remoteFileName1 = this._resolveWebdavPath(key1);
    const canonicalKey2 = key2.normalize("NFC");
    const remoteFileName2 = getWebdavPath(canonicalKey2, this.remoteBaseDir);
    await this._init();
    await this.withRetry(async () => {
      await this.client.moveFile(remoteFileName1, remoteFileName2);
    });
    this.rawWebdavPathMap.delete(key1.normalize("NFC"));
    this.rawWebdavPathMap.set(canonicalKey2, remoteFileName2);
  }

  async rm(key: string): Promise<void> {
    if (key === "/") {
      return;
    }
    await this._init();
    try {
      const remoteFileName = this._resolveWebdavPath(key);
      try {
        await this.withRetry(async () => {
          await this.client.deleteFile(remoteFileName);
        });
      } catch (delErr) {
        const delStatus =
          typeof delErr === "object" && delErr !== null
            ? ((delErr as { status?: unknown }).status ??
              (delErr as { response?: { status?: unknown } }).response?.status)
            : undefined;
        if (
          key.endsWith("/") &&
          remoteFileName.endsWith("/") &&
          (delStatus === 403 || delStatus === 405)
        ) {
          const withoutTrailingSlash = remoteFileName.replace(/\/+$/, "");
          if (withoutTrailingSlash !== "") {
            await this.withRetry(async () => {
              await this.client.deleteFile(withoutTrailingSlash);
            });
          } else {
            throw delErr;
          }
        } else {
          throw delErr;
        }
      }
      this.rawWebdavPathMap.delete(key.normalize("NFC"));
    } catch (err) {
      const status =
        typeof err === "object" && err !== null
          ? ((err as { status?: unknown }).status ??
            (err as { response?: { status?: unknown } }).response?.status)
          : undefined;
      if (status === 404) {
        this.rawWebdavPathMap.delete(key.normalize("NFC"));
        return;
      }
      throw err;
    }
  }

  async checkConnect(
    callbackFunc?: CheckConnectCallbackFunc
  ): Promise<boolean> {
    if (
      !(
        this.webdavConfig.address.startsWith("http://") ||
        this.webdavConfig.address.startsWith("https://")
      )
    ) {
      const err =
        "Error: the url should start with http(s):// but it does not!";
      console.error(err);
      if (callbackFunc !== undefined) {
        callbackFunc(err);
      }
      return false;
    }

    try {
      await this._init();
      const results = await this._statFromRoot(`/${this.remoteBaseDir}/`);
      if (results === undefined) {
        throw Error("cannot stat root vault folder!");
      }
    } catch (err) {
      console.error(err);
      callbackFunc?.(err);
      return false;
    }

    return await this.checkConnectCommonOps(callbackFunc);
  }

  async getUserDisplayName(): Promise<string> {
    throw new Error("Method not implemented.");
  }

  async revokeAuth() {
    throw new Error("Method not implemented.");
  }

  allowEmptyFile(): boolean {
    return true;
  }
}

import isEqual from "lodash/isEqual";
import {
  type CheckConnectCallbackFunc,
  DEFAULT_CONTENT_TYPE,
  type Entity,
  type SaveConfigFunc,
  type WebdisConfig,
} from "./baseTypes";
import {
  DEFAULT_STREAM_CHUNK_SIZE,
  FakeFs,
  rechunkAsyncIterable,
} from "./fsAll";
import { bufferToArrayBuffer } from "./misc";

export { DEFAULT_WEBDIS_CONFIG } from "./baseTypes";

const normalizeWebdisBaseDir = (dir: string) =>
  dir
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/+/g, "/");

const escapeRedisGlob = (pattern: string) =>
  pattern.replace(/([*?[\]\\])/g, "\\$1");

const encodeBasicAuthUtf8 = (username: string, password: string): string => {
  const utf8Bytes = new TextEncoder().encode(`${username}:${password}`);
  let binary = "";
  for (let i = 0; i < utf8Bytes.length; i += 1) {
    binary += String.fromCharCode(utf8Bytes[i]);
  }
  return btoa(binary);
};

const getWebdisPath = (fileOrFolderPath: string, remoteBaseDir: string) => {
  let key = fileOrFolderPath;
  if (fileOrFolderPath === "/" || fileOrFolderPath === "") {
    // special
    key = `${remoteBaseDir}`;
  } else if (fileOrFolderPath.startsWith("/")) {
    console.warn(
      `why the path ${fileOrFolderPath} starts with '/'? but we just go on.`
    );
    key = `${remoteBaseDir}${fileOrFolderPath}`;
  } else {
    key = `${remoteBaseDir}/${fileOrFolderPath}`;
  }
  return `rs:fs:v1:${encodeURIComponent(key)}`; // we should encode them!!!!
};

export const getOrigPath = (fullKey: string, remoteBaseDir: string) => {
  const normalizedBase = normalizeWebdisBaseDir(remoteBaseDir);
  const prefix = `rs:fs:v1:${normalizedBase}/`;
  let fullKeyDecoded = fullKey;
  if (!fullKeyDecoded.startsWith(prefix)) {
    fullKeyDecoded = decodeURIComponent(fullKey);
  }
  // console.debug(`prefix=${prefix}`);
  const suffix1 = ":meta";
  const suffix2 = ":content";
  if (!fullKeyDecoded.startsWith(prefix)) {
    throw Error(`you should not call getOrigEntity on ${fullKey}`);
  }
  let realKey = fullKeyDecoded.slice(prefix.length);
  // console.debug(`realKey=${realKey}`);
  if (realKey.endsWith(suffix1)) {
    realKey = realKey.slice(0, -suffix1.length);
    // console.debug(`realKey=${realKey}`);
  } else if (realKey.endsWith(suffix2)) {
    realKey = realKey.slice(0, -suffix2.length);
    // console.debug(`realKey=${realKey}`);
  }
  // console.debug(`fullKey=${fullKey}, realKey=${realKey}`);
  return realKey;
};

export class FakeFsWebdis extends FakeFs {
  kind: "webdis";
  webdisConfig: WebdisConfig;
  remoteBaseDir: string;
  saveUpdatedConfigFunc: SaveConfigFunc;

  constructor(
    webdisConfig: WebdisConfig,
    vaultName: string,
    saveUpdatedConfigFunc: SaveConfigFunc
  ) {
    super();
    this.kind = "webdis";
    this.webdisConfig = webdisConfig;
    this.remoteBaseDir = normalizeWebdisBaseDir(
      this.webdisConfig.remoteBaseDir || vaultName || ""
    );
    this.saveUpdatedConfigFunc = saveUpdatedConfigFunc;
  }

  async _fetchCommand(
    method: "GET" | "POST" | "PUT",
    urlPath: string,
    content?: ArrayBuffer
  ) {
    const address = this.webdisConfig.address;
    if (!address.startsWith(`https://`) && !address.startsWith(`http://`)) {
      throw Error(
        `your webdis server address should start with https:// or http://`
      );
    }
    if (address.endsWith("/")) {
      throw Error(`your webdis server should not ends with /`);
    }

    if (content !== undefined && method !== "PUT") {
      throw Error(`you can only "POST" ArrayBuffer, not using other methods`);
    }

    const fullUrl = `${address}/${urlPath}`;
    // console.debug(`fullUrl=${fullUrl}`)

    const username = this.webdisConfig.username ?? "";
    const password = this.webdisConfig.password ?? "";
    let rsp: Response;
    if (username !== "" && password !== "") {
      rsp = await fetch(fullUrl, {
        method: method,
        headers: {
          Authorization: `Basic ${encodeBasicAuthUtf8(username, password)}`,
        },
        body: content,
      });
    } else if (username === "" && password === "") {
      rsp = await fetch(fullUrl, {
        method: method,
        body: content,
      });
    } else {
      throw Error(
        `your username and password should both be empty or not empty!`
      );
    }
    if (!rsp.ok) {
      throw Error(
        `Webdis request ${method} /${urlPath.split("/")[0]} failed with HTTP ${rsp.status}`
      );
    }
    return rsp;
  }

  async walk(): Promise<Entity[]> {
    let cursor = "0";
    const res: Entity[] = [];
    const matchPrefix = encodeURIComponent(
      `${escapeRedisGlob(this.remoteBaseDir)}/`
    );
    do {
      const command = `SCAN/${cursor}/MATCH/rs:fs:v1:${matchPrefix}*:meta/COUNT/1000`;
      const rsp = (await (await this._fetchCommand("GET", command)).json())[
        "SCAN"
      ] as [string, string[]];
      // console.debug(rsp);
      cursor = rsp[0];
      for (const fullKeyWithMeta of rsp[1]) {
        const realKey = getOrigPath(fullKeyWithMeta, this.remoteBaseDir);
        res.push(await this.stat(realKey));
      }
    } while (cursor !== "0");
    // console.debug(`walk res:`);
    // console.debug(res);
    return res;
  }

  async walkPartial(): Promise<Entity[]> {
    let cursor = "0";
    const res: Entity[] = [];
    const matchPrefix = encodeURIComponent(
      `${escapeRedisGlob(this.remoteBaseDir)}/`
    );
    const command = `SCAN/${cursor}/MATCH/rs:fs:v1:${matchPrefix}*:meta/COUNT/10`; // fewer keys
    const rsp = (await (await this._fetchCommand("GET", command)).json())[
      "SCAN"
    ] as [string, string[]];
    // console.debug(rsp);
    cursor = rsp[0];
    for (const fullKeyWithMeta of rsp[1]) {
      const realKey = getOrigPath(fullKeyWithMeta, this.remoteBaseDir);
      res.push(await this.stat(realKey));
    }
    // no need to loop over cursor
    // console.debug(`walk res:`);
    // console.debug(res);
    return res;
  }

  async stat(key: string): Promise<Entity> {
    const fullKey = getWebdisPath(key, this.remoteBaseDir);
    return await this._statFromRaw(fullKey);
  }

  async _statFromRaw(key: string): Promise<Entity> {
    // console.debug(`_statFromRaw on ${key}`);
    const command = `HGETALL/${key}:meta`;
    const rsp = (await (await this._fetchCommand("GET", command)).json())[
      "HGETALL"
    ] as Record<string, string>;
    // console.debug(`rsp: ${JSON.stringify(rsp, null, 2)}`);
    if (isEqual(rsp, {})) {
      // empty!
      throw Error(`key ${key} doesn't exist!`);
    }
    const realKey = getOrigPath(key, this.remoteBaseDir);
    const parsedMtime =
      rsp["mtime"] !== undefined ? Number.parseInt(rsp["mtime"], 10) : undefined;
    const safeMtime =
      parsedMtime !== undefined && !Number.isNaN(parsedMtime)
        ? parsedMtime
        : undefined;
    const parsedSize =
      rsp["size"] !== undefined ? Number.parseInt(rsp["size"], 10) : 0;
    const safeSize = !Number.isNaN(parsedSize) ? parsedSize : 0;
    return {
      key: realKey,
      keyRaw: realKey,
      mtimeCli: safeMtime,
      mtimeSvr: safeMtime,
      size: safeSize,
      sizeRaw: safeSize,
    };
  }

  async mkdir(key: string, mtime?: number, ctime?: number): Promise<Entity> {
    let command = `HSET/${getWebdisPath(key, this.remoteBaseDir)}:meta/size/0`;
    if (mtime !== undefined && mtime !== 0) {
      command = `${command}/mtime/${mtime}`;
    }
    if (ctime !== undefined && ctime !== 0) {
      command = `${command}/ctime/${ctime}`;
    }
    await (await this._fetchCommand("GET", command)).json();
    return await this.stat(key);
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    const fullKey = getWebdisPath(key, this.remoteBaseDir);

    // content first so metadata never points to stale/missing payload
    const setJson = (
      content.byteLength === 0
        ? await (
            await this._fetchCommand("GET", `SET/${fullKey}:content/`)
          ).json()
        : await (
            await this._fetchCommand("PUT", `SET/${fullKey}:content`, content)
          ).json()
    ) as { SET?: [boolean, string] };
    if (Array.isArray(setJson?.["SET"]) && setJson["SET"][0] === false) {
      throw Error(
        `Webdis SET failed for ${key}: ${String(setJson["SET"][1] ?? "unknown error")}`
      );
    }

    // meta
    let command1 = `HSET/${fullKey}:meta/size/${content.byteLength}`;
    if (mtime !== undefined && mtime !== 0) {
      command1 = `${command1}/mtime/${mtime}`;
    }
    if (ctime !== undefined && ctime !== 0) {
      command1 = `${command1}/ctime/${ctime}`;
    }
    await (await this._fetchCommand("GET", command1)).json();

    // fetch meta
    return await this.stat(key);
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    const fullKey = getWebdisPath(key, this.remoteBaseDir);
    const command = `GET/${fullKey}:content?type=${DEFAULT_CONTENT_TYPE}`;
    const rsp = await (await this._fetchCommand("GET", command)).arrayBuffer();
    return rsp;
  }

  override supportsChunkedWrite(): boolean {
    return true;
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
    const fullKey = getWebdisPath(key, this.remoteBaseDir);
    const tempSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const tempContentKey = `${fullKey}:tmp:${tempSuffix}`;

    try {
      let uploadedBytes = 0;
      for await (const chunkBuf of rechunkAsyncIterable(
        chunks,
        DEFAULT_STREAM_CHUNK_SIZE
      )) {
        if (chunkBuf.byteLength === 0) {
          continue;
        }
        const appJson = (await (
          await this._fetchCommand(
            "PUT",
            `APPEND/${tempContentKey}`,
            bufferToArrayBuffer(chunkBuf)
          )
        ).json()) as { APPEND?: number };
        if (typeof appJson?.["APPEND"] !== "number") {
          throw Error(
            `Webdis APPEND failed for ${key}: ${JSON.stringify(appJson)}`
          );
        }
        uploadedBytes += chunkBuf.byteLength;
      }

      if (uploadedBytes === 0) {
        const setJson = (await (
          await this._fetchCommand("GET", `SET/${tempContentKey}/`)
        ).json()) as { SET?: [boolean, string] };
        if (Array.isArray(setJson?.["SET"]) && setJson["SET"][0] === false) {
          throw Error(`Webdis empty SET failed for ${key}`);
        }
      }

      if (uploadedBytes !== totalSize) {
        throw Error(
          `Webdis chunked size mismatch for ${key}: expected ${totalSize}, got ${uploadedBytes}`
        );
      }

      const renJson = (await (
        await this._fetchCommand(
          "PUT",
          `RENAME/${tempContentKey}/${fullKey}:content`
        )
      ).json()) as { RENAME?: [boolean, string] };
      if (Array.isArray(renJson?.["RENAME"]) && renJson["RENAME"][0] === false) {
        throw Error(
          `Webdis RENAME failed for ${key}: ${String(renJson["RENAME"][1] ?? "")}`
        );
      }

      let metaCmd = `HSET/${fullKey}:meta/size/${totalSize}`;
      if (mtime !== undefined && mtime !== 0) {
        metaCmd = `${metaCmd}/mtime/${mtime}`;
      }
      if (ctime !== undefined && ctime !== 0) {
        metaCmd = `${metaCmd}/ctime/${ctime}`;
      }
      await (await this._fetchCommand("GET", metaCmd)).json();

      return await this.stat(key);
    } catch (err) {
      try {
        await this._fetchCommand("PUT", `DEL/${tempContentKey}`);
      } catch {
        // best-effort cleanup
      }
      throw err;
    }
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
    const fullKey = getWebdisPath(key, this.remoteBaseDir);
    let offset = 0;
    while (offset < totalSize) {
      const end = Math.min(offset + chunkSize, totalSize) - 1;
      const command = `GETRANGE/${fullKey}:content/${offset}/${end}?type=${DEFAULT_CONTENT_TYPE}`;
      const ab = await (await this._fetchCommand("GET", command)).arrayBuffer();
      const arr = new Uint8Array(ab);
      if (arr.byteLength === 0) {
        throw Error(`Webdis GETRANGE returned 0 bytes for ${key}`);
      }
      yield arr;
      offset += arr.byteLength;
    }
  }

  async rename(key1: string, key2: string): Promise<void> {
    const fullKey1 = getWebdisPath(key1, this.remoteBaseDir);
    const fullKey2 = getWebdisPath(key2, this.remoteBaseDir);
    const commandContent = `RENAME/${fullKey1}:content/${fullKey2}:content`;
    await this._fetchCommand("PUT", commandContent);
    const commandMeta = `RENAME/${fullKey1}:meta/${fullKey2}:meta`;
    await this._fetchCommand("PUT", commandMeta);
  }

  async rm(key: string): Promise<void> {
    const fullKey = getWebdisPath(key, this.remoteBaseDir);
    const command = `DEL/${fullKey}:meta/${fullKey}:content`;
    const rsp = (await (await this._fetchCommand("PUT", command)).json())[
      "DEL"
    ];
  }

  async checkConnect(
    callbackFunc?: CheckConnectCallbackFunc
  ): Promise<boolean> {
    try {
      const k = await (
        await this._fetchCommand("GET", "PING/helloworld")
      ).json();
      if (!isEqual(k, { PING: "helloworld" })) {
        throw Error(`no correct ping response`);
      }
    } catch (err: unknown) {
      console.error(err);
      callbackFunc?.(err);
      return false;
    }
    return await this.checkConnectCommonOps(callbackFunc);
    // return true;
  }

  async getUserDisplayName(): Promise<string> {
    return this.webdisConfig.username || "<no usernme>";
  }

  async revokeAuth(): Promise<void> {
    throw new Error("Method not implemented.");
  }

  allowEmptyFile(): boolean {
    return true;
  }
}

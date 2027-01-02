import { Dropbox, DropboxAuth } from "dropbox";
import type { DropboxResponse, DropboxResponseError, files } from "dropbox";
import random from "lodash/random";
import { requestUrl } from "obsidian";
import {
  COMMAND_CALLBACK_DROPBOX,
  type CheckConnectCallbackFunc,
  DROPBOX_APP_KEY,
  type DropboxConfig,
  type Entity,
  type ErrorCallbackFunc,
  OAUTH2_FORCE_EXPIRE_MILLISECONDS,
  type SaveConfigFunc,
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
  getFolderLevels,
  getParentFolder,
  headersToRecord,
} from "./misc";

export { Dropbox } from "dropbox";

export { DEFAULT_DROPBOX_CONFIG } from "./baseTypes";

const getDropboxPath = (fileOrFolderPath: string, remoteBaseDir: string) => {
  let key = fileOrFolderPath;
  if (fileOrFolderPath === "/" || fileOrFolderPath === "") {
    // special
    key = `/${remoteBaseDir}`;
  } else if (fileOrFolderPath.startsWith("/")) {
    console.warn(
      `why the path ${fileOrFolderPath} starts with '/'? but we just go on.`
    );
    key = `/${remoteBaseDir}${fileOrFolderPath}`;
  } else {
    key = `/${remoteBaseDir}/${fileOrFolderPath}`;
  }
  if (key.endsWith("/")) {
    key = key.slice(0, key.length - 1);
  }
  return key;
};

const getNormPath = (fileOrFolderPath: string, remoteBaseDir: string) => {
  if (
    !(
      fileOrFolderPath === `/${remoteBaseDir}` ||
      fileOrFolderPath.startsWith(`/${remoteBaseDir}/`)
    )
  ) {
    throw Error(
      `"${fileOrFolderPath}" doesn't starts with "/${remoteBaseDir}/"`
    );
  }
  return fileOrFolderPath.slice(`/${remoteBaseDir}/`.length);
};

const fromDropboxItemToEntity = (
  x:
    | files.FileMetadataReference
    | files.FolderMetadataReference
    | files.DeletedMetadataReference,
  remoteBaseDir: string
): Entity => {
  let key = getNormPath(x.path_display!, remoteBaseDir);
  if (x[".tag"] === "folder" && !key.endsWith("/")) {
    key = `${key}/`;
  }

  if (x[".tag"] === "folder") {
    return {
      key: key,
      keyRaw: key,
      size: 0,
      sizeRaw: 0,
    } as Entity;
  } else if (x[".tag"] === "file") {
    const mtimeCli = Date.parse(x.client_modified).valueOf();
    const mtimeSvr = Date.parse(x.server_modified).valueOf();
    return {
      key: key,
      keyRaw: key,
      mtimeCli: mtimeCli,
      mtimeSvr: mtimeSvr,
      size: x.size,
      sizeRaw: x.size,
      hash: x.content_hash,
    } as Entity;
  } else {
    // x[".tag"] === "deleted"
    throw Error("do not support deleted tag");
  }
};

/**
 * https://github.com/remotely-save/remotely-save/issues/567
 * https://www.dropboxforum.com/t5/Dropbox-API-Support-Feedback/Case-Sensitivity-in-API-2/td-p/191279
 * @param entities
 */
export const fixEntityListCasesInplace = (
  entities: { key?: string; keyRaw?: string }[]
) => {
  for (const iterator of entities) {
    if (iterator.key === undefined) {
      throw Error(`dropbox list should all have key, but meet undefined`);
    }
  }

  entities.sort((a, b) => a.key!.length - b.key!.length);
  // console.log(JSON.stringify(entities,null,2));

  const caseMapping: Record<string, string> = { "": "" };
  for (const e of entities) {
    // console.log(`looking for: ${JSON.stringify(e, null, 2)}`);

    let parentFolder = getParentFolder(e.key!);
    if (parentFolder === "/") {
      parentFolder = "";
    }
    const parentFolderLower = parentFolder.toLocaleLowerCase();
    const segs = e.key!.split("/");
    if (e.key!.endsWith("/")) {
      // folder
      if (caseMapping.hasOwnProperty(parentFolderLower)) {
        const newKey = `${caseMapping[parentFolderLower]}${segs
          .slice(-2)
          .join("/")}`;
        caseMapping[newKey.toLocaleLowerCase()] = newKey;
        e.key = newKey;
        if (e.keyRaw !== undefined) {
          e.keyRaw = newKey;
        }
        // console.log(JSON.stringify(caseMapping,null,2));
        // continue;
      } else {
        throw Error(`${parentFolder} doesn't have cases record??`);
      }
    } else {
      // file
      if (caseMapping.hasOwnProperty(parentFolderLower)) {
        const newKey = `${caseMapping[parentFolderLower]}${segs
          .slice(-1)
          .join("/")}`;
        e.key = newKey;
        if (e.keyRaw !== undefined) {
          e.keyRaw = newKey;
        }
        // continue;
      } else {
        throw Error(`${parentFolder} doesn't have cases record??`);
      }
    }
  }

  return entities;
};

////////////////////////////////////////////////////////////////////////////////
// Other usual common methods
////////////////////////////////////////////////////////////////////////////////

interface ErrSubType {
  error: {
    retry_after: number;
  };
}

const isDropboxPathNotFoundError = (err: unknown): boolean => {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const e = err as {
    status?: unknown;
    error?: {
      error_summary?: unknown;
      error?: {
        ".tag"?: unknown;
        path_lookup?: { ".tag"?: unknown };
      };
    };
  };
  if (e.status !== 409) {
    return false;
  }
  const summary =
    typeof e.error?.error_summary === "string" ? e.error.error_summary : "";
  if (summary.startsWith("path_lookup/not_found")) {
    return true;
  }
  return (
    e.error?.error?.[".tag"] === "path_lookup" &&
    e.error?.error?.path_lookup?.[".tag"] === "not_found"
  );
};

const isDropboxTooManyWriteOperationsError = (err: unknown): boolean => {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const e = err as {
    status?: unknown;
    error?: {
      error_summary?: unknown;
      error?: { ".tag"?: unknown };
    };
  };
  if (e.status !== 409) {
    return false;
  }
  const summary =
    typeof e.error?.error_summary === "string" ? e.error.error_summary : "";
  return (
    summary.startsWith("too_many_write_operations") ||
    e.error?.error?.[".tag"] === "too_many_write_operations"
  );
};

async function retryReq<T>(
  reqFunc: () => Promise<DropboxResponse<T>>,
  extraHint = ""
): Promise<DropboxResponse<T> | undefined> {
  const waitSeconds = [1, 2, 4, 8]; // hard code exponential backoff
  for (let idx = 0; idx < waitSeconds.length; ++idx) {
    try {
      if (idx !== 0) {
        console.warn(
          `${extraHint === "" ? "" : extraHint + ": "}The ${
            idx + 1
          }-th try starts at time ${Date.now()}`
        );
      }
      return await reqFunc();
    } catch (e: unknown) {
      const err = e as DropboxResponseError<ErrSubType>;
      if (err.status === undefined) {
        // then the err is not DropboxResponseError
        throw err;
      }
      const isTooManyWriteOps = isDropboxTooManyWriteOperationsError(err);
      if (err.status !== 429 && !isTooManyWriteOps) {
        // then the err is not "too many requests / write operations", give up
        throw err;
      }

      if (idx === waitSeconds.length - 1) {
        // the last retry also failed, give up
        throw new Error(
          `${
            extraHint === "" ? "" : extraHint + ": "
          }"${err.status} too many requests/write_operations", after retrying for ${
            idx + 1
          } times still failed.`
        );
      }

      const headers = err.headers ? headersToRecord(err.headers) : {};
      const svrSec =
        err.error?.error?.retry_after ||
        Number.parseInt(headers["retry-after"] || "1") ||
        1;
      const fallbackSec = waitSeconds[idx];
      const secMin = Math.max(svrSec, fallbackSec);
      const secMax = Math.max(secMin * 1.8, 2);
      console.warn(
        `${
          extraHint === "" ? "" : extraHint + ": "
        }We have "429 too many requests" error of ${
          idx + 1
        }-th try, at time ${Date.now()}, and wait for ${secMin} ~ ${secMax} seconds to retry. Original info: ${JSON.stringify(
          err.error,
          null,
          2
        )}`
      );
      await delay(random(secMin * 1000, secMax * 1000));
    }
  }
}

////////////////////////////////////////////////////////////////////////////////
// Dropbox authorization using PKCE
// see https://dropbox.tech/developers/pkce--what-and-why-
////////////////////////////////////////////////////////////////////////////////

export const getAuthUrlAndVerifier = async (
  appKey: string,
  needManualPatse = false
) => {
  const auth = new DropboxAuth({
    clientId: appKey,
  });

  const callback = needManualPatse
    ? undefined
    : `obsidian://${COMMAND_CALLBACK_DROPBOX}`;
  const authUrl = (
    await auth.getAuthenticationUrl(
      callback as unknown as string,
      undefined,
      "code",
      "offline",
      undefined,
      "none",
      true
    )
  ).toString();
  const verifier = auth.getCodeVerifier();
  return {
    authUrl: authUrl,
    verifier: verifier,
  };
};

export interface DropboxSuccessAuthRes {
  access_token: string;
  token_type: "bearer";
  expires_in: string;
  refresh_token?: string;
  scope?: string;
  uid?: string;
  account_id?: string;
}

export const sendAuthReq = async (
  appKey: string,
  verifier: string,
  authCode: string,
  errorCallBack?: ErrorCallbackFunc
) => {
  try {
    const resp1 = await fetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({
        code: authCode,
        grant_type: "authorization_code",
        code_verifier: verifier,
        client_id: appKey,
        redirect_uri: `obsidian://${COMMAND_CALLBACK_DROPBOX}`,
      }),
    });
    const resp2 = (await resp1.json()) as DropboxSuccessAuthRes;
    return resp2;
  } catch (e) {
    console.error(e);
    if (errorCallBack !== undefined) {
      await errorCallBack(e);
    }
  }
};

export const sendRefreshTokenReq = async (
  appKey: string,
  refreshToken: string
) => {
  try {
    console.info("start auto getting refreshed Dropbox access token.");
    const resp1 = await fetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: appKey,
      }),
    });
    const resp2 = (await resp1.json()) as DropboxSuccessAuthRes;
    console.info("finish auto getting refreshed Dropbox access token.");
    return resp2;
  } catch (e) {
    console.error(e);
    throw e;
  }
};

export const setConfigBySuccessfullAuthInplace = async (
  config: DropboxConfig,
  authRes: DropboxSuccessAuthRes,
  saveUpdatedConfigFunc: SaveConfigFunc | undefined
) => {
  console.info("start updating local info of Dropbox token");

  config.accessToken = authRes.access_token;
  config.accessTokenExpiresInSeconds = Number.parseInt(authRes.expires_in);
  config.accessTokenExpiresAtTime =
    Date.now() + Number.parseInt(authRes.expires_in) * 1000 - 10 * 1000;

  // manually set it expired after 80 days;
  config.credentialsShouldBeDeletedAtTime =
    Date.now() + OAUTH2_FORCE_EXPIRE_MILLISECONDS;

  if (authRes.refresh_token !== undefined) {
    config.refreshToken = authRes.refresh_token;
    config.accountID = authRes.account_id!;
  }

  if (saveUpdatedConfigFunc !== undefined) {
    await saveUpdatedConfigFunc();
  }

  console.info("finish updating local info of Dropbox token");
};

////////////////////////////////////////////////////////////////////////////////
// real exported interface
////////////////////////////////////////////////////////////////////////////////

export class FakeFsDropbox extends FakeFs {
  kind: "dropbox";
  dropboxConfig: DropboxConfig;
  remoteBaseDir: string;
  saveUpdatedConfigFunc: SaveConfigFunc;
  dropbox!: Dropbox;
  vaultFolderExists: boolean;
  foldersCreatedBefore: Set<string>;

  constructor(
    dropboxConfig: DropboxConfig,
    vaultName: string,
    saveUpdatedConfigFunc: SaveConfigFunc
  ) {
    super();
    this.kind = "dropbox";
    this.dropboxConfig = dropboxConfig;
    this.remoteBaseDir = this.dropboxConfig.remoteBaseDir || vaultName || "";
    this.saveUpdatedConfigFunc = saveUpdatedConfigFunc;
    this.vaultFolderExists = false;
    this.foldersCreatedBefore = new Set();
  }

  async _init() {
    // check token
    if (
      this.dropboxConfig.accessToken === "" ||
      this.dropboxConfig.refreshToken === ""
    ) {
      throw Error("The user has not manually auth yet.");
    }
    const currentTs = Date.now();
    const customHeaders = {
      "Cache-Control": "no-cache",
    };
    if (this.dropboxConfig.accessTokenExpiresAtTime > currentTs) {
      this.dropbox = new Dropbox({
        accessToken: this.dropboxConfig.accessToken,
        customHeaders: customHeaders,
      });
    } else {
      if (this.dropboxConfig.refreshToken === "") {
        throw Error(
          "We need to automatically refresh token but none is stored."
        );
      }
      const resp = await sendRefreshTokenReq(
        this.dropboxConfig.clientID,
        this.dropboxConfig.refreshToken
      );

      setConfigBySuccessfullAuthInplace(
        this.dropboxConfig,
        resp,
        this.saveUpdatedConfigFunc
      );
      this.dropbox = new Dropbox({
        accessToken: this.dropboxConfig.accessToken,
        customHeaders: customHeaders,
      });
    }

    // check vault folder
    // console.info(`checking remote has folder /${this.remoteBaseDir}`);
    if (this.vaultFolderExists) {
      // console.info(`already checked, /${this.remoteBaseDir} exist before`)
    } else {
      const res = await this.dropbox.filesListFolder({
        path: "",
        recursive: false,
      });
      for (const item of res.result.entries) {
        if (item.path_display === `/${this.remoteBaseDir}`) {
          this.vaultFolderExists = true;
          break;
        }
      }
      if (!this.vaultFolderExists) {
        console.info(`remote does not have folder /${this.remoteBaseDir}`);

        await this.dropbox.filesCreateFolderV2({
          path: `/${this.remoteBaseDir}`,
        });
        console.info(`remote folder /${this.remoteBaseDir} created`);
        this.vaultFolderExists = true;
      } else {
        // console.info(`remote folder /${this.remoteBaseDir} exists`);
      }
    }

    return this;
  }

  async walk(): Promise<Entity[]> {
    return await this._walk(false);
  }

  async walkPartial(): Promise<Entity[]> {
    return await this._walk(true);
  }

  async _walk(partial: boolean): Promise<Entity[]> {
    await this._init();

    let res = await this.dropbox.filesListFolder({
      path: `/${this.remoteBaseDir}`,
      recursive: !partial,
      include_deleted: false,
      limit: partial ? 10 : 1000,
    });
    if (res.status !== 200) {
      throw Error(JSON.stringify(res));
    }
    // console.info(res);

    const contents = res.result.entries;
    const unifiedContents = contents
      .filter((x) => x[".tag"] !== "deleted")
      .filter((x) => x.path_display !== `/${this.remoteBaseDir}`)
      .map((x) => fromDropboxItemToEntity(x, this.remoteBaseDir));

    if (!partial) {
      while (res.result.has_more) {
        res = await this.dropbox.filesListFolderContinue({
          cursor: res.result.cursor,
        });
        if (res.status !== 200) {
          throw Error(JSON.stringify(res));
        }

        const contents2 = res.result.entries;
        const unifiedContents2 = contents2
          .filter((x) => x[".tag"] !== "deleted")
          .filter((x) => x.path_display !== `/${this.remoteBaseDir}`)
          .map((x) => fromDropboxItemToEntity(x, this.remoteBaseDir));
        unifiedContents.push(...unifiedContents2);
      }
    }

    fixEntityListCasesInplace(unifiedContents);

    return unifiedContents;
  }

  async stat(key: string): Promise<Entity> {
    await this._init();
    return await this._statFromRoot(getDropboxPath(key, this.remoteBaseDir));
  }

  async _statFromRoot(key: string): Promise<Entity> {
    // if (key === "" || key === "/") {
    //   // filesGetMetadata doesn't support root folder
    //   // we instead try to list files
    //   // if no error occurs, we ensemble a fake result.
    //   const rsp = await retryReq(() =>
    //     client.dropbox.filesListFolder({
    //       path: `/${client.key}`,
    //       recursive: false, // don't need to recursive here
    //     })
    //   );
    //   if (rsp.status !== 200) {
    //     throw Error(JSON.stringify(rsp));
    //   }
    //   return {
    //     key: remotePath,
    //     lastModified: undefined,
    //     size: 0,
    //     remoteType: "dropbox",
    //     etag: undefined,
    //   } as Entity;
    // }

    const rsp = await retryReq(() =>
      this.dropbox.filesGetMetadata({
        path: key,
      })
    );
    if (rsp === undefined) {
      throw Error("dropbox.filesGetMetadata undefinded");
    }
    if (rsp.status !== 200) {
      throw Error(JSON.stringify(rsp));
    }
    return fromDropboxItemToEntity(rsp.result, this.remoteBaseDir);
  }

  async mkdir(key: string, mtime?: number, ctime?: number): Promise<Entity> {
    if (!key.endsWith("/")) {
      throw Error(`you should not call mkdir on ${key}`);
    }
    await this._init();

    const uploadFile = getDropboxPath(key, this.remoteBaseDir);

    return await this._mkdirFromRoot(uploadFile, mtime, ctime);
  }

  async _mkdirFromRoot(
    key: string,
    mtime?: number,
    ctime?: number
  ): Promise<Entity> {
    if (this.foldersCreatedBefore?.has(key)) {
      // created, pass
    } else {
      try {
        await retryReq(
          () =>
            this.dropbox.filesCreateFolderV2({
              path: key,
            }),
          key // just a hint
        );
        this.foldersCreatedBefore?.add(key);
      } catch (e: unknown) {
        const err = e as DropboxResponseError<files.CreateFolderError>;
        if (err.status === undefined) {
          throw err;
        }
        if (err.status === 409) {
          // pass
          this.foldersCreatedBefore?.add(key);
        } else {
          throw err;
        }
      }
    }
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
    const uploadFile = getDropboxPath(key, this.remoteBaseDir);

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
    const mtimeFixed = Math.floor(mtime / 1000.0) * 1000;
    const ctimeFixed = Math.floor(ctime / 1000.0) * 1000;
    const mtimeStr = new Date(mtimeFixed)
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z");

    // in dropbox, we don't need to create folders before uploading! cool!
    // Official Dropbox single-request /files/upload limit is 150 MiB; use upload sessions for >=100 MiB buffers (#1190)
    const DROPBOX_SESSION_THRESHOLD = 100 * 1024 * 1024; // 100 MiB
    const DROPBOX_SESSION_CHUNK_SIZE = 8 * 1024 * 1024; // 8 MiB (2 x 4 MiB Dropbox block multiple)
    if (content.byteLength >= DROPBOX_SESSION_THRESHOLD) {
      const sliceGen = async function* (): AsyncGenerator<Uint8Array> {
        const arr = new Uint8Array(content);
        for (
          let offset = 0;
          offset < arr.byteLength;
          offset += DROPBOX_SESSION_CHUNK_SIZE
        ) {
          yield arr.subarray(
            offset,
            Math.min(offset + DROPBOX_SESSION_CHUNK_SIZE, arr.byteLength)
          );
        }
      };
      return await this._uploadStreamBySessionFromRoot(
        key,
        sliceGen(),
        content.byteLength,
        mtime,
        origKey
      );
    }

    await retryReq(
      () =>
        this.dropbox.filesUpload({
          path: key,
          contents: content,
          mode: {
            ".tag": "overwrite",
          },
          client_modified: mtimeStr,
        }),
      origKey // hint
    );

    // we want to mark that parent folders are created
    if (this.foldersCreatedBefore !== undefined) {
      const dirs = getFolderLevels(origKey).map((x) =>
        getDropboxPath(x, this.remoteBaseDir)
      );
      for (const dir of dirs) {
        this.foldersCreatedBefore?.add(dir);
      }
    }
    return await this._statFromRoot(key);
  }

  async _uploadStreamBySessionFromRoot(
    remoteKey: string,
    chunks: AsyncIterable<Uint8Array>,
    totalSize: number,
    mtime: number,
    origKey: string
  ): Promise<Entity> {
    const mtimeFixed = Math.floor(mtime / 1000.0) * 1000;
    const mtimeStr = new Date(mtimeFixed)
      .toISOString()
      .replace(/\.\d{3}Z$/, "Z");

    // Align intermediate upload session chunks to 8 MiB (2 x 2^22 = 8,388,608 bytes),
    // matching Dropbox's native 4 MiB (2^22) storage/content_hash block multiple.
    const DROPBOX_SESSION_CHUNK_SIZE = 8 * 1024 * 1024;
    let sessionId: string | undefined = undefined;
    let offset = 0;
    let pendingChunk: Uint8Array | undefined = undefined;
    let committedMeta: files.FileMetadataReference | undefined = undefined;

    for await (const nextChunk of rechunkAsyncIterable(
      chunks,
      DROPBOX_SESSION_CHUNK_SIZE
    )) {
      if (nextChunk.byteLength === 0) {
        continue;
      }
      if (pendingChunk === undefined) {
        pendingChunk = nextChunk;
        continue;
      }

      const toSend = pendingChunk;
      pendingChunk = nextChunk;

      if (sessionId === undefined) {
        const startRsp = await retryReq(
          () =>
            this.dropbox.filesUploadSessionStart({
              close: false,
              contents: bufferToArrayBuffer(toSend),
            }),
          origKey
        );
        if (startRsp === undefined) {
          throw new Error(`Dropbox filesUploadSessionStart returned undefined`);
        }
        sessionId = startRsp.result.session_id;
        offset += toSend.byteLength;
      } else {
        const currentOffset = offset;
        await retryReq(
          () =>
            this.dropbox.filesUploadSessionAppendV2({
              cursor: {
                session_id: sessionId!,
                offset: currentOffset,
              },
              close: false,
              contents: bufferToArrayBuffer(toSend),
            }),
          origKey
        );
        offset += toSend.byteLength;
      }
    }

    const finalChunk = pendingChunk ?? new Uint8Array(0);
    if (sessionId === undefined) {
      // Single-chunk stream (< 8 MiB): single filesUpload
      const upRsp = await retryReq(
        () =>
          this.dropbox.filesUpload({
            path: remoteKey,
            contents: bufferToArrayBuffer(finalChunk),
            mode: {
              ".tag": "overwrite",
            },
            client_modified: mtimeStr,
          }),
        origKey
      );
      if (upRsp?.result !== undefined) {
        committedMeta = {
          ".tag": "file",
          ...upRsp.result,
        };
      }
      offset += finalChunk.byteLength;
    } else {
      const finishOffset = offset;
      const finishRsp = await retryReq(
        () =>
          this.dropbox.filesUploadSessionFinish({
            cursor: {
              session_id: sessionId!,
              offset: finishOffset,
            },
            commit: {
              path: remoteKey,
              mode: {
                ".tag": "overwrite",
              },
              client_modified: mtimeStr,
            },
            contents: bufferToArrayBuffer(finalChunk),
          }),
        origKey
      );
      if (finishRsp?.result !== undefined) {
        committedMeta = {
          ".tag": "file",
          ...finishRsp.result,
        };
      }
      offset += finalChunk.byteLength;
    }

    if (offset !== totalSize) {
      throw new Error(
        `Dropbox session upload size mismatch for ${origKey}: expected ${totalSize}, got ${offset}`
      );
    }

    if (this.foldersCreatedBefore !== undefined) {
      const dirs = getFolderLevels(origKey).map((x) =>
        getDropboxPath(x, this.remoteBaseDir)
      );
      for (const dir of dirs) {
        this.foldersCreatedBefore?.add(dir);
      }
    }
    if (committedMeta !== undefined) {
      return fromDropboxItemToEntity(committedMeta, this.remoteBaseDir);
    }
    return await this._statFromRoot(remoteKey);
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
    _ctime: number
  ): Promise<Entity> {
    if (key.endsWith("/")) {
      throw Error(`you should not call writeFileStream on ${key}`);
    }
    await this._init();
    const uploadFile = getDropboxPath(key, this.remoteBaseDir);
    return await this._uploadStreamBySessionFromRoot(
      uploadFile,
      chunks,
      totalSize,
      mtime,
      key
    );
  }

  override async *readFileChunks(
    key: string,
    totalSize: number,
    chunkSize: number = DEFAULT_STREAM_CHUNK_SIZE
  ): AsyncGenerator<Uint8Array> {
    if (key.endsWith("/")) {
      throw new Error(`you should not call readFileChunks on folder ${key}`);
    }
    if (totalSize === 0) {
      return;
    }
    await this._init();
    const remoteKey = getDropboxPath(key, this.remoteBaseDir);
    const apiArgHeader = JSON.stringify({ path: remoteKey }).replace(
      /[\u007f-\uffff]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`
    );

    let offset = 0;
    while (offset < totalSize) {
      const end = Math.min(offset + chunkSize, totalSize) - 1;
      const expectedLen = end - offset + 1;
      const reqHeaders: Record<string, string> = {
        Authorization: `Bearer ${this.dropboxConfig.accessToken}`,
        "Dropbox-API-Arg": apiArgHeader,
        Range: `bytes=${offset}-${end}`,
        "Cache-Control": "no-cache",
      };

      let ab: ArrayBuffer | undefined = undefined;
      const waitSeconds = [1, 2, 4, 8];
      for (let attempt = 0; attempt < waitSeconds.length; attempt++) {
        if (VALID_REQURL) {
          const rsp = await requestUrl({
            url: "https://content.dropboxapi.com/2/files/download",
            method: "POST",
            headers: reqHeaders,
            throw: false,
          });
          if (rsp.status === 429 && attempt < waitSeconds.length - 1) {
            const retrySec =
              Number.parseInt(
                rsp.headers["retry-after"] ||
                  rsp.headers["Retry-After"] ||
                  `${waitSeconds[attempt]}`
              ) || waitSeconds[attempt];
            await delay(retrySec * 1000);
            continue;
          }
          if (rsp.status < 200 || rsp.status >= 300) {
            throw new Error(
              `Dropbox Range download failed (${rsp.status}) for ${key}: ${rsp.text}`
            );
          }
          ab = rsp.arrayBuffer;
          break;
        } else {
          const rsp = await fetch(
            "https://content.dropboxapi.com/2/files/download",
            {
              method: "POST",
              headers: reqHeaders,
            }
          );
          if (rsp.status === 429 && attempt < waitSeconds.length - 1) {
            await delay(waitSeconds[attempt] * 1000);
            continue;
          }
          if (!rsp.ok) {
            throw new Error(
              `Dropbox Range download failed (${rsp.status}) for ${key}`
            );
          }
          ab = await rsp.arrayBuffer();
          break;
        }
      }

      if (ab === undefined) {
        throw new Error(`Dropbox Range download exhausted retries for ${key}`);
      }
      const arr = new Uint8Array(ab);
      if (
        offset === 0 &&
        arr.byteLength === totalSize &&
        totalSize > expectedLen
      ) {
        yield arr;
        return;
      }
      if (arr.byteLength === 0) {
        throw new Error(`Dropbox Range download returned 0 bytes for ${key}`);
      }
      yield arr;
      offset += arr.byteLength;
    }
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    await this._init();
    if (key.endsWith("/")) {
      throw new Error(`you should not call readFile on folder ${key}`);
    }
    const downloadFile = getDropboxPath(key, this.remoteBaseDir);
    return await this._readFileFromRoot(downloadFile);
  }

  async _readFileFromRoot(key: string): Promise<ArrayBuffer> {
    const rsp = await retryReq(
      () =>
        this.dropbox.filesDownload({
          path: key,
        }),
      `downloadFromRemoteRaw=${key}`
    );
    if (rsp === undefined) {
      throw Error(`unknown rsp from dropbox download: ${rsp}`);
    }
    if (rsp.result.fileBlob !== undefined) {
      // we get a Blob
      return await rsp.result.fileBlob.arrayBuffer();
    } else if (rsp.result.fileBinary !== undefined) {
      // we get a Uint8Array / Buffer
      return bufferToArrayBuffer(rsp.result.fileBinary);
    } else {
      throw Error(`unknown rsp from dropbox download: ${rsp}`);
    }
  }

  async rename(key1: string, key2: string): Promise<void> {
    const remoteFileName1 = getDropboxPath(key1, this.remoteBaseDir);
    const remoteFileName2 = getDropboxPath(key2, this.remoteBaseDir);
    await this._init();
    await retryReq(
      () =>
        this.dropbox.filesMoveV2({
          from_path: remoteFileName1,
          to_path: remoteFileName2,
        }),
      `${key1}=>${key2}` // just a hint here
    );
    this.foldersCreatedBefore?.delete(remoteFileName1);
  }

  async rm(key: string): Promise<void> {
    if (key === "/") {
      return;
    }
    const remoteFileName = getDropboxPath(key, this.remoteBaseDir);

    await this._init();
    try {
      await retryReq(
        () =>
          this.dropbox.filesDeleteV2({
            path: remoteFileName,
          }),
        key // just a hint here
      );
      this.foldersCreatedBefore?.delete(remoteFileName);
    } catch (err) {
      if (isDropboxPathNotFoundError(err)) {
        this.foldersCreatedBefore?.delete(remoteFileName);
        return;
      }
      throw err;
    }
  }

  async checkConnect(
    callbackFunc?: CheckConnectCallbackFunc
  ): Promise<boolean> {
    try {
      await this._init();
      const results = await this._statFromRoot(`/${this.remoteBaseDir}`);
      if (results === undefined) {
        throw Error(`cannot check root vault folder!`);
      }
    } catch (err) {
      console.debug(err);
      callbackFunc?.(err);
      return false;
    }

    return await this.checkConnectCommonOps(callbackFunc);
  }

  async getUserDisplayName() {
    await this._init();
    const acct = await this.dropbox.usersGetCurrentAccount();
    return acct.result.name.display_name;
  }

  async revokeAuth() {
    try {
      await this._init();
      await this.dropbox.authTokenRevoke();
      return true;
    } catch (e) {
      return false;
    }
  }

  allowEmptyFile(): boolean {
    return true;
  }
}

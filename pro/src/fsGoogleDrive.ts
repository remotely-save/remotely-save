// https://developers.google.com/identity/protocols/oauth2/native-app
// https://developers.google.com/identity/protocols/oauth2/javascript-implicit-flow
// https://developers.google.com/identity/protocols/oauth2/web-server

import entries from "lodash/entries";
import * as mime from "mime-types";
import { requestUrl } from "obsidian";
import PQueue from "p-queue";
import {
  type CheckConnectCallbackFunc,
  DEFAULT_CONTENT_TYPE,
  type Entity,
  type SaveConfigFunc,
} from "../../src/baseTypes";
import {
  DEFAULT_STREAM_CHUNK_SIZE,
  FakeFs,
  rechunkAsyncIterable,
} from "../../src/fsAll";
import {
  bufferToArrayBuffer,
  getFolderLevels,
  splitFileSizeToChunkRanges,
  unixTimeToStr,
} from "../../src/misc";
import {
  GOOGLEDRIVE_CLIENT_ID,
  GOOGLEDRIVE_CLIENT_SECRET,
  type GoogleDriveConfig,
} from "./baseTypesPro";

export { DEFAULT_GOOGLEDRIVE_CONFIG } from "./baseTypesPro";

const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
const DEFAULT_GOOGLE_API_BASE_URL = "https://www.googleapis.com";
const DEFAULT_GOOGLE_OAUTH_BASE_URL = "https://oauth2.googleapis.com";
const DRIVE_FILE_FIELDS =
  "kind,fileExtension,md5Checksum,mimeType,parents,size,spaces,id,name,trashed,createdTime,modifiedTime,quotaBytesUsed,originalFilename,fullFileExtension,sha1Checksum,sha256Checksum";

const normalizeBaseUrl = (url: string | undefined, fallback: string): string =>
  (url && url.trim() !== "" ? url.trim() : fallback).replace(/\/+$/, "");

const escapeDriveQueryLiteral = (value: string): string =>
  value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

const asciiSafeJsonStringify = (value: unknown): string =>
  JSON.stringify(value).replace(
    /[\u0080-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`
  );

const buildMultipartRelatedBody = async (
  meta: GoogleDriveFileCreateMetadata,
  content: ArrayBuffer,
  contentType: string
): Promise<{ body: ArrayBuffer; boundary: string }> => {
  const boundary = `rs_gdrive_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
  // RFC 8259 \uXXXX escaping keeps the JSON metadata part pure 7-bit ASCII (100% identical JSON
  // semantics on Google Drive API v3 while avoiding Latin-1 mojibake in MIME splitters like vercel-labs/emulate)
  const metaPart = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${asciiSafeJsonStringify(meta)}\r\n`;
  const mediaHeader = `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`;
  const closeDelimiter = `\r\n--${boundary}--\r\n`;
  const body = await new Blob([
    metaPart,
    mediaHeader,
    content,
    closeDelimiter,
  ]).arrayBuffer();
  return { body, boundary };
};

/**
 * A simplified version of the type
 *
 */
interface File {
  kind?: string;
  driveId?: string;
  fileExtension?: string;
  copyRequiresWriterPermission?: boolean;
  md5Checksum?: string;
  writersCanShare?: boolean;
  viewedByMe?: boolean;
  mimeType?: string;
  parents?: string[];
  thumbnailLink?: string;
  iconLink?: string;
  shared?: boolean;
  headRevisionId?: string;
  webViewLink?: string;
  webContentLink?: string;
  size?: string;
  viewersCanCopyContent?: boolean;
  hasThumbnail?: boolean;
  spaces?: string[];
  folderColorRgb?: string;
  id?: string;
  name?: string;
  description?: string;
  starred?: boolean;
  trashed?: boolean;
  explicitlyTrashed?: boolean;
  createdTime?: string;
  modifiedTime?: string;
  modifiedByMeTime?: string;
  viewedByMeTime?: string;
  sharedWithMeTime?: string;
  quotaBytesUsed?: string;
  version?: string;
  originalFilename?: string;
  ownedByMe?: boolean;
  fullFileExtension?: string;
  isAppAuthorized?: boolean;
  teamDriveId?: string;
  hasAugmentedPermissions?: boolean;
  thumbnailVersion?: string;
  trashedTime?: string;
  modifiedByMe?: boolean;
  permissionIds?: string[];
  resourceKey?: string;
  sha1Checksum?: string;
  sha256Checksum?: string;
}

interface GDEntity extends Entity {
  id: string;
  parentID: string | undefined;
  parentIDPath: string | undefined;
  isFolder: boolean;
}

interface GoogleDriveFileCreateMetadata {
  name: string;
  mimeType?: string;
  modifiedTime?: string;
  createdTime?: string;
  parents?: string[];
}

/**
 * https://developers.google.com/identity/protocols/oauth2/web-server#httprest_7
 * @param refreshToken
 */
export const sendRefreshTokenReq = async (
  refreshToken: string,
  oauthBaseUrl?: string
) => {
  console.debug(`refreshing token`);
  const base = normalizeBaseUrl(oauthBaseUrl, DEFAULT_GOOGLE_OAUTH_BASE_URL);
  const x = await fetch(`${base}/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: GOOGLEDRIVE_CLIENT_ID ?? "",
      client_secret: GOOGLEDRIVE_CLIENT_SECRET ?? "",
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }).toString(),
  });

  if (x.status === 200) {
    const y = await x.json();
    console.debug(`new token obtained`);
    return y;
  } else {
    throw Error(`cannot refresh an access token`);
  }

  // {
  //   "access_token": "1/fFAGRNJru1FTz70BzhT3Zg",
  //   "expires_in": 3920,
  //   "scope": "https://www.googleapis.com/auth/drive.file",
  //   "token_type": "Bearer"
  // }
};

const fromFileToGDEntity = (
  file: File,
  parentID: string,
  parentFolderPath: string | undefined /* for bfs */
) => {
  if (parentID === undefined || parentID === "" || parentID === "root") {
    throw Error(`parentID=${parentID} should not be in fromFileToGDEntity`);
  }

  let keyRaw = file.name!;
  if (
    parentFolderPath !== undefined &&
    parentFolderPath !== "" &&
    parentFolderPath !== "/"
  ) {
    if (!parentFolderPath.endsWith("/")) {
      throw Error(
        `parentFolderPath=${parentFolderPath} should not be in fromFileToGDEntity`
      );
    }
    keyRaw = `${parentFolderPath}${file.name}`;
  }
  const isFolder = file.mimeType === FOLDER_MIME_TYPE;
  if (isFolder) {
    keyRaw = `${keyRaw}/`;
  }

  const parsedSize = isFolder ? 0 : Number.parseInt(file.size ?? "0", 10);
  const safeSize = Number.isNaN(parsedSize) ? 0 : parsedSize;
  const parsedMtime = file.modifiedTime
    ? Date.parse(file.modifiedTime)
    : Date.now();
  const safeMtime = Number.isNaN(parsedMtime) ? Date.now() : parsedMtime;

  return {
    key: keyRaw,
    keyRaw: keyRaw,
    mtimeCli: safeMtime,
    mtimeSvr: safeMtime,
    size: safeSize,
    sizeRaw: safeSize,
    hash: isFolder ? undefined : file.md5Checksum,
    id: file.id!,
    parentID: parentID,
    parentIDPath: parentFolderPath,
    isFolder: isFolder,
  } as GDEntity;
};

const isNewerGDEntity = (candidate: GDEntity, existing: GDEntity): boolean => {
  const candMtime = candidate.mtimeSvr ?? candidate.mtimeCli ?? 0;
  const existMtime = existing.mtimeSvr ?? existing.mtimeCli ?? 0;
  if (candMtime !== existMtime) {
    return candMtime > existMtime;
  }
  return candidate.id > existing.id;
};

export class FakeFsGoogleDrive extends FakeFs {
  kind: string;
  googleDriveConfig: GoogleDriveConfig;
  remoteBaseDir: string;
  apiBaseUrl: string;
  oauthBaseUrl: string;
  vaultFolderExists: boolean;
  saveUpdatedConfigFunc: SaveConfigFunc;

  keyToGDEntity: Record<string, GDEntity>;

  baseDirID: string;
  hasWalked: boolean;

  constructor(
    googleDriveConfig: GoogleDriveConfig,
    vaultName: string,
    saveUpdatedConfigFunc: SaveConfigFunc
  ) {
    super();
    this.kind = "googledrive";
    this.googleDriveConfig = googleDriveConfig;
    this.remoteBaseDir = (
      this.googleDriveConfig.remoteBaseDir ||
      vaultName ||
      ""
    )
      .trim()
      .replace(/^\/+|\/+$/g, "")
      .replace(/\/+/g, "/");
    this.apiBaseUrl = normalizeBaseUrl(
      this.googleDriveConfig.apiBaseUrl,
      DEFAULT_GOOGLE_API_BASE_URL
    );
    this.oauthBaseUrl = normalizeBaseUrl(
      this.googleDriveConfig.oauthBaseUrl,
      DEFAULT_GOOGLE_OAUTH_BASE_URL
    );
    this.vaultFolderExists = false;
    this.saveUpdatedConfigFunc = saveUpdatedConfigFunc;
    this.keyToGDEntity = {};
    this.baseDirID = "";
    this.hasWalked = false;
  }

  async _init() {
    // get accessToken
    await this._getAccessToken();

    // check vault folder exists (supports nested remoteBaseDir segments level-by-level)
    if (!this.vaultFolderExists) {
      const segments = this.remoteBaseDir.split("/").filter((s) => s !== "");
      if (segments.length === 0) {
        throw Error("Google Drive remoteBaseDir cannot be empty");
      }
      let currentParentID = "";
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i];
        const escapedSeg = escapeDriveQueryLiteral(seg);
        const queryExpr =
          i === 0
            ? `name = '${escapedSeg}' and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`
            : `'${escapeDriveQueryLiteral(currentParentID)}' in parents and name = '${escapedSeg}' and mimeType = '${FOLDER_MIME_TYPE}' and trashed = false`;
        const q = encodeURIComponent(queryExpr);
        const url = `${this.apiBaseUrl}/drive/v3/files?q=${q}&pageSize=1000&fields=kind,nextPageToken,files(${DRIVE_FILE_FIELDS})`;
        const k = await fetch(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${await this._getAccessToken()}`,
          },
        });
        if (k.status !== 200) {
          throw Error(
            `cannot query base dir segment ${seg} in init func (status=${k.status}).`
          );
        }
        const k1: { files: File[] } = await k.json();
        // Explicitly verify f.name === seg so emulators that do not filter by `name = ...` in `q` still match accurately
        const matched = (k1.files ?? []).find(
          (f) =>
            f.name === seg &&
            f.mimeType === FOLDER_MIME_TYPE &&
            f.trashed !== true &&
            (i === 0 || (f.parents ?? []).includes(currentParentID))
        );
        if (matched !== undefined && matched.id) {
          currentParentID = matched.id;
        } else {
          console.debug(`we need to create the base dir segment ${seg}`);
          const meta: GoogleDriveFileCreateMetadata = {
            mimeType: FOLDER_MIME_TYPE,
            name: seg,
            ...(i > 0 ? { parents: [currentParentID] } : {}),
          };
          const res = await fetch(`${this.apiBaseUrl}/drive/v3/files`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${await this._getAccessToken()}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(meta),
          });
          if (res.status !== 200 && res.status !== 201) {
            throw Error(
              `cannot create base dir ${this.remoteBaseDir} in init func (status=${res.status}).`
            );
          }
          const res2: File = await res.json();
          currentParentID = res2.id!;
        }
      }
      this.baseDirID = currentParentID;
      this.vaultFolderExists = true;
    }
  }

  async _getAccessToken() {
    if (
      this.googleDriveConfig.accessToken === "" ||
      this.googleDriveConfig.refreshToken === ""
    ) {
      throw Error("The user has not manually auth yet.");
    }

    const ts = Date.now();
    if (this.googleDriveConfig.accessTokenExpiresAtTimeMs > ts) {
      return this.googleDriveConfig.accessToken;
    }
    // refresh
    const k = await sendRefreshTokenReq(
      this.googleDriveConfig.refreshToken,
      this.oauthBaseUrl
    );
    this.googleDriveConfig.accessToken = k.access_token;
    this.googleDriveConfig.accessTokenExpiresInMs = k.expires_in * 1000;
    this.googleDriveConfig.accessTokenExpiresAtTimeMs =
      ts + k.expires_in * 1000 - 60 * 2 * 1000;
    await this.saveUpdatedConfigFunc();
    console.info("Google Drive accessToken updated");
    return this.googleDriveConfig.accessToken;
  }

  /**
   * https://developers.google.com/drive/api/reference/rest/v3/files/list
   */
  async walk(): Promise<Entity[]> {
    await this._init();
    this.hasWalked = false;
    this.keyToGDEntity = {};
    const dedupedAllFiles = new Map<string, GDEntity>();
    const visitedFolderIDs = new Set<string>([this.baseDirID]);

    // bfs
    const queue = new PQueue({
      concurrency: 5, // TODO: make it configurable?
      autoStart: true,
    });
    queue.on("error", (error) => {
      queue.pause();
      queue.clear();
      throw error;
    });

    let parents = [
      {
        id: this.baseDirID, // special init, from already created root folder ID
        folderPath: "",
      },
    ];
    while (parents.length !== 0) {
      const children: typeof parents = [];
      for (const { id, folderPath } of parents) {
        queue.add(async () => {
          const { entities: filesUnderFolder, childFolders } =
            await this._walkFolderInternal(id, folderPath);
          for (const f of filesUnderFolder) {
            const existing = dedupedAllFiles.get(f.keyRaw);
            if (existing === undefined || isNewerGDEntity(f, existing)) {
              dedupedAllFiles.set(f.keyRaw, f);
            }
          }
          for (const child of childFolders) {
            if (!visitedFolderIDs.has(child.id)) {
              visitedFolderIDs.add(child.id);
              children.push(child);
            }
          }
        });
      }
      await queue.onIdle();
      parents = children;
    }

    this.hasWalked = true;
    return [...dedupedAllFiles.values()];
  }

  private async _findExistingChildEntity(
    parentID: string,
    itemName: string,
    parentFolderPath: string,
    expectFolder: boolean
  ): Promise<GDEntity | undefined> {
    const escapedParent = escapeDriveQueryLiteral(parentID);
    const escapedName = escapeDriveQueryLiteral(itemName);
    const mimeClause = expectFolder
      ? `mimeType = '${FOLDER_MIME_TYPE}'`
      : `mimeType != '${FOLDER_MIME_TYPE}'`;
    const q = encodeURIComponent(
      `'${escapedParent}' in parents and name = '${escapedName}' and ${mimeClause} and trashed = false`
    );
    const url = `${this.apiBaseUrl}/drive/v3/files?q=${q}&pageSize=10&fields=kind,files(${DRIVE_FILE_FIELDS})`;
    const res = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${await this._getAccessToken()}`,
      },
    });
    if (res.status !== 200) {
      return undefined;
    }
    const payload: { files?: File[] } = await res.json();
    let bestEntity: GDEntity | undefined = undefined;
    for (const f of payload.files ?? []) {
      if (
        !f.id ||
        f.name !== itemName ||
        f.trashed === true ||
        (expectFolder
          ? f.mimeType !== FOLDER_MIME_TYPE
          : f.mimeType === FOLDER_MIME_TYPE) ||
        !(f.parents ?? []).includes(parentID)
      ) {
        continue;
      }
      const candidate = fromFileToGDEntity(f, parentID, parentFolderPath);
      if (
        bestEntity === undefined ||
        isNewerGDEntity(candidate, bestEntity)
      ) {
        bestEntity = candidate;
      }
    }
    if (!bestEntity) {
      return undefined;
    }
    this.keyToGDEntity[bestEntity.keyRaw] = bestEntity;
    return bestEntity;
  }

  private async _ensureCachedEntityIfUnwalked(key: string): Promise<void> {
    if (this.keyToGDEntity[key] !== undefined || this.hasWalked) {
      return;
    }
    const isFolder = key.endsWith("/");
    const folderLevels = getFolderLevels(key);
    if (isFolder && folderLevels.length === 0) {
      return;
    }
    const ancestorLevels = isFolder
      ? folderLevels.slice(0, -1)
      : folderLevels;
    try {
      const { parentID, parentFolderPath } = await this._resolveParentFolder(
        ancestorLevels,
        key
      );
      const itemName = (isFolder ? key.slice(0, -1) : key).split("/").pop()!;
      await this._findExistingChildEntity(
        parentID,
        itemName,
        parentFolderPath,
        isFolder
      );
    } catch {
      // Fall through so caller throws deterministic "no fileID found"
    }
  }

  private async _resolveParentFolder(
    folderLevels: string[],
    forKey: string
  ): Promise<{ parentID: string; parentFolderPath: string }> {
    if (folderLevels.length === 0) {
      return { parentID: this.baseDirID, parentFolderPath: "" };
    }
    let curParentID = this.baseDirID;
    let curParentPath = "";
    for (const level of folderLevels) {
      const folderKey = `${level}/`;
      const cached = this.keyToGDEntity[folderKey];
      if (cached !== undefined && cached.id) {
        curParentID = cached.id;
        curParentPath = folderKey;
        continue;
      }
      if (!this.hasWalked) {
        const segName = level.split("/").pop()!;
        const found = await this._findExistingChildEntity(
          curParentID,
          segName,
          curParentPath,
          true
        );
        if (found !== undefined && found.id) {
          curParentID = found.id;
          curParentPath = folderKey;
          continue;
        }
      }
      throw Error(
        `parent of ${forKey}: ${folderKey} is not created before??`
      );
    }
    return { parentID: curParentID, parentFolderPath: curParentPath };
  }

  private async _walkFolderInternal(
    parentID: string,
    parentFolderPath: string
  ): Promise<{
    entities: GDEntity[];
    childFolders: Array<{ id: string; folderPath: string }>;
  }> {
    const dedupedOneLevel = new Map<string, GDEntity>();
    const childFolders: Array<{ id: string; folderPath: string }> = [];
    let nextPageToken: string | undefined = undefined;
    if (parentID === undefined || parentID === "" || parentID === "root") {
      // we should never start from root
      // because we encapsulate the vault inside a folder
      throw Error(`something goes wrong walking folder`);
    }
    do {
      const q = encodeURIComponent(
        `'${escapeDriveQueryLiteral(parentID)}' in parents and trashed = false`
      );
      const pageToken =
        nextPageToken !== undefined ? `&pageToken=${nextPageToken}` : "";

      const url: string = `${this.apiBaseUrl}/drive/v3/files?q=${q}&pageSize=1000&fields=kind,nextPageToken,files(${DRIVE_FILE_FIELDS})${pageToken}`;

      const k = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${await this._getAccessToken()}`,
        },
      });
      if (k.status !== 200) {
        throw Error(`cannot walk for parentID=${parentID}`);
      }

      const k1 = await k.json();
      for (const file of (k1.files ?? []) as File[]) {
        const entity = fromFileToGDEntity(file, parentID, parentFolderPath);
        if (entity.isFolder) {
          childFolders.push({
            id: entity.id,
            folderPath: entity.keyRaw,
          });
        }
        const prevCached = this.keyToGDEntity[entity.keyRaw];
        if (
          prevCached === undefined ||
          isNewerGDEntity(entity, prevCached)
        ) {
          this.keyToGDEntity[entity.keyRaw] = entity;
        }
        const prevLevel = dedupedOneLevel.get(entity.keyRaw);
        if (prevLevel === undefined || isNewerGDEntity(entity, prevLevel)) {
          dedupedOneLevel.set(entity.keyRaw, entity);
        }
      }

      nextPageToken = k1.nextPageToken;
    } while (nextPageToken !== undefined);

    return {
      entities: [...dedupedOneLevel.values()],
      childFolders,
    };
  }

  async _walkFolder(parentID: string, parentFolderPath: string) {
    const { entities } = await this._walkFolderInternal(
      parentID,
      parentFolderPath
    );
    return entities;
  }

  async walkPartial(): Promise<Entity[]> {
    await this._init();
    const filesInLevel = await this._walkFolder(this.baseDirID, "");
    return filesInLevel;
  }

  /**
   * https://developers.google.com/drive/api/reference/rest/v3/files/get
   * https://developers.google.com/drive/api/guides/fields-parameter
   */
  async stat(key: string): Promise<Entity> {
    await this._init();
    await this._ensureCachedEntityIfUnwalked(key);

    // TODO: we already have a cache, should we call again?
    const cachedEntity = this.keyToGDEntity[key];
    const fileID = cachedEntity?.id;
    if (cachedEntity === undefined || fileID === undefined) {
      throw Error(`no fileID found for key=${key}`);
    }

    const url = `${this.apiBaseUrl}/drive/v3/files/${encodeURIComponent(fileID)}?fields=${DRIVE_FILE_FIELDS}`;

    const k = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${await this._getAccessToken()}`,
      },
    });
    if (k.status !== 200) {
      throw Error(`cannot get file meta fileID=${fileID}, key=${key}`);
    }
    const k1: File = await k.json();
    const entity = fromFileToGDEntity(
      k1,
      cachedEntity.parentID!,
      cachedEntity.parentIDPath
    );
    // insert back to cache?? to update it??
    this.keyToGDEntity[key] = entity;
    return entity;
  }

  /**
   * https://developers.google.com/drive/api/guides/folder
   */
  async mkdir(
    key: string,
    mtime?: number | undefined,
    ctime?: number | undefined
  ): Promise<Entity> {
    if (!key.endsWith("/")) {
      throw Error(`you should not mkdir on key=${key}`);
    }

    await this._init();

    const cachedFolder = this.keyToGDEntity[key];
    if (cachedFolder !== undefined && cachedFolder.id) {
      return cachedFolder;
    }

    const folderLevels = getFolderLevels(key);
    if (folderLevels.length === 0) {
      throw Error(`cannot getFolderLevels of ${key}`);
    }
    const { parentID, parentFolderPath } = await this._resolveParentFolder(
      folderLevels.slice(0, -1),
      key
    );

    // xxx/yyy/zzz/ => ["xxx", "xxx/yyy", "xxx/yyy/zzz"] => "xxx/yyy/zzz" => "zzz"
    let folderItselfWithoutSlash = folderLevels[folderLevels.length - 1];
    folderItselfWithoutSlash = folderItselfWithoutSlash.split("/").pop()!;

    if (!this.hasWalked) {
      const existingFolder = await this._findExistingChildEntity(
        parentID,
        folderItselfWithoutSlash,
        parentFolderPath,
        true
      );
      if (existingFolder !== undefined && existingFolder.id) {
        return existingFolder;
      }
    }

    const meta: GoogleDriveFileCreateMetadata = {
      mimeType: FOLDER_MIME_TYPE,
      modifiedTime: unixTimeToStr(mtime, true),
      createdTime: unixTimeToStr(ctime, true),
      name: folderItselfWithoutSlash,
      parents: [parentID],
    };
    const res = await fetch(`${this.apiBaseUrl}/drive/v3/files`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await this._getAccessToken()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(meta),
    });
    if (res.status !== 200 && res.status !== 201) {
      throw Error(`create folder ${key} failed! meta=${JSON.stringify(meta)}`);
    }
    const res2: File = await res.json();
    // console.debug(res2);
    const entity = fromFileToGDEntity(res2, parentID, parentFolderPath);
    // insert into cache
    this.keyToGDEntity[key] = entity;
    return entity;
  }

  /**
   * https://developers.google.com/drive/api/guides/manage-uploads
   * https://stackoverflow.com/questions/65181932/how-i-can-upload-file-to-google-drive-with-google-drive-api
   */
  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    if (key.endsWith("/")) {
      throw Error(`should not call writeFile on ${key}`);
    }

    await this._init();

    const contentType =
      mime.contentType(mime.lookup(key) || DEFAULT_CONTENT_TYPE) ||
      DEFAULT_CONTENT_TYPE;

    // "xxx" => []
    // "xxx/yyy/zzz.md" => ["xxx", "xxx/yyy"]
    const folderLevels = getFolderLevels(key);
    const { parentID, parentFolderPath } = await this._resolveParentFolder(
      folderLevels,
      key
    );

    const fileItself = key.split("/").pop()!;
    let prevFileID: string | undefined = this.keyToGDEntity[key]?.id;
    if ((prevFileID === undefined || prevFileID === "") && !this.hasWalked) {
      const existingFile = await this._findExistingChildEntity(
        parentID,
        fileItself,
        parentFolderPath,
        false
      );
      prevFileID = existingFile?.id;
    }
    const isUpdate = prevFileID !== undefined && prevFileID !== "";
    // Google Drive API v3 `files.update` forbids `parents` and `createdTime` in update metadata
    const meta: GoogleDriveFileCreateMetadata = isUpdate
      ? {
          name: fileItself,
          modifiedTime: unixTimeToStr(mtime, true),
        }
      : {
          name: fileItself,
          modifiedTime: unixTimeToStr(mtime, true),
          createdTime: unixTimeToStr(ctime, true),
          parents: [parentID],
        };
    const uploadEndpointBase =
      prevFileID !== undefined && prevFileID !== ""
        ? `${this.apiBaseUrl}/upload/drive/v3/files/${encodeURIComponent(prevFileID)}`
        : `${this.apiBaseUrl}/upload/drive/v3/files`;
    const uploadMethod = isUpdate ? "PATCH" : "POST";

    if (content.byteLength <= 5 * 1024 * 1024) {
      const { body: multipartBody, boundary } = await buildMultipartRelatedBody(
        meta,
        content,
        contentType
      );

      const res = await fetch(
        `${uploadEndpointBase}?uploadType=multipart&fields=${DRIVE_FILE_FIELDS}`,
        {
          method: uploadMethod,
          headers: {
            Authorization: `Bearer ${await this._getAccessToken()}`,
            "Content-Type": `multipart/related; boundary=${boundary}`,
          },
          body: multipartBody,
        }
      );
      if (res.status !== 200 && res.status !== 201) {
        throw Error(
          `${isUpdate ? "update" : "create"} file ${key} failed (${res.status})! meta=${JSON.stringify(meta)}`
        );
      }
      const res2: File = await res.json();
      console.debug(
        `upload ${key} with ${JSON.stringify(meta)}, res2=${JSON.stringify(
          res2
        )}`
      );
      const entity = fromFileToGDEntity(res2, parentID, parentFolderPath);
      // insert into cache
      this.keyToGDEntity[key] = entity;
      return entity;
    } else {
      const bodyStr = JSON.stringify(meta);
      const headers: HeadersInit = {
        Authorization: `Bearer ${await this._getAccessToken()}`,
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": contentType,
        "X-Upload-Content-Length": `${content.byteLength}`,
      };
      const res = await fetch(
        `${uploadEndpointBase}?uploadType=resumable&fields=${DRIVE_FILE_FIELDS}`,
        {
          method: uploadMethod,
          headers: headers,
          body: bodyStr,
        }
      );
      if (res.status !== 200) {
        throw Error(
          `create resumable file ${key} failed! meta=${JSON.stringify(
            meta
          )}, header=${JSON.stringify(headers)}`
        );
      }
      const uploadLocation = res.headers.get("Location");
      if (uploadLocation === null || !uploadLocation.startsWith("http")) {
        throw Error(
          `create resumable file ${key} failed! meta=${JSON.stringify(
            meta
          )}, header=${JSON.stringify(headers)}`
        );
      }
      console.debug(`key=${key}, uploadLocaltion=${uploadLocation}`);

      // multiples of 256 KB (256 x 1024 bytes) in size
      const sizePerChunk = 5 * 4 * 256 * 1024; // 5.24 mb
      const chunkRanges = splitFileSizeToChunkRanges(
        content.byteLength,
        sizePerChunk
      );

      let entity: GDEntity | undefined = undefined;

      // TODO: deal with "Resume an interrupted upload"
      // currently (202405) only assume everything goes well...
      // TODO: parallel
      for (const { start, end } of chunkRanges) {
        console.debug(
          `key=${key}, start upload chunk ${start}-${end}/${content.byteLength}`
        );
        const res = await fetch(uploadLocation, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${await this._getAccessToken()}`,
            "Content-Length": `${end - start + 1}`, // the number of bytes in the current chunk
            "Content-Range": `bytes ${start}-${end}/${content.byteLength}`,
          },
          body: content.slice(start, end + 1), // TODO: slice() is a copy, may be we can optimize it
        });
        if (res.status >= 400 && res.status <= 599) {
          throw Error(
            `create resumable file ${key} failed! meta=${JSON.stringify(
              meta
            )}, header=${JSON.stringify(headers)}`
          );
        }

        if (res.status === 200 || res.status === 201) {
          const res2: File = await res.json();
          console.debug(
            `upload ${key} with ${JSON.stringify(meta)}, res2=${JSON.stringify(
              res2
            )}`
          );
          if (res2.id === undefined || res2.id === null || res2.id === "") {
            // TODO: what's this??
          } else {
            entity = fromFileToGDEntity(res2, parentID, parentFolderPath);
            // insert into cache
            this.keyToGDEntity[key] = entity;
          }
        }
      }

      if (entity === undefined) {
        throw Error(`something goes wrong while uploading large file ${key}`);
      }
      return entity;
    }
  }

  /**
   * https://developers.google.com/drive/api/reference/rest/v3/files/get
   */
  async readFile(key: string): Promise<ArrayBuffer> {
    if (key.endsWith("/")) {
      throw Error(`you should not call readFile on ${key}`);
    }

    await this._init();
    await this._ensureCachedEntityIfUnwalked(key);

    const fileID = this.keyToGDEntity[key]?.id;
    if (fileID === undefined) {
      throw Error(`no fileID found for key=${key}`);
    }

    const res1 = await fetch(
      `${this.apiBaseUrl}/drive/v3/files/${encodeURIComponent(fileID)}?alt=media`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${await this._getAccessToken()}`,
        },
      }
    );
    if (res1.status !== 200) {
      throw Error(`cannot download ${key} using fileID=${fileID}`);
    }
    const res2 = await res1.arrayBuffer();
    return res2;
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
      throw Error(`should not call writeFileStream on ${key}`);
    }
    await this._init();

    const contentType =
      mime.contentType(mime.lookup(key) || DEFAULT_CONTENT_TYPE) ||
      DEFAULT_CONTENT_TYPE;

    const folderLevels = getFolderLevels(key);
    const { parentID, parentFolderPath } = await this._resolveParentFolder(
      folderLevels,
      key
    );

    if (totalSize === 0) {
      return await this.writeFile(key, new ArrayBuffer(0), mtime, ctime);
    }

    const fileItself = key.split("/").pop()!;
    let prevFileID: string | undefined = this.keyToGDEntity[key]?.id;
    if ((prevFileID === undefined || prevFileID === "") && !this.hasWalked) {
      const existingFile = await this._findExistingChildEntity(
        parentID,
        fileItself,
        parentFolderPath,
        false
      );
      prevFileID = existingFile?.id;
    }
    const isUpdate = prevFileID !== undefined && prevFileID !== "";
    const meta: GoogleDriveFileCreateMetadata = isUpdate
      ? {
          name: fileItself,
          modifiedTime: unixTimeToStr(mtime, true),
        }
      : {
          name: fileItself,
          modifiedTime: unixTimeToStr(mtime, true),
          createdTime: unixTimeToStr(ctime, true),
          parents: [parentID],
        };
    const uploadEndpointBase =
      prevFileID !== undefined && prevFileID !== ""
        ? `${this.apiBaseUrl}/upload/drive/v3/files/${encodeURIComponent(prevFileID)}`
        : `${this.apiBaseUrl}/upload/drive/v3/files`;
    const bodyStr = JSON.stringify(meta);
    const headers: HeadersInit = {
      Authorization: `Bearer ${await this._getAccessToken()}`,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Type": contentType,
      "X-Upload-Content-Length": `${totalSize}`,
    };
    const res = await fetch(
      `${uploadEndpointBase}?uploadType=resumable&fields=${DRIVE_FILE_FIELDS}`,
      {
        method: isUpdate ? "PATCH" : "POST",
        headers: headers,
        body: bodyStr,
      }
    );
    if (res.status !== 200) {
      throw Error(
        `create resumable file ${key} failed! meta=${JSON.stringify(meta)}`
      );
    }
    const uploadLocation = res.headers.get("Location");
    if (uploadLocation === null || !uploadLocation.startsWith("http")) {
      throw Error(
        `create resumable file ${key} missing Location header for ${key}`
      );
    }

    let entity: GDEntity | undefined = undefined;
    let offset = 0;
    // DEFAULT_STREAM_CHUNK_SIZE (5 MiB = 5,242,880) is an exact multiple of 256 KiB (262,144 * 20)
    for await (const chunk of rechunkAsyncIterable(
      chunks,
      DEFAULT_STREAM_CHUNK_SIZE
    )) {
      if (chunk.byteLength === 0) {
        continue;
      }
      const end = offset + chunk.byteLength - 1;
      const putRes = await fetch(uploadLocation, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${await this._getAccessToken()}`,
          "Content-Length": `${chunk.byteLength}`,
          "Content-Range": `bytes ${offset}-${end}/${totalSize}`,
        },
        body: bufferToArrayBuffer(chunk),
      });
      if (putRes.status >= 400 && putRes.status <= 599) {
        throw Error(
          `upload resumable chunk ${offset}-${end} for ${key} failed (${putRes.status})`
        );
      }
      if (putRes.status === 200 || putRes.status === 201) {
        const res2: File = await putRes.json();
        if (res2.id) {
          entity = fromFileToGDEntity(res2, parentID, parentFolderPath);
          this.keyToGDEntity[key] = entity;
        }
      }
      offset += chunk.byteLength;
    }

    if (offset !== totalSize || entity === undefined) {
      throw Error(
        `something goes wrong while stream-uploading large file ${key} (offset=${offset}/${totalSize})`
      );
    }
    return entity;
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
    await this._ensureCachedEntityIfUnwalked(key);
    const fileID = this.keyToGDEntity[key]?.id;
    if (fileID === undefined) {
      throw Error(`no fileID found for key=${key}`);
    }
    let offset = 0;
    while (offset < totalSize) {
      const end = Math.min(offset + chunkSize, totalSize) - 1;
      const expectedLen = end - offset + 1;
      const res1 = await fetch(
        `${this.apiBaseUrl}/drive/v3/files/${encodeURIComponent(fileID)}?alt=media`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${await this._getAccessToken()}`,
            Range: `bytes=${offset}-${end}`,
          },
        }
      );
      if (res1.status !== 206 && res1.status !== 200) {
        throw Error(
          `cannot Range-download ${key} using fileID=${fileID} (status=${res1.status})`
        );
      }
      const arr = new Uint8Array(await res1.arrayBuffer());
      if (
        offset === 0 &&
        arr.byteLength === totalSize &&
        totalSize > expectedLen
      ) {
        yield arr;
        return;
      }
      if (arr.byteLength === 0) {
        throw Error(`Google Drive Range download returned 0 bytes for ${key}`);
      }
      yield arr;
      offset += arr.byteLength;
    }
  }

  async rename(key1: string, key2: string): Promise<void> {
    throw new Error("Method not implemented.");
  }

  /**
   * https://developers.google.com/drive/api/guides/delete
   * https://developers.google.com/drive/api/reference/rest/v3/files/update
   */
  async rm(key: string): Promise<void> {
    await this._init();
    await this._ensureCachedEntityIfUnwalked(key);

    const fileID = this.keyToGDEntity[key]?.id;
    if (fileID === undefined) {
      throw Error(`no fileID found for key=${key}`);
    }

    const res1 = await fetch(
      `${this.apiBaseUrl}/drive/v3/files/${encodeURIComponent(fileID)}`,
      {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${await this._getAccessToken()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          trashed: true,
        }),
      }
    );
    if (res1.status !== 200) {
      throw Error(`cannot rm ${key} using fileID=${fileID}`);
    }
    delete this.keyToGDEntity[key];
    if (key.endsWith("/")) {
      for (const cachedKey of Object.keys(this.keyToGDEntity)) {
        if (cachedKey.startsWith(key)) {
          delete this.keyToGDEntity[cachedKey];
        }
      }
    }
  }

  async checkConnect(
    callbackFunc?: CheckConnectCallbackFunc
  ): Promise<boolean> {
    // if we can init, we can connect
    try {
      await this._init();
    } catch (err) {
      console.debug(err);
      callbackFunc?.(err);
      return false;
    }
    return await this.checkConnectCommonOps(callbackFunc);
  }

  async getUserDisplayName(): Promise<string> {
    throw new Error("Method not implemented.");
  }

  /**
   * https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke
   */
  async revokeAuth(): Promise<boolean> {
    const token = await this._getAccessToken();
    const x = await fetch(
      `${this.oauthBaseUrl}/revoke?token=${encodeURIComponent(token)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
      }
    );
    if (x.status === 200) {
      return true;
    } else {
      throw Error(`cannot revoke`);
    }
  }

  allowEmptyFile(): boolean {
    return true;
  }
}

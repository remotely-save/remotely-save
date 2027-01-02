import * as path from "path";
import {
  AnonymousCredential,
  BaseRequestPolicy,
  type BlobGetPropertiesResponse,
  BlobServiceClient,
  BlobUploadCommonResponse,
  type BlockBlobClient,
  ContainerClient,
  newPipeline,
} from "@azure/storage-blob";
import { base64 } from "rfc4648";
import type { CheckConnectCallbackFunc, Entity } from "../../src/baseTypes";
import {
  DEFAULT_STREAM_CHUNK_SIZE,
  FakeFs,
  rechunkAsyncIterable,
} from "../../src/fsAll";
import {
  arrayBufferToHex,
  bufferToArrayBuffer,
  getFolderLevels,
} from "../../src/misc";
import type { AzureBlobStorageConfig } from "./baseTypesPro";

export const simpleTransRemotePrefix = (x: string) => {
  if (x === undefined) {
    return "";
  }
  let y = path.posix.normalize(x.trim());
  if (y === undefined || y === "" || y === "/" || y === ".") {
    return "";
  }
  if (y.startsWith("/")) {
    y = y.slice(1);
  }
  if (!y.endsWith("/")) {
    y = `${y}/`;
  }
  return y;
};

export { DEFAULT_AZUREBLOBSTORAGE_CONFIG } from "./baseTypesPro";

const getNormPath = (fileOrFolderPath: string, remotePrefix: string) => {
  if (remotePrefix.startsWith("/") || !remotePrefix.endsWith("/")) {
    throw Error(
      `remotePrefix should not have leading slash but should have tailing slash: ${remotePrefix}`
    );
  }
  if (!fileOrFolderPath.startsWith(remotePrefix)) {
    throw Error(`${fileOrFolderPath} does not start with ${remotePrefix}!`);
  }
  return fileOrFolderPath.slice(remotePrefix.length);
};

const getBlobPath = (fileOrFolderPath: string, remotePrefix: string) => {
  if (remotePrefix.startsWith("/") || !remotePrefix.endsWith("/")) {
    throw Error(
      `remotePrefix should not have leading slash but should have tailing slash: ${remotePrefix}`
    );
  }
  return `${remotePrefix}${fileOrFolderPath}`;
};

interface BlobPropsLike {
  lastModified?: Date;
  contentLength?: number;
  contentMD5?: Uint8Array;
  metadata?: Record<string, string>;
}

const fromBlobPropsToEntity = (
  name: string,
  props: BlobGetPropertiesResponse | BlobPropsLike,
  remotePrefix: string
): Entity => {
  const key = getNormPath(name, remotePrefix);

  let mtimeCli = props.lastModified!.valueOf();
  let hasAccurateMtime = false;
  const mtimeStr = props.metadata?.mtime;
  if (mtimeStr !== undefined && mtimeStr !== "") {
    const parsedMtime = new Date(mtimeStr).valueOf();
    if (!Number.isNaN(parsedMtime)) {
      mtimeCli = parsedMtime;
      hasAccurateMtime = true;
    }
  }

  let hash: undefined | string = undefined;
  if (props.contentMD5 !== undefined) {
    hash = arrayBufferToHex(bufferToArrayBuffer(props.contentMD5));
  }

  const entity: Entity = {
    key: key,
    keyRaw: key,
    mtimeCli: mtimeCli,
    mtimeSvr: hasAccurateMtime ? mtimeCli : props.lastModified!.valueOf(),
    size: props.contentLength ?? 0,
    sizeRaw: props.contentLength ?? 0,
    hash: hash,
  };

  if (key.endsWith("/")) {
    entity.synthesizedFolder = false;
  }

  return entity;
};

const downloadResponseToArrayBuffer = async (
  rsp: Awaited<ReturnType<BlockBlobClient["download"]>>
): Promise<ArrayBuffer> => {
  if (rsp.blobBody !== undefined) {
    return await (await rsp.blobBody).arrayBuffer();
  }
  if (rsp.readableStreamBody !== undefined) {
    const chunks: Uint8Array[] = [];
    let totalLen = 0;
    for await (const chunk of rsp.readableStreamBody as unknown as AsyncIterable<
      Uint8Array | string
    >) {
      const bytes =
        typeof chunk === "string"
          ? new TextEncoder().encode(chunk)
          : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      chunks.push(bytes);
      totalLen += bytes.byteLength;
    }
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return bufferToArrayBuffer(out);
  }
  return new ArrayBuffer(0);
};

export class FakeFsAzureBlobStorage extends FakeFs {
  kind: string;
  config: AzureBlobStorageConfig;
  vaultName: string;
  containerClient: ContainerClient;
  remotePrefix: string;
  synthFoldersCache: Record<string, Entity>;

  constructor(config: AzureBlobStorageConfig, vaultName: string) {
    super();
    this.kind = "azureblobstorage";
    this.config = config;
    this.vaultName = vaultName;
    this.synthFoldersCache = {};

    this.remotePrefix = `${vaultName}/`;
    const k = simpleTransRemotePrefix(this.config.remotePrefix);
    if (k !== "") {
      // we have prefix
      this.remotePrefix = k;
    }

    this.containerClient = new ContainerClient(this.config.containerSasUrl);
  }

  async walk(): Promise<Entity[]> {
    const entities: Entity[] = [];
    const realEntities = new Set<string>();
    const synthFolders: Record<string, Entity> = {};
    for await (const blob of this.containerClient.listBlobsFlat({
      prefix: this.remotePrefix,
      includeMetadata: true,
    })) {
      const entity = fromBlobPropsToEntity(
        blob.name,
        {
          lastModified: blob.properties.lastModified,
          contentLength: blob.properties.contentLength,
          contentMD5: blob.properties.contentMD5,
          metadata: blob.metadata,
        },
        this.remotePrefix
      );
      if (entity.key === "" || entity.key === "/") {
        continue;
      }
      entities.push(entity);

      // Synthesize parent folders unless a real folder blob exists
      realEntities.add(entity.key!);
      delete synthFolders[entity.key!];
      for (const f of getFolderLevels(entity.key!, true)) {
        if (realEntities.has(f)) {
          delete synthFolders[f];
          continue;
        }
        if (
          !Object.prototype.hasOwnProperty.call(synthFolders, f) ||
          entity.mtimeSvr! >= synthFolders[f].mtimeSvr!
        ) {
          synthFolders[f] = {
            key: f,
            keyRaw: f,
            size: 0,
            sizeRaw: 0,
            sizeEnc: 0,
            mtimeSvr: entity.mtimeSvr,
            mtimeSvrFmt: entity.mtimeSvrFmt,
            mtimeCli: entity.mtimeCli,
            mtimeCliFmt: entity.mtimeCliFmt,
            synthesizedFolder: true,
          };
        }
      }
    }
    this.synthFoldersCache = { ...synthFolders };
    for (const key of Object.keys(synthFolders)) {
      entities.push(synthFolders[key]);
    }
    return entities;
  }

  async walkPartial(): Promise<Entity[]> {
    const entities: Entity[] = [];
    for await (const blob of this.containerClient.listBlobsByHierarchy("/", {
      prefix: this.remotePrefix,
      includeMetadata: true,
    })) {
      if (blob.kind === "prefix") {
        continue;
      }
      const entity = fromBlobPropsToEntity(
        blob.name,
        {
          lastModified: blob.properties.lastModified,
          contentLength: blob.properties.contentLength,
          contentMD5: blob.properties.contentMD5,
          metadata: blob.metadata,
        },
        this.remotePrefix
      );
      if (entity.key === "" || entity.key === "/") {
        continue;
      }
      entities.push(entity);
    }
    return entities;
  }

  async stat(key: string): Promise<Entity> {
    if (Object.prototype.hasOwnProperty.call(this.synthFoldersCache, key)) {
      return this.synthFoldersCache[key];
    }
    const remotePath = getBlobPath(key, this.remotePrefix);
    const blockBlobClient = this.containerClient.getBlockBlobClient(remotePath);
    const props = await blockBlobClient.getProperties();

    const entity = fromBlobPropsToEntity(remotePath, props, this.remotePrefix);
    return entity;
  }

  async mkdir(
    key: string,
    mtime?: number | undefined,
    ctime?: number | undefined
  ): Promise<Entity> {
    if (!key.endsWith("/")) {
      throw new Error(`You should not call mkdir on ${key}!`);
    }

    const generateFolderObject = this.config.generateFolderObject ?? false;
    if (!generateFolderObject) {
      const synth = {
        key: key,
        keyRaw: key,
        size: 0,
        sizeRaw: 0,
        sizeEnc: 0,
        mtimeSvr: mtime,
        mtimeCli: mtime,
        synthesizedFolder: true,
      };
      this.synthFoldersCache[key] = synth;
      return synth;
    }

    return await this.writeFile(
      key,
      new ArrayBuffer(0),
      mtime ?? Date.now(),
      ctime ?? Date.now()
    );
  }

  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity> {
    const blobPath = getBlobPath(key, this.remotePrefix);

    const blobClient = this.containerClient.getBlockBlobClient(blobPath);
    const metadata: Record<string, string> = {
      mtime: new Date(mtime).toISOString(),
      ctime: new Date(ctime).toISOString(),
    };

    if (key.endsWith("/")) {
      console.debug(`yeah we have folder upload`);
      const generateFolderObject = this.config.generateFolderObject ?? false;
      if (!generateFolderObject) {
        throw Error(
          `if not generate folder object, the func should not go here`
        );
      }
      metadata["hdi_isfolder"] = "true";
    }

    const uploadResult = await blobClient.uploadData(content, {
      metadata: metadata,
      concurrency: this.config.partsConcurrency ?? 5,
    });

    if (key.endsWith("/")) {
      console.debug(`yeah we have folder upload`);
      console.debug(uploadResult);
    }

    if (uploadResult._response.status >= 300) {
      throw Error(`upload ${key} failed with ${JSON.stringify(uploadResult)}`);
    }

    return await this.stat(key);
  }

  async readFile(key: string): Promise<ArrayBuffer> {
    const blobPath = getBlobPath(key, this.remotePrefix);
    const blobClient = this.containerClient.getBlockBlobClient(blobPath);
    const rsp = await blobClient.download();
    if (rsp._response.status >= 300) {
      throw Error(`download ${key} failed with ${JSON.stringify(rsp)}`);
    }
    return await downloadResponseToArrayBuffer(rsp);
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
      throw new Error(`You should not call writeFileStream on ${key}!`);
    }
    if (totalSize === 0) {
      return await this.writeFile(key, new ArrayBuffer(0), mtime, ctime);
    }
    const blobPath = getBlobPath(key, this.remotePrefix);
    const blobClient = this.containerClient.getBlockBlobClient(blobPath);
    const metadata: Record<string, string> = {
      mtime: new Date(mtime).toISOString(),
      ctime: new Date(ctime).toISOString(),
    };

    const blockIds: string[] = [];
    let blockIndex = 0;
    let uploadedBytes = 0;
    for await (const chunkBuf of rechunkAsyncIterable(
      chunks,
      DEFAULT_STREAM_CHUNK_SIZE
    )) {
      if (chunkBuf.byteLength === 0) {
        continue;
      }
      // Azure Block Blob requires all block IDs in a block list to have identical length
      const rawId = new TextEncoder().encode(
        String(blockIndex).padStart(8, "0")
      );
      const blockId = base64.stringify(rawId);
      const stageRsp = await blobClient.stageBlock(
        blockId,
        bufferToArrayBuffer(chunkBuf),
        chunkBuf.byteLength
      );
      if (stageRsp._response.status >= 300) {
        throw new Error(
          `Azure stageBlock ${blockIndex} for ${key} failed (${stageRsp._response.status})`
        );
      }
      blockIds.push(blockId);
      blockIndex += 1;
      uploadedBytes += chunkBuf.byteLength;
    }

    if (uploadedBytes !== totalSize) {
      throw new Error(
        `Azure writeFileStream byte count mismatch for ${key}: expected ${totalSize}, uploaded ${uploadedBytes}`
      );
    }

    const commitRsp = await blobClient.commitBlockList(blockIds, {
      metadata,
    });
    if (commitRsp._response.status >= 300) {
      throw new Error(
        `Azure commitBlockList for ${key} failed (${commitRsp._response.status})`
      );
    }
    return await this.stat(key);
  }

  override async *readFileChunks(
    key: string,
    totalSize: number,
    chunkSize: number = DEFAULT_STREAM_CHUNK_SIZE
  ): AsyncGenerator<Uint8Array> {
    if (key.endsWith("/")) {
      throw new Error(`You should not call readFileChunks on ${key}!`);
    }
    if (totalSize === 0) {
      return;
    }
    const blobPath = getBlobPath(key, this.remotePrefix);
    const blobClient = this.containerClient.getBlockBlobClient(blobPath);
    let offset = 0;
    while (offset < totalSize) {
      const count = Math.min(chunkSize, totalSize - offset);
      const rsp = await blobClient.download(offset, count);
      if (rsp._response.status >= 300) {
        throw new Error(
          `Azure Range download (${offset}+${count}) for ${key} failed (${rsp._response.status})`
        );
      }
      const arr = new Uint8Array(await downloadResponseToArrayBuffer(rsp));
      if (arr.byteLength === 0) {
        throw new Error(
          `Azure Range download returned 0 bytes at offset=${offset} for ${key}`
        );
      }
      yield arr;
      offset += arr.byteLength;
    }
  }

  async rename(key1: string, key2: string): Promise<void> {
    throw new Error("Method not implemented.");
  }

  async rm(key: string): Promise<void> {
    const blobPath = getBlobPath(key, this.remotePrefix);
    if (key.endsWith("/")) {
      if (this.synthFoldersCache.hasOwnProperty(key)) {
        delete this.synthFoldersCache[key];
      }

      // in blob the folder may not exist, so we make our best effort.
      // do NOT read this.config.generateFolderObject
      // because the folder might be generated by previous setting
      try {
        const blobClient = this.containerClient.getBlockBlobClient(blobPath);
        await blobClient.deleteIfExists();
      } catch (e) {}
    } else {
      // the file should really exist
      const blobClient = this.containerClient.getBlockBlobClient(blobPath);
      const rsp = await blobClient.deleteIfExists();
      if (!rsp.succeeded) {
        throw Error(
          `something goes wrong while deleting ${key}: ${JSON.stringify(rsp)}`
        );
      }
    }
  }

  async checkConnect(
    callbackFunc?: CheckConnectCallbackFunc
  ): Promise<boolean> {
    // if we can walk, we can connect
    try {
      await this.walkPartial();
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

  async revokeAuth(): Promise<void> {
    throw new Error("Method not implemented.");
  }

  allowEmptyFile(): boolean {
    return true;
  }
}

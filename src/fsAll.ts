import isEqual from "lodash/isEqual";
import { nanoid } from "nanoid";
import type { CheckConnectCallbackFunc, Entity } from "./baseTypes";

/**
 * 5 MiB (5,242,880 bytes) satisfies all cloud & encryption chunk alignments simultaneously:
 * - AWS S3 Multipart minimum part size: 5 MiB (5,242,880)
 * - Microsoft OneDrive UploadSession multiple of 320 KiB: 16 * 327,680 = 5,242,880
 * - Google Drive Resumable Upload multiple of 256 KiB: 20 * 262,144 = 5,242,880
 * - RClone Crypt plaintext block multiple of 64 KiB: 80 * 65,536 = 5,242,880
 */
export const DEFAULT_STREAM_CHUNK_SIZE = 5 * 1024 * 1024;
export const DEFAULT_LARGE_FILE_STREAM_THRESHOLD = 15 * 1024 * 1024;

/**
 * Re-slices an arbitrary AsyncIterable<Uint8Array> into exact `targetChunkSize` byte chunks
 * (plus a final remainder chunk if total length is not divisible by `targetChunkSize`),
 * buffering at most `targetChunkSize` bytes in memory.
 */
export async function* rechunkAsyncIterable(
  source: AsyncIterable<Uint8Array>,
  targetChunkSize: number = DEFAULT_STREAM_CHUNK_SIZE
): AsyncGenerator<Uint8Array> {
  if (targetChunkSize <= 0 || !Number.isInteger(targetChunkSize)) {
    throw new Error(`Invalid targetChunkSize=${targetChunkSize}`);
  }
  const queue: Uint8Array[] = [];
  let headOffset = 0;
  let bufferedBytes = 0;

  const drainExact = (len: number): Uint8Array => {
    if (queue.length > 0 && headOffset === 0 && queue[0].byteLength === len) {
      bufferedBytes -= len;
      return queue.shift()!;
    }
    const out = new Uint8Array(len);
    let written = 0;
    while (written < len) {
      const head = queue[0];
      const avail = head.byteLength - headOffset;
      const take = Math.min(avail, len - written);
      out.set(head.subarray(headOffset, headOffset + take), written);
      written += take;
      headOffset += take;
      bufferedBytes -= take;
      if (headOffset >= head.byteLength) {
        queue.shift();
        headOffset = 0;
      }
    }
    return out;
  };

  for await (const piece of source) {
    if (piece === undefined || piece.byteLength === 0) {
      continue;
    }
    queue.push(piece);
    bufferedBytes += piece.byteLength;
    while (bufferedBytes >= targetChunkSize) {
      yield drainExact(targetChunkSize);
    }
  }

  if (bufferedBytes > 0) {
    yield drainExact(bufferedBytes);
  }
}

export abstract class FakeFs {
  abstract kind: string;
  abstract walk(): Promise<Entity[]>;
  abstract walkPartial(): Promise<Entity[]>;
  abstract stat(key: string): Promise<Entity>;
  abstract mkdir(key: string, mtime?: number, ctime?: number): Promise<Entity>;
  abstract writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number,
    ctime: number
  ): Promise<Entity>;
  abstract readFile(key: string): Promise<ArrayBuffer>;
  abstract rename(key1: string, key2: string): Promise<void>;
  abstract rm(key: string): Promise<void>;
  abstract checkConnect(
    callbackFunc?: CheckConnectCallbackFunc
  ): Promise<boolean>;

  resolvePlainSize(stats: Entity): number | undefined {
    return stats.size;
  }

  supportsChunkedWrite(): Promise<boolean> | boolean {
    return false;
  }

  supportsChunkedRead(): Promise<boolean> | boolean {
    return false;
  }

  async writeFileStream(
    _key: string,
    _chunks: AsyncIterable<Uint8Array>,
    _totalSize: number,
    _mtime: number,
    _ctime: number
  ): Promise<Entity> {
    throw new Error(`writeFileStream is not implemented for ${this.kind}`);
  }

  readFileChunks(
    _key: string,
    _totalSize: number,
    _chunkSize?: number
  ): AsyncIterable<Uint8Array> {
    throw new Error(`readFileChunks is not implemented for ${this.kind}`);
  }
  async checkConnectCommonOps(callbackFunc?: CheckConnectCallbackFunc) {
    try {
      console.info(`check connect: create folder`);
      const folderName = `rs-test-folder-${nanoid()}/`;
      await this.mkdir(folderName);
      // await delay(3000);

      console.info(`check connect: upload file`);
      const filename = `${folderName}rs-test-file-${nanoid()}`;
      const ctime = Date.now();
      const mtime1 = Date.now();
      const content1 = new ArrayBuffer(100);
      await this.writeFile(filename, content1, mtime1, ctime);
      // await delay(3000);

      console.info(`check connect: overwrite file`);
      const mtime2 = Date.now();
      const content2 = new ArrayBuffer(200);
      await this.writeFile(filename, content2, mtime2, ctime);
      // await delay(3000);

      console.info(`check connect: download file`);
      const content3 = await this.readFile(filename);
      if (!isEqual(content2, content3)) {
        throw Error(`downloaded file is not equal with uploaded file!`);
      }
      // await delay(3000);

      console.info(`check connect: delete file`);
      await this.rm(filename);
      // await delay(3000);

      console.info(`check connect: delete folder`);
      try {
        await this.rm(folderName);
      } catch (folderCleanupErr) {
        const status =
          typeof folderCleanupErr === "object" && folderCleanupErr !== null
            ? ((folderCleanupErr as { status?: unknown }).status ??
              (
                folderCleanupErr as {
                  response?: { status?: unknown };
                }
              ).response?.status)
            : undefined;
        if (status === 403 || status === 405) {
          // Providers such as TransIP STACK WebDAV (#1119) allow MKCOL + file PUT/GET/DELETE
          // while rejecting collection DELETE on temporary folders with 403/405.
          console.warn(
            `check connect: server returned HTTP ${status} while cleaning up empty test folder ${folderName}; continuing because file create/overwrite/download/delete all succeeded.`
          );
        } else {
          throw folderCleanupErr;
        }
      }

      return true;
    } catch (err) {
      console.error(err);
      callbackFunc?.(err);
      return false;
    }
  }
  abstract getUserDisplayName(): Promise<string>;
  abstract revokeAuth(): Promise<unknown>;
  abstract allowEmptyFile(): boolean;
}

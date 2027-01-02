import {
  Cipher as CipherRCloneCryptPack,
  add as addRCloneNonce,
  decryptedSize,
  encryptedSize,
} from "@fyears/rclone-crypt";
import { rechunkAsyncIterable } from "./fsAll";
import { bufferToArrayBuffer } from "./misc";

import EncryptWorker from "./encryptRClone.worker";

interface RecvMsg {
  status: "ok" | "error";
  outputName?: string;
  outputContent?: ArrayBuffer;
  error?: unknown;
}

export const getSizeFromOrigToEnc = encryptedSize;
export const getSizeFromEncToOrig = decryptedSize;

const RCLONE_MAGIC_BYTES = new TextEncoder().encode("RCLONE\x00\x00");
const RCLONE_HEADER_SIZE = 32; // 8-byte magic + 24-byte nonce
const RCLONE_BLOCK_DATA_SIZE = 64 * 1024; // 65,536
const RCLONE_BLOCK_SIZE = 16 + RCLONE_BLOCK_DATA_SIZE; // 65,552
const RCLONE_BLOCKS_PER_STREAM_BATCH = 80; // 80 * 64 KiB = 5 MiB

// Official Go rclone backend/crypt/cipher.go decryptSegment validation:
// Rejects invalid UTF-8 replacement chars (\uFFFD from non-fatal TextDecoder) and C0/C1 control chars.
const RCLONE_INVALID_DECRYPTED_NAME_REGEX =
  /[\u0000-\u001f\u007f-\u009f\ufffd]/;

function toWorkerError(error: unknown, fallback: string): Error {
  if (error instanceof Error) {
    return error;
  }
  if (typeof error === "string" && error !== "") {
    return new Error(error);
  }
  return new Error(fallback);
}

function isValidRCloneDecryptedName(
  inputName: string,
  outputName: string
): boolean {
  if (inputName !== "" && outputName === "") {
    return false;
  }
  if (RCLONE_INVALID_DECRYPTED_NAME_REGEX.test(outputName)) {
    return false;
  }
  const inputSegs = inputName.split("/");
  const outputSegs = outputName.split("/");
  if (inputSegs.length !== outputSegs.length) {
    return false;
  }
  for (let i = 0; i < inputSegs.length; ++i) {
    if ((inputSegs[i] === "") !== (outputSegs[i] === "")) {
      return false;
    }
  }
  return true;
}

export class CipherRclone {
  readonly password: string;
  readonly cipher: CipherRCloneCryptPack;
  readonly workers: Worker[];
  init: boolean;
  workerIdx: number;
  constructor(password: string, workerNum: number) {
    this.password = password;
    this.init = false;
    this.workerIdx = 0;

    // console.debug("begin creating CipherRCloneCryptPack");
    this.cipher = new CipherRCloneCryptPack("base64");
    // console.debug("finish creating CipherRCloneCryptPack");

    // console.debug("begin creating EncryptWorker");
    this.workers = [];
    for (let i = 0; i < workerNum; ++i) {
      this.workers.push(new EncryptWorker());
    }

    // console.debug("finish creating EncryptWorker");
  }

  closeResources() {
    for (let i = 0; i < this.workers.length; ++i) {
      this.workers[i].terminate();
    }
  }

  async prepareByCallingWorker(): Promise<void> {
    if (this.init) {
      return;
    }
    // console.debug("begin prepareByCallingWorker");
    await this.cipher.key(this.password, "");
    // console.debug("finish getting key");

    const res: Promise<void>[] = [];
    for (let i = 0; i < this.workers.length; ++i) {
      res.push(
        new Promise((resolve, reject) => {
          const channel = new MessageChannel();

          channel.port2.onmessage = (event) => {
            // console.debug("main: receiving msg in prepare");
            const { status, error } = event.data as RecvMsg;
            if (status === "ok") {
              // console.debug("main: receiving init ok in prepare");
              this.init = true;
              resolve(); // return the class object itself
            } else {
              reject(toWorkerError(error, "error after prepareByCallingWorker"));
            }
          };

          channel.port2.onmessageerror = (event) => {
            // console.debug("main: receiving error in prepare");
            reject(event);
          };

          // console.debug("main: before postMessage in prepare");
          this.workers[i].postMessage(
            {
              action: "prepare",
              dataKeyBuf: this.cipher.dataKey.buffer,
              nameKeyBuf: this.cipher.nameKey.buffer,
              nameTweakBuf: this.cipher.nameTweak.buffer,
            },
            [channel.port1 /* buffer no transfered because we need to copy */]
          );
        })
      );
    }
    await Promise.all(res);
  }

  async encryptNameByCallingWorker(inputName: string): Promise<string> {
    // console.debug("main: start encryptNameByCallingWorker");
    await this.prepareByCallingWorker();
    // console.debug(
    //   "main: really start generate promise in encryptNameByCallingWorker"
    // );
    ++this.workerIdx;
    const whichWorker = this.workerIdx % this.workers.length;
    return await new Promise((resolve, reject) => {
      const channel = new MessageChannel();

      channel.port2.onmessage = (event) => {
        // console.debug("main: receiving msg in encryptNameByCallingWorker");
        const { outputName, status, error } = event.data as RecvMsg;
        if (status === "error") {
          reject(
            toWorkerError(
              error,
              `error in encryptNameByCallingWorker for ${inputName}`
            )
          );
        } else if (outputName === undefined) {
          reject(
            new Error("unknown outputName after encryptNameByCallingWorker")
          );
        } else {
          resolve(outputName);
        }
      };

      channel.port2.onmessageerror = (event) => {
        // console.debug("main: receiving error in encryptNameByCallingWorker");
        reject(event);
      };

      // console.debug("main: before postMessage in encryptNameByCallingWorker");
      this.workers[whichWorker].postMessage(
        {
          action: "encryptName",
          inputName: inputName,
        },
        [channel.port1]
      );
    });
  }

  async decryptNameByCallingWorker(inputName: string): Promise<string> {
    await this.prepareByCallingWorker();
    ++this.workerIdx;
    const whichWorker = this.workerIdx % this.workers.length;
    return await new Promise((resolve, reject) => {
      const channel = new MessageChannel();

      channel.port2.onmessage = (event) => {
        // console.debug("main: receiving msg in decryptNameByCallingWorker");
        const { outputName, status, error } = event.data as RecvMsg;

        if (status === "error") {
          reject(
            toWorkerError(
              error,
              `cannot decrypt rclone filename: ${inputName}`
            )
          );
        } else if (outputName === undefined) {
          reject(
            new Error("unknown outputName after decryptNameByCallingWorker")
          );
        } else if (!isValidRCloneDecryptedName(inputName, outputName)) {
          reject(
            new Error(
              `bad rclone filename decryption (invalid UTF-8 or control chars): ${inputName}`
            )
          );
        } else {
          resolve(outputName);
        }
      };

      channel.port2.onmessageerror = (event) => {
        // console.debug("main: receiving error in decryptNameByCallingWorker");
        reject(event);
        channel;
      };

      // console.debug("main: before postMessage in decryptNameByCallingWorker");
      this.workers[whichWorker].postMessage(
        {
          action: "decryptName",
          inputName: inputName,
        },
        [channel.port1]
      );
    });
  }

  async encryptContentByCallingWorker(
    input: ArrayBuffer,
    nonceBuf?: ArrayBuffer
  ): Promise<ArrayBuffer> {
    await this.prepareByCallingWorker();
    ++this.workerIdx;
    const whichWorker = this.workerIdx % this.workers.length;
    return await new Promise((resolve, reject) => {
      const channel = new MessageChannel();

      channel.port2.onmessage = (event) => {
        // console.debug("main: receiving msg in encryptContentByCallingWorker");
        const { outputContent, status, error } = event.data as RecvMsg;
        if (status === "error") {
          reject(toWorkerError(error, "error in encryptContentByCallingWorker"));
        } else if (outputContent === undefined) {
          reject(
            new Error("unknown outputContent after encryptContentByCallingWorker")
          );
        } else {
          resolve(outputContent);
        }
      };

      channel.port2.onmessageerror = (event) => {
        // console.debug("main: receiving error in encryptContentByCallingWorker");
        reject(event);
      };

      this.workers[whichWorker].postMessage(
        {
          action: "encryptContent",
          inputContent: input,
          nonceBuf: nonceBuf,
        },
        [
          channel.port1,
          // input // the array buffer might be re-used later, so we CANNOT transfer here
        ]
      );
    });
  }

  /**
   * Stream-encrypts arbitrary plaintext chunks into an official RClone Crypt byte stream
   * without modifying @fyears/rclone-crypt or loading the whole file in memory.
   */
  async *encryptStream(
    plainChunks: AsyncIterable<Uint8Array>
  ): AsyncGenerator<Uint8Array> {
    const plainBatchSize =
      RCLONE_BLOCKS_PER_STREAM_BATCH * RCLONE_BLOCK_DATA_SIZE; // 5 MiB (exact 64 KiB multiple)
    let initialNonce: Uint8Array | undefined = undefined;
    let blockOffset = 0;
    let emittedAny = false;

    for await (const plainBatch of rechunkAsyncIterable(
      plainChunks,
      plainBatchSize
    )) {
      emittedAny = true;
      const blocksInBatch = Math.ceil(
        plainBatch.byteLength / RCLONE_BLOCK_DATA_SIZE
      );
      if (initialNonce === undefined) {
        const encBuf = await this.encryptContentByCallingWorker(
          bufferToArrayBuffer(plainBatch)
        );
        const encArr = new Uint8Array(encBuf);
        initialNonce = encArr.slice(8, RCLONE_HEADER_SIZE);
        blockOffset += blocksInBatch;
        yield encArr;
      } else {
        const batchNonce = initialNonce.slice();
        addRCloneNonce(blockOffset, batchNonce);
        const encBuf = await this.encryptContentByCallingWorker(
          bufferToArrayBuffer(plainBatch),
          bufferToArrayBuffer(batchNonce)
        );
        const encArr = new Uint8Array(encBuf);
        blockOffset += blocksInBatch;
        yield encArr.subarray(RCLONE_HEADER_SIZE);
      }
    }

    if (!emittedAny) {
      const encBuf = await this.encryptContentByCallingWorker(
        new ArrayBuffer(0)
      );
      yield new Uint8Array(encBuf);
    }
  }

  /**
   * Stream-decrypts & Poly1305-authenticates an official RClone Crypt byte stream
   * in 5 MiB (80 * 65,552-byte) block batches inside the existing Web Worker pool.
   */
  async *decryptStream(
    encChunks: AsyncIterable<Uint8Array>
  ): AsyncGenerator<Uint8Array> {
    const headerBuf = new Uint8Array(RCLONE_HEADER_SIZE);
    let headerFilled = 0;
    let initialNonce: Uint8Array | undefined = undefined;

    const stripHeaderAndForward =
      async function* (): AsyncGenerator<Uint8Array> {
        for await (const piece of encChunks) {
          if (piece === undefined || piece.byteLength === 0) {
            continue;
          }
          if (headerFilled < RCLONE_HEADER_SIZE) {
            const need = RCLONE_HEADER_SIZE - headerFilled;
            const take = Math.min(need, piece.byteLength);
            headerBuf.set(piece.subarray(0, take), headerFilled);
            headerFilled += take;
            if (headerFilled === RCLONE_HEADER_SIZE) {
              for (let i = 0; i < RCLONE_MAGIC_BYTES.byteLength; i++) {
                if (headerBuf[i] !== RCLONE_MAGIC_BYTES[i]) {
                  throw new Error("not an encrypted file - bad magic string");
                }
              }
              initialNonce = headerBuf.slice(8, RCLONE_HEADER_SIZE);
            }
            if (piece.byteLength > take) {
              yield piece.subarray(take);
            }
          } else {
            yield piece;
          }
        }
        if (headerFilled < RCLONE_HEADER_SIZE) {
          throw new Error("file is too short to be encrypted");
        }
      };

    const cipherBatchSize = RCLONE_BLOCKS_PER_STREAM_BATCH * RCLONE_BLOCK_SIZE; // 5,244,160 bytes
    let blockOffset = 0;
    for await (const cipherBatch of rechunkAsyncIterable(
      stripHeaderAndForward(),
      cipherBatchSize
    )) {
      const framed = new Uint8Array(
        RCLONE_HEADER_SIZE + cipherBatch.byteLength
      );
      framed.set(RCLONE_MAGIC_BYTES, 0);
      const batchNonce = initialNonce!.slice();
      addRCloneNonce(blockOffset, batchNonce);
      framed.set(batchNonce, 8);
      framed.set(cipherBatch, RCLONE_HEADER_SIZE);

      const decBuf = await this.decryptContentByCallingWorker(framed.buffer);
      blockOffset += Math.ceil(cipherBatch.byteLength / RCLONE_BLOCK_SIZE);
      yield new Uint8Array(decBuf);
    }
  }

  async decryptContentByCallingWorker(
    input: ArrayBuffer
  ): Promise<ArrayBuffer> {
    await this.prepareByCallingWorker();
    ++this.workerIdx;
    const whichWorker = this.workerIdx % this.workers.length;
    return await new Promise((resolve, reject) => {
      const channel = new MessageChannel();

      channel.port2.onmessage = (event) => {
        // console.debug("main: receiving msg in decryptContentByCallingWorker");
        const { outputContent, status, error } = event.data as RecvMsg;

        if (status === "error") {
          reject(
            toWorkerError(error, "error in decryptContentByCallingWorker")
          );
        } else if (outputContent === undefined) {
          reject(
            new Error(
              "unknown outputContent after decryptContentByCallingWorker"
            )
          );
        } else {
          resolve(outputContent);
        }
      };

      channel.port2.onmessageerror = (event) => {
        // console.debug(
        //   "main: receiving onmessageerror in decryptContentByCallingWorker"
        // );
        reject(event);
      };

      // console.debug(
      //   "main: before postMessage in decryptContentByCallingWorker"
      // );
      this.workers[whichWorker].postMessage(
        {
          action: "decryptContent",
          inputContent: input,
        },
        [
          channel.port1,
          input, // not transfer for safety
        ]
      );
    });
  }
}

import { obsidianMockModule } from "./static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import crypto from "crypto";
import { Cipher as RawRCloneCipher } from "@fyears/rclone-crypt";
import { CipherRclone } from "../src/encryptRClone";

function sha256Hex(buf: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function makeDeterministicLargeBuffer(byteLength: number): Buffer {
  const buf = Buffer.allocUnsafe(byteLength);
  let state = 0x9e3779b9;
  const view = new Uint32Array(
    buf.buffer,
    buf.byteOffset,
    Math.floor(byteLength / 4)
  );
  for (let i = 0; i < view.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    view[i] = state >>> 0;
  }
  for (let i = view.length * 4; i < byteLength; i++) {
    buf[i] = (i * 31 + 17) & 0xff;
  }
  return buf;
}

describe("Encryption RClone: 64 KiB block streaming and Poly1305 authentication", function () {
  this.timeout(60000);
  const LARGE_SIZE = 16 * 1024 * 1024 + 12345;

  beforeEach(() => {
    const g = globalThis as typeof globalThis & {
      window?: Window & typeof globalThis;
    };
    if (typeof g.window !== "object" || !g.window) {
      g.window = globalThis as unknown as Window & typeof globalThis;
    }
    g.window.moment = obsidianMockModule.moment;
    Object.defineProperty(g.window, "crypto", {
      value: crypto.webcrypto,
      configurable: true,
      writable: true,
    });
  });

  it("maintains 100% bit-for-bit RClone Crypt compatibility & Poly1305 block authentication across streamed chunks", async () => {
    const password = "rclone-stream-compat-pass";
    const plain = makeDeterministicLargeBuffer(LARGE_SIZE);
    const plainHash = sha256Hex(plain);

    const streamCipher = new CipherRclone(password, 2);
    const rawCipher = new RawRCloneCipher("base64");
    await rawCipher.key(password, "");

    try {
      // 1. Stream-encrypt with odd input slice sizes -> verify single-shot @fyears/rclone-crypt decrypts identically
      const oddSlices = async function* (): AsyncGenerator<Uint8Array> {
        let pos = 0;
        const step = 131_001; // deliberately unaligned with 64 KiB
        while (pos < plain.byteLength) {
          const end = Math.min(pos + step, plain.byteLength);
          yield new Uint8Array(plain.buffer, plain.byteOffset + pos, end - pos);
          pos = end;
        }
      };

      const encParts: Buffer[] = [];
      for await (const part of streamCipher.encryptStream(oddSlices())) {
        encParts.push(Buffer.from(part));
      }
      const streamedCiphertext = Buffer.concat(encParts);
      assert.equal(
        streamedCiphertext.subarray(0, 8).toString("latin1"),
        "RCLONE\x00\x00",
        "Streamed ciphertext must start with RCLONE\\0\\0 magic header"
      );

      const singleShotDecrypted = await rawCipher.decryptData(
        new Uint8Array(streamedCiphertext)
      );
      assert.equal(singleShotDecrypted.byteLength, LARGE_SIZE);
      assert.equal(sha256Hex(singleShotDecrypted), plainHash);

      // 2. Single-shot @fyears/rclone-crypt encrypt -> verify stream-decrypt with odd Range slices matches 100%
      const singleShotEncrypted = await rawCipher.encryptData(
        new Uint8Array(plain),
        undefined
      );
      const oddEncSlices = async function* (): AsyncGenerator<Uint8Array> {
        let pos = 0;
        const step = 777_777; // deliberately cuts across 65,552-byte block boundaries and 32-byte header
        while (pos < singleShotEncrypted.byteLength) {
          const end = Math.min(pos + step, singleShotEncrypted.byteLength);
          yield singleShotEncrypted.subarray(pos, end);
          pos = end;
        }
      };
      const decParts: Buffer[] = [];
      for await (const decChunk of streamCipher.decryptStream(oddEncSlices())) {
        decParts.push(Buffer.from(decChunk));
      }
      const streamedDecrypted = Buffer.concat(decParts);
      assert.equal(streamedDecrypted.byteLength, LARGE_SIZE);
      assert.equal(sha256Hex(streamedDecrypted), plainHash);

      // 3. Flip 1 bit in block #150 -> verify Poly1305 authentication immediately rejects
      const tampered = Buffer.from(streamedCiphertext);
      tampered[32 + 150 * 65552 + 100] ^= 0x01;
      const tamperedGen = async function* (): AsyncGenerator<Uint8Array> {
        yield new Uint8Array(tampered);
      };
      await assert.rejects(
        async () => {
          for await (const _ of streamCipher.decryptStream(tamperedGen())) {
            // consume
          }
        },
        /authenticate|bad|error/i,
        "Tampered ciphertext block must fail Poly1305 authentication"
      );
    } finally {
      streamCipher.closeResources();
    }
  });
});

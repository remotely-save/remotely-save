import { strict as assert } from "assert";
import type { Entity, RemotelySavePluginSettings } from "../../src/baseTypes";
import { FakeFs } from "../../src/fsAll";
import { checkProRunnableAndFixInplace } from "../src/account";
import { tryDuplicateFile } from "../src/conflictLogic";
import { FakeFsAzureBlobStorage } from "../src/fsAzureBlobStorage";

class MemoryEncryptedLikeFs extends FakeFs {
  kind = "memory";
  files = new Map<
    string,
    { buf: ArrayBuffer; mtime: number; isEncryptedRemote: boolean }
  >();
  constructor(private isEncryptedRemote: boolean) {
    super();
  }
  async walk(): Promise<Entity[]> {
    return [];
  }
  async walkPartial(): Promise<Entity[]> {
    return [];
  }
  async stat(key: string): Promise<Entity> {
    const item = this.files.get(key);
    if (!item) {
      throw new Error(`ENOENT: ${key}`);
    }
    if (this.isEncryptedRemote) {
      // Matches FakeFsEncrypt.stat() when password is set:
      // size is undefined, while sizeRaw/sizeEnc reflect ciphertext length (+64 bytes overhead)
      const encLen = item.buf.byteLength + 64;
      return {
        key,
        keyRaw: `enc_${key}`,
        mtimeCli: item.mtime,
        mtimeSvr: item.mtime,
        size: undefined,
        sizeRaw: encLen,
        sizeEnc: encLen,
      };
    }
    return {
      key,
      keyRaw: key,
      mtimeCli: item.mtime,
      mtimeSvr: item.mtime,
      size: item.buf.byteLength,
      sizeRaw: item.buf.byteLength,
    };
  }
  async mkdir(key: string): Promise<Entity> {
    throw new Error("not implemented");
  }
  async writeFile(
    key: string,
    content: ArrayBuffer,
    mtime: number
  ): Promise<Entity> {
    this.files.set(key, {
      buf: content,
      mtime,
      isEncryptedRemote: this.isEncryptedRemote,
    });
    return await this.stat(key);
  }
  async readFile(key: string): Promise<ArrayBuffer> {
    const item = this.files.get(key);
    if (!item) {
      throw new Error(`ENOENT: ${key}`);
    }
    return item.buf;
  }
  async rename(key1: string, key2: string): Promise<void> {
    const item = this.files.get(key1);
    if (!item) {
      throw new Error(`ENOENT: ${key1}`);
    }
    this.files.set(key2, item);
    this.files.delete(key1);
  }
  async rm(key: string): Promise<void> {
    this.files.delete(key);
  }
  async checkConnect(): Promise<boolean> {
    return true;
  }
  async getUserDisplayName(): Promise<string> {
    return "test";
  }
  async revokeAuth(): Promise<void> {}
  allowEmptyFile(): boolean {
    return true;
  }
}

describe("Local audit bug fixes", () => {
  it("accepts cached PRO features expiring within 400 days without network fetch", async () => {
    const origFetch = globalThis.fetch;
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      throw new Error("network should not be called");
    }) as typeof fetch;

    try {
      const expireIn180Days = Date.now() + 1000 * 60 * 60 * 24 * 180;
      const settings = {
        serviceType: "yandexdisk",
        conflictAction: "keep_newer",
        pro: {
          refreshToken: "refresh-token",
          accessToken: "access-token",
          accessTokenExpiresInMs: 3600000,
          accessTokenExpiresAtTimeMs: Date.now() + 3600000,
          enabledProFeatures: [
            {
              featureName: "feature-yandex_disk",
              enableAtTimeMs: BigInt(Date.now()),
              expireAtTimeMs: BigInt(expireIn180Days),
            },
          ],
        },
      } as unknown as RemotelySavePluginSettings;

      const ok = await checkProRunnableAndFixInplace(
        settings,
        "0.5.26",
        async () => {}
      );
      assert.equal(ok, true);
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("falls back to unexpired cache on network failure but throws when actually expired", async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("offline");
    }) as typeof fetch;

    try {
      const expireIn500Days = Date.now() + 1000 * 60 * 60 * 24 * 500;
      const validSettings = {
        serviceType: "pcloud",
        conflictAction: "keep_newer",
        pro: {
          refreshToken: "refresh-token",
          accessToken: "",
          accessTokenExpiresInMs: 0,
          accessTokenExpiresAtTimeMs: 0,
          enabledProFeatures: [
            {
              featureName: "feature-pcloud",
              enableAtTimeMs: BigInt(Date.now()),
              expireAtTimeMs: BigInt(expireIn500Days),
            },
          ],
        },
      } as unknown as RemotelySavePluginSettings;

      assert.equal(
        await checkProRunnableAndFixInplace(
          validSettings,
          "0.5.26",
          async () => {}
        ),
        true
      );

      const expiredSettings = {
        ...validSettings,
        pro: {
          ...validSettings.pro!,
          enabledProFeatures: [
            {
              featureName: "feature-pcloud",
              enableAtTimeMs: BigInt(Date.now() - 100000),
              expireAtTimeMs: BigInt(Date.now() - 1000),
            },
          ],
        },
      } as unknown as RemotelySavePluginSettings;

      await assert.rejects(
        checkProRunnableAndFixInplace(expiredSettings, "0.5.26", async () => {})
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("does not multiply .dup files when encrypted remote content is identical", async () => {
    const fsLocal = new MemoryEncryptedLikeFs(false);
    const fsRemote = new MemoryEncryptedLikeFs(true);
    const payload = new TextEncoder().encode("same content").buffer;
    await fsLocal.writeFile("note.md", payload, 1000);
    await fsRemote.writeFile("note.md", payload, 2000);

    let uploaded = 0;
    let downloaded = 0;
    await tryDuplicateFile(
      "note.md",
      fsLocal,
      fsRemote,
      async () => {
        uploaded += 1;
      },
      async () => {
        downloaded += 1;
      }
    );

    assert.equal(uploaded, 0);
    assert.equal(downloaded, 1);
    assert.equal(fsLocal.files.has("note.dup.md"), false);
    assert.equal(fsRemote.files.has("note.dup.md"), false);
  });

  it("lists Azure blobs using inline listBlobsFlat properties without N getProperties() calls", async () => {
    const fsAzure = new FakeFsAzureBlobStorage(
      {
        containerSasUrl:
          "https://example.blob.core.windows.net/container?sv=2022-11-02",
        containerName: "container",
        remotePrefix: "vault",
        generateFolderObject: false,
        partsConcurrency: 5,
        kind: "azureblobstorage",
      },
      "vault"
    );

    let getPropertiesCalls = 0;
    fsAzure.containerClient = {
      listBlobsFlat: () =>
        (async function* () {
          yield {
            name: "vault/folder/a.md",
            properties: {
              lastModified: new Date("2026-01-01T00:00:00.000Z"),
              contentLength: 123,
              contentMD5: undefined,
            },
            metadata: {
              mtime: "2026-01-01T00:00:00.000Z",
            },
          };
        })(),
      getBlockBlobClient: () => ({
        getProperties: async () => {
          getPropertiesCalls += 1;
          throw new Error("getProperties should not be called during walk()");
        },
      }),
    } as unknown as FakeFsAzureBlobStorage["containerClient"];

    const entities = await fsAzure.walk();
    assert.equal(getPropertiesCalls, 0);
    assert.equal(
      entities.some((e) => e.key === "folder/a.md" && e.size === 123),
      true
    );
  });
});

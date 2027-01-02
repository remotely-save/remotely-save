import { strict as assert } from "assert";
import { FakeFsDropbox } from "../src/fsDropbox";

const MiB = 1024 * 1024;

const makeFs = () => {
  const calls: { name: string; args: any }[] = [];
  const record = (name: string, result: any) => async (args: any) => {
    calls.push({ name, args });
    return { result };
  };
  const fs: any = new FakeFsDropbox(
    { remoteBaseDir: "vault" } as any,
    "vault",
    async () => {}
  );
  fs.dropbox = {
    filesUpload: record("upload", {}),
    filesUploadSessionStart: record("start", { session_id: "sid" }),
    filesUploadSessionAppendV2: record("append", {}),
    filesUploadSessionFinish: record("finish", {}),
  };
  fs._statFromRoot = async () => ({ keyRaw: "x" });
  return { fs: fs as FakeFsDropbox, calls };
};

describe("Dropbox large file upload", () => {
  it("uses the simple upload for files at or below the threshold", async () => {
    const { fs, calls } = makeFs();
    await fs._writeFileFromRoot(
      "/vault/a.bin",
      new ArrayBuffer(100 * MiB),
      1000,
      1000,
      "a.bin"
    );
    assert.deepEqual(
      calls.map((c) => c.name),
      ["upload"]
    );
  });

  it("uses an upload session with 4 MiB-aligned chunks for big files", async () => {
    const { fs, calls } = makeFs();
    const size = 100 * MiB + 1 + 2 * 32 * MiB;
    await fs._writeFileFromRoot(
      "/vault/big.bin",
      new ArrayBuffer(size),
      1000,
      1000,
      "big.bin"
    );
    const names = calls.map((c) => c.name);
    assert.equal(names[0], "start");
    assert.equal(names[names.length - 1], "finish");
    assert.ok(!names.includes("upload"));
    let offset = 0;
    for (const c of calls) {
      const len = c.args.contents.byteLength;
      if (c.name !== "start") {
        assert.equal(c.args.cursor.offset, offset);
        assert.equal(c.args.cursor.session_id, "sid");
      }
      if (c.name !== "finish") {
        assert.equal(len % (4 * MiB), 0);
      }
      offset += len;
    }
    assert.equal(offset, size);
    const fin = calls[calls.length - 1].args;
    assert.equal(fin.commit.path, "/vault/big.bin");
    assert.equal(fin.commit.mode[".tag"], "overwrite");
    assert.equal(fin.commit.client_modified, "1970-01-01T00:00:01Z");
  });
});

import {
  DEFAULT_LARGE_FILE_STREAM_THRESHOLD,
  DEFAULT_STREAM_CHUNK_SIZE,
  type FakeFs,
} from "./fsAll";

let largeFileStreamThreshold = DEFAULT_LARGE_FILE_STREAM_THRESHOLD;

export function getLargeFileStreamThreshold(): number {
  return largeFileStreamThreshold;
}

export function setLargeFileStreamThresholdForTest(bytes: number): void {
  largeFileStreamThreshold = bytes;
}

export async function copyFolder(key: string, left: FakeFs, right: FakeFs) {
  if (!key.endsWith("/")) {
    throw Error(`should not call ${key} in copyFolder`);
  }
  const statsLeft = await left.stat(key);
  const entity = await right.mkdir(key, statsLeft.mtimeCli);
  return {
    entity: entity,
    content: undefined,
  };
}

export async function copyFile(key: string, left: FakeFs, right: FakeFs) {
  // console.debug(`copyFile: key=${key}, left=${left.kind}, right=${right.kind}`);
  if (key.endsWith("/")) {
    throw Error(`should not call ${key} in copyFile`);
  }
  const statsLeft = await left.stat(key);
  const plainSize = left.resolvePlainSize(statsLeft);

  if (
    plainSize !== undefined &&
    plainSize > 0 &&
    plainSize >= largeFileStreamThreshold &&
    statsLeft.mtimeCli !== undefined &&
    (await left.supportsChunkedRead()) &&
    (await right.supportsChunkedWrite())
  ) {
    const chunks = left.readFileChunks(
      key,
      plainSize,
      DEFAULT_STREAM_CHUNK_SIZE
    );
    const entity = await right.writeFileStream(
      key,
      chunks,
      plainSize,
      statsLeft.mtimeCli,
      statsLeft.ctimeCli ?? statsLeft.mtimeCli
    );
    return {
      entity,
      content: undefined,
    };
  }

  const content = await left.readFile(key);
  if (
    !(content instanceof ArrayBuffer) &&
    Object.prototype.toString.call(content) !== "[object ArrayBuffer]"
  ) {
    throw Error(
      `error copying ${left.kind}=>${right.kind}: readFile(${key}) did not return an ArrayBuffer`
    );
  }

  if (statsLeft.size === undefined || statsLeft.size === 0) {
    // some weird bugs on android not returning size. just ignore them
    statsLeft.size = content.byteLength;
  } else {
    if (statsLeft.size !== content.byteLength) {
      throw Error(
        `error copying ${left.kind}=>${right.kind}: size not matched`
      );
    }
  }

  if (statsLeft.mtimeCli === undefined) {
    throw Error(`error copying ${left.kind}=>${right.kind}, no mtimeCli`);
  }

  // console.debug(`copyFile: about to start right.writeFile`);
  return {
    entity: await right.writeFile(
      key,
      content,
      statsLeft.mtimeCli,
      statsLeft.ctimeCli ?? statsLeft.mtimeCli
    ),
    content: content,
  };
}

export async function copyFileOrFolder(
  key: string,
  left: FakeFs,
  right: FakeFs
) {
  if (key.endsWith("/")) {
    return await copyFolder(key, left, right);
  } else {
    return await copyFile(key, left, right);
  }
}

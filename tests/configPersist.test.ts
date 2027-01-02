import { strict as assert } from "assert";

import type {
  AzureBlobStorageConfig,
  BoxConfig,
  GoogleDriveConfig,
  KoofrConfig,
  OnedriveFullConfig,
  PCloudConfig,
  YandexDiskConfig,
} from "../pro/src/baseTypesPro";
import type {
  DropboxConfig,
  OnedriveConfig,
  RemotelySavePluginSettings,
  S3Config,
  WebdavConfig,
  WebdisConfig,
} from "../src/baseTypes";
import { messyConfigToNormal, normalConfigToMessy } from "../src/configPersist";

const DEFAULT_SETTINGS: RemotelySavePluginSettings = {
  s3: {
    s3AccessKeyID: "acc",
  } as Partial<S3Config> as S3Config,
  webdav: {
    address: "addr",
  } as Partial<WebdavConfig> as WebdavConfig,
  dropbox: {
    username: "测试中文",
  } as Partial<DropboxConfig> as DropboxConfig,
  onedrive: {
    username: "test 🍎 emoji",
  } as Partial<OnedriveConfig> as OnedriveConfig,
  onedrivefull: {
    username: "test 🍎 emoji",
  } as Partial<OnedriveFullConfig> as OnedriveFullConfig,
  webdis: {
    address: "addr",
  } as Partial<WebdisConfig> as WebdisConfig,
  googledrive: {
    refreshToken: "xxx",
  } as Partial<GoogleDriveConfig> as GoogleDriveConfig,
  box: {
    refreshToken: "xxx",
  } as Partial<BoxConfig> as BoxConfig,
  pcloud: {
    accessToken: "xxx",
  } as Partial<PCloudConfig> as PCloudConfig,
  yandexdisk: {
    refreshToken: "xxx",
  } as Partial<YandexDiskConfig> as YandexDiskConfig,
  koofr: {
    refreshToken: "xxx",
  } as Partial<KoofrConfig> as KoofrConfig,
  azureblobstorage: {
    containerSasUrl: "http://127.0.0.1",
  } as Partial<AzureBlobStorageConfig> as AzureBlobStorageConfig,
  password: "password",
  serviceType: "s3",
  currLogLevel: "info",
  ignorePaths: ["somefoldertoignore"],
  enableStatusBarInfo: true,
};

describe("Config Persist tests", () => {
  it("should encrypt go back and forth conrrectly", async () => {
    const k = DEFAULT_SETTINGS;
    const k2 = normalConfigToMessy(k);
    const k3 = messyConfigToNormal(k2);
    assert.deepEqual(k3, k);
  });
});

import type {
  DataAdapter,
  DataWriteOptions,
  FileManager,
  Vault,
} from "obsidian";
import type { InternalDBs } from "../../src/localdb";

export interface RecordedObsidianRequest {
  method: string;
  originalUrl: string;
  finalUrl: string;
  headers: Record<string, string>;
  throwFlag?: boolean;
}

export const recordedObsidianRequests: RecordedObsidianRequest[];

export function setObsidianUrlRewrites(entries: Array<[string, string]>): void;
export function clearRecordedObsidianRequests(): void;

export const Platform: {
  isDesktop: boolean;
  isDesktopApp: boolean;
  isMobile: boolean;
  isMobileApp: boolean;
  isIosApp: boolean;
  isAndroidApp: boolean;
  isPhone: boolean;
  isTablet: boolean;
  isMacOS: boolean;
  isWin: boolean;
  isLinux: boolean;
  isSafari: boolean;
};

export class Notice {
  message: string | DocumentFragment;
  constructor(message: string | DocumentFragment, duration?: number);
  hide(): void;
}

export class Events {
  on(name: string, callback: (...data: unknown[]) => unknown): unknown;
  off(name: string, callback: (...data: unknown[]) => unknown): void;
  trigger(name: string, ...data: unknown[]): void;
}

export const obsidianMockModule: {
  Platform: typeof Platform;
  Notice: typeof Notice;
  Events: typeof Events;
  moment: Window["moment"];
  [key: string]: unknown;
};

export interface DiskBackedAdapterStats {
  readBinaryCalls: number;
  writeBinaryCalls: number;
  appendBinaryCalls: number;
  getResourcePathCalls: number;
}

export interface DiskBackedDataAdapter extends DataAdapter {
  writeBinary(
    normalizedPath: string,
    data: ArrayBuffer | ArrayBufferView,
    options?: DataWriteOptions
  ): Promise<void>;
  appendBinary(
    normalizedPath: string,
    data: ArrayBuffer | ArrayBufferView,
    options?: DataWriteOptions
  ): Promise<void>;
}

export interface DiskBackedVault extends Vault {
  adapter: DiskBackedDataAdapter;
}

export function createDiskBackedObsidianVault(
  rootDir: string,
  vaultName?: string
): {
  vault: DiskBackedVault;
  fileManager: FileManager;
  trashedPaths: string[];
  toDiskPath: (rel: string) => string;
  adapterStats: DiskBackedAdapterStats;
};

export function createInMemoryInternalDBs(): InternalDBs;

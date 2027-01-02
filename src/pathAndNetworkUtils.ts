import type { Vault } from "obsidian";

/**
 * RFC 7230 §3.2.6 HTTP header field-name `token` validation (#953).
 * Prevents `TypeError: Failed to construct 'Response': Invalid name` on Android WebViews
 * when `requestUrl` surfaces HTTP/2 pseudo-headers (`:status`), empty keys, or non-token names.
 */
const RFC7230_HEADER_NAME_REGEX = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export const isValidHttpHeaderName = (name: string): boolean => {
  return typeof name === "string" && RFC7230_HEADER_NAME_REGEX.test(name);
};

/**
 * Transient transport / socket drop errors without an HTTP status code (#910),
 * such as `net::ERR_EMPTY_RESPONSE` on Yandex.Disk WebDAV or mobile Wi-Fi handoffs.
 */
const TRANSIENT_NETWORK_ERROR_REGEX =
  /ERR_EMPTY_RESPONSE|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_NETWORK_CHANGED|ERR_TIMED_OUT|ERR_SOCKET_NOT_CONNECTED|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR_SOCKET|socket hang up|Failed to fetch|network timeout/i;

export const isRetryableTransientNetworkError = (error: unknown): boolean => {
  if (error === null || error === undefined) {
    return false;
  }
  if (typeof error === "string") {
    return TRANSIENT_NETWORK_ERROR_REGEX.test(error);
  }
  if (typeof error === "object" || typeof error === "function") {
    const e = error as { status?: unknown; code?: unknown; message?: unknown };
    if (typeof e.status === "number") {
      return false;
    }
    const codeStr = typeof e.code === "string" ? e.code : "";
    const msgStr = typeof e.message === "string" ? e.message : "";
    return (
      TRANSIENT_NETWORK_ERROR_REGEX.test(codeStr) ||
      TRANSIENT_NETWORK_ERROR_REGEX.test(msgStr)
    );
  }
  return false;
};

const WINDOWS_RESERVED_DEVICE_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM0",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT0",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

const checkRestrictedSegments = (
  key: string,
  targetLabel: string,
  forbidBackslash: boolean
): string | null => {
  if (!key || key === "/") {
    return null;
  }
  const clean = key.replace(/\/+$/, "");
  const segments = clean.split("/");
  const forbiddenChars = forbidBackslash ? '*":<>|?\\' : '*":<>|?';

  for (const seg of segments) {
    if (seg === "") {
      continue;
    }
    for (let i = 0; i < seg.length; i++) {
      const code = seg.charCodeAt(i);
      if (code >= 0 && code <= 0x1f) {
        return `contains control character (0x${code.toString(16).padStart(2, "0")}) unsupported on ${targetLabel}`;
      }
      const ch = seg[i];
      if (forbiddenChars.includes(ch)) {
        return `contains reserved character "${ch}" unsupported on ${targetLabel}`;
      }
    }
    if (seg.endsWith(" ") || seg.endsWith(".")) {
      return `segment "${seg}" ends with a trailing space or period unsupported on ${targetLabel}`;
    }
    const stem = seg.split(".")[0].toUpperCase();
    if (WINDOWS_RESERVED_DEVICE_NAMES.has(stem)) {
      return `segment "${seg}" uses reserved device name "${stem}" unsupported on ${targetLabel}`;
    }
  }
  return null;
};

/**
 * Validate unencrypted OneDrive item paths prior to Graph API upload (#1091).
 */
export const getInvalidOneDrivePathReason = (key: string): string | null => {
  return checkRestrictedSegments(key, "OneDrive", true);
};

/**
 * Validate decrypted vault paths prior to writing onto Windows or Android local storage (#1217).
 */
export const getInvalidWindowsOrAndroidLocalPathReason = (
  key: string
): string | null => {
  return checkRestrictedSegments(key, "Windows/Android local storage", true);
};

/**
 * Passively check whether Obsidian's core Daily Notes plugin is enabled with
 * `"Open daily note on startup"` (`autorun: true`), which can create a fresh empty/template
 * daily note before startup sync completes (#1063).
 */
export const isDailyNotesAutorunEnabled = async (
  vault: Vault | undefined | null,
  configDir = ".obsidian"
): Promise<boolean> => {
  try {
    const adapter = vault?.adapter as
      | {
          exists?: (p: string) => Promise<boolean>;
          read?: (p: string) => Promise<string>;
          readBinary?: (p: string) => Promise<ArrayBuffer>;
        }
      | undefined;
    if (!adapter || typeof adapter.exists !== "function") {
      return false;
    }

    const readJsonFile = async (relPath: string): Promise<unknown> => {
      if (!(await adapter.exists!(relPath))) {
        return undefined;
      }
      if (typeof adapter.read === "function") {
        const txt = await adapter.read(relPath);
        return JSON.parse(txt);
      }
      if (typeof adapter.readBinary === "function") {
        const ab = await adapter.readBinary(relPath);
        const txt = new TextDecoder("utf-8").decode(ab);
        return JSON.parse(txt);
      }
      return undefined;
    };

    const dailyCfg = (await readJsonFile(`${configDir}/daily-notes.json`)) as
      | { autorun?: unknown }
      | undefined;
    if (!dailyCfg || dailyCfg.autorun !== true) {
      return false;
    }

    const corePlugins = await readJsonFile(`${configDir}/core-plugins.json`);
    if (Array.isArray(corePlugins)) {
      return corePlugins.includes("daily-notes");
    }
    if (typeof corePlugins === "object" && corePlugins !== null) {
      const flag = (corePlugins as Record<string, unknown>)["daily-notes"];
      if (typeof flag === "boolean") {
        return flag;
      }
    }
    return true;
  } catch {
    return false;
  }
};

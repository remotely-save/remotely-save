import type XRegExpType from "xregexp";

declare const require: (id: string) => unknown;

let cachedXRegExp: typeof XRegExpType | undefined;

export const getXRegExp = (): typeof XRegExpType => {
  if (cachedXRegExp === undefined) {
    const mod = require("xregexp") as
      | typeof XRegExpType
      | { default: typeof XRegExpType };
    cachedXRegExp = typeof mod === "function" ? mod : mod.default;
  }
  return cachedXRegExp;
};

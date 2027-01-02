import Mustache from "mustache";
import { getLanguage, moment } from "obsidian";

import { LANGS as LANGS_PRO } from "../pro/src/langs";
import { LANGS as LANGS_BASIC } from "./langs";

export type LangType = keyof typeof LANGS_BASIC | keyof typeof LANGS_PRO;
export type LangTypeAndAuto = LangType | "auto";
export type TransItemType =
  | keyof (typeof LANGS_BASIC)["en"]
  | keyof (typeof LANGS_PRO)["en"];
export type TransVars = Record<string, string | number | boolean | undefined>;
export type TransFunc = (x: TransItemType, vars?: TransVars) => string;

const hasSupportedLang = (lang: string): lang is LangType =>
  Object.prototype.hasOwnProperty.call(LANGS_BASIC, lang) ||
  Object.prototype.hasOwnProperty.call(LANGS_PRO, lang);

const lookupLangItem = (
  lang: LangType,
  key: TransItemType
): string | undefined => {
  const proDict = (
    LANGS_PRO as Record<string, Record<string, string | undefined>>
  )[lang];
  if (proDict !== undefined && proDict[key] !== undefined) {
    return proDict[key];
  }
  const basicDict = (
    LANGS_BASIC as Record<string, Record<string, string | undefined>>
  )[lang];
  return basicDict !== undefined ? basicDict[key] : undefined;
};

export class I18n {
  lang: LangTypeAndAuto;
  readonly saveSettingFunc: (tolang: LangTypeAndAuto) => Promise<void>;
  constructor(
    lang: LangTypeAndAuto,
    saveSettingFunc: (tolang: LangTypeAndAuto) => Promise<void>
  ) {
    this.lang = lang;
    this.saveSettingFunc = saveSettingFunc;
  }
  async changeTo(anotherLang: LangTypeAndAuto) {
    this.lang = anotherLang;
    await this.saveSettingFunc(anotherLang);
  }

  _get(key: TransItemType) {
    let realLang: LangType = "en";
    if (this.lang !== "auto" && hasSupportedLang(this.lang)) {
      realLang = this.lang;
    } else if (this.lang === "auto") {
      const rawLocale =
        (typeof getLanguage === "function" ? getLanguage() : undefined) ||
        moment?.locale?.() ||
        "en";
      const norm = rawLocale.toLowerCase().replace("-", "_");
      if (hasSupportedLang(norm)) {
        realLang = norm;
      } else if (norm === "zh" || norm.startsWith("zh_hans")) {
        realLang = "zh_cn";
      } else if (norm.startsWith("zh_hant") || norm === "zh_hk") {
        realLang = "zh_tw";
      }
    }

    const res: string =
      lookupLangItem(realLang, key) || lookupLangItem("en", key) || key;
    return res;
  }

  t(key: TransItemType, vars?: TransVars) {
    if (vars === undefined) {
      return this._get(key);
    }
    return Mustache.render(this._get(key), vars);
  }
}

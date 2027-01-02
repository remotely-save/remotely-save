import merge from "lodash/merge";
import Mustache from "mustache";
import { getLanguage, moment } from "obsidian";

import { LANGS as LANGS_PRO } from "../pro/src/langs";
import { LANGS as LANGS_BASIC } from "./langs";

const LANGS = merge(LANGS_BASIC, LANGS_PRO);

export type LangType = keyof typeof LANGS;
export type LangTypeAndAuto = LangType | "auto";
export type TransItemType = keyof (typeof LANGS)["en"];
export type TransVars = Record<string, string | number | boolean | undefined>;
export type TransFunc = (x: TransItemType, vars?: TransVars) => string;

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
    if (this.lang !== "auto" && this.lang in LANGS) {
      realLang = this.lang;
    } else if (this.lang === "auto") {
      const rawLocale =
        (typeof getLanguage === "function" ? getLanguage() : undefined) ||
        moment?.locale?.() ||
        "en";
      const norm = rawLocale.toLowerCase().replace("-", "_");
      if (norm in LANGS) {
        realLang = norm as LangType;
      } else if (norm === "zh" || norm.startsWith("zh_hans")) {
        realLang = "zh_cn";
      } else if (norm.startsWith("zh_hant") || norm === "zh_hk") {
        realLang = "zh_tw";
      }
    }

    const res: string =
      (LANGS[realLang] as (typeof LANGS)["en"])[key] || LANGS["en"][key] || key;
    return res;
  }

  t(key: TransItemType, vars?: TransVars) {
    if (vars === undefined) {
      return this._get(key);
    }
    return Mustache.render(this._get(key), vars);
  }
}

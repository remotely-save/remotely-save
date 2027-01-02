import { strict as assert } from "assert";
import cloneDeep from "lodash/cloneDeep";
import merge from "lodash/merge";
import { LANGS as LANGS_PRO } from "../pro/src/langs";
import { checkIsSkipItemOrNotByName } from "../pro/src/sync";
import { normalConfigToMessy } from "../src/configPersist";
import { I18n, type LangTypeAndAuto, type TransItemType } from "../src/i18n";
import { LANGS as LANGS_BASIC } from "../src/langs";
import RemotelySavePlugin, {
  DEFAULT_SETTINGS,
  isPersistedSettingsUnchanged,
} from "../src/main";
import { isVaildText } from "../src/misc";

describe("Startup Optimization Semantic Equivalence (#974)", () => {
  it("I18n direct dictionary lookup is 100% identical to lodash/merge across all keys and locales", () => {
    const referenceMerged = merge(cloneDeep(LANGS_BASIC), cloneDeep(LANGS_PRO));
    const allKeys = new Set<string>();
    for (const lang of ["en", "zh_cn", "zh_tw"] as const) {
      for (const k of Object.keys(referenceMerged[lang])) {
        allKeys.add(k);
      }
    }
    assert.ok(allKeys.size > 500, "Should verify all 500+ translation keys");

    for (const lang of ["en", "zh_cn", "zh_tw", "auto"] as LangTypeAndAuto[]) {
      const i18n = new I18n(lang, async () => {});
      const effectiveLang = lang === "auto" ? "en" : lang;
      for (const rawKey of allKeys) {
        const key = rawKey as TransItemType;
        const expected =
          (referenceMerged[effectiveLang] as Record<string, string>)[rawKey] ||
          (referenceMerged.en as Record<string, string>)[rawKey] ||
          rawKey;
        assert.equal(
          i18n.t(key),
          expected,
          `Mismatch for lang=${lang}, key=${rawKey}`
        );
      }
    }

    const i18nEn = new I18n("en", async () => {});
    assert.equal(
      i18nEn.t("syncrun_shortstep1", { serviceType: "webdav" }),
      "1/2 Remotely Save starts running (webdav)"
    );
  });

  it("lazy XRegExp loader preserves exact Unicode & XRegExp flag semantics", () => {
    assert.equal(isVaildText("Hello 世界 🍎!"), true);
    assert.equal(isVaildText("bad\u0000null"), false);
    assert.equal(isVaildText("line\u2028sep"), false);

    const resIgnored = checkIsSkipItemOrNotByName(
      "Drafts/idea.md",
      false,
      false,
      false,
      ".obsidian",
      ["(?i)^drafts/"],
      [""]
    );
    assert.equal(resIgnored.finalIsIgnored, true);

    const resKept = checkIsSkipItemOrNotByName(
      "Notes/想法.md",
      false,
      false,
      false,
      ".obsidian",
      [],
      ["\\p{Han}+\\.md$"]
    );
    assert.equal(resKept.finalIsIgnored, false);
  });

  it("loadSettings skips redundant saveData disk write iff persisted payload is unchanged", async () => {
    let diskPayload: unknown = null;
    let saveCalls = 0;

    const makePlugin = () => {
      const p = Object.create(
        RemotelySavePlugin.prototype
      ) as RemotelySavePlugin;
      p.loadData = async () => cloneDeep(diskPayload);
      p.saveData = async (data: unknown) => {
        saveCalls += 1;
        diskPayload = cloneDeep(data);
      };
      return p;
    };

    // 1. Brand-new install (data.json missing -> null): MUST write initial config
    const p1 = makePlugin();
    await p1.loadSettings();
    assert.equal(
      saveCalls,
      1,
      "Initial startup with empty data.json must persist"
    );
    const savedSnapshot1 = cloneDeep(diskPayload);

    // 2. Warm startup with unchanged obfuscated data.json: MUST skip redundant disk write
    const p2 = makePlugin();
    await p2.loadSettings();
    assert.equal(
      saveCalls,
      1,
      "Warm startup with identical obfuscated config must NOT re-write data.json"
    );
    assert.deepEqual(p2.settings, p1.settings);
    assert.deepEqual(diskPayload, savedSnapshot1);

    // 3. Legacy/upgrade migration (e.g. deprecated webdav.depth = "auto"): MUST write migrated config
    const migratedInput = cloneDeep(p2.settings);
    migratedInput.webdav.depth = "auto";
    diskPayload = normalConfigToMessy(migratedInput);
    const p3 = makePlugin();
    await p3.loadSettings();
    assert.equal(
      saveCalls,
      2,
      "Startup that migrates deprecated settings must persist updated data.json"
    );
    assert.equal(p3.settings.webdav.depth, "manual_1");

    // 4. Subsequent warm startup after migration: MUST skip disk write again
    const p4 = makePlugin();
    await p4.loadSettings();
    assert.equal(saveCalls, 2);

    // 5. Plaintext (non-obfuscated) data.json warm startup: MUST also skip redundant disk write
    p4.settings.obfuscateSettingFile = false;
    await p4.saveSettings();
    assert.equal(saveCalls, 3);
    const p5 = makePlugin();
    await p5.loadSettings();
    assert.equal(
      saveCalls,
      3,
      "Warm startup with identical plaintext data.json must NOT re-write data.json"
    );
    assert.equal(
      isPersistedSettingsUnchanged(null, DEFAULT_SETTINGS),
      false,
      "Null rawLoadedData is never considered unchanged"
    );
  });
});

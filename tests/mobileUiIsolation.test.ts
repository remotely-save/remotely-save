import { strict as assert } from "assert";
import fs from "fs";
import path from "path";
import { JSDOM } from "jsdom";
import { changeMobileStatusBar, markRemotelySaveModal } from "../src/misc";

const OBSIDIAN_GLOBAL_ONLY_CLASSES = new Set([
  "is-mobile",
  "is-ios",
  "is-android",
  "is-phone",
  "is-tablet",
  "app-container",
  "status-bar",
  "modal-container",
  "modal",
  "mod-settings",
  "modal-content",
  "modal-header",
  "modal-title",
  "vertical-tabs-container",
  "vertical-tab-content-container",
  "vertical-tab-content",
  "setting-item",
  "setting-item-info",
  "setting-item-name",
  "setting-item-description",
  "setting-item-control",
]);

describe("Mobile UI CSS Isolation & Unload Cleanup", () => {
  const repoRoot = path.resolve(__dirname, "..");
  const stylesCss = fs.readFileSync(path.join(repoRoot, "styles.css"), "utf8");

  it("never defines unscoped CSS selectors targeting Obsidian global modal or setting containers", () => {
    const withoutComments = stylesCss.replace(/\/\*[\s\S]*?\*\//g, "");
    const ruleBlocks = withoutComments.split("}");
    for (const rawBlock of ruleBlocks) {
      const braceIdx = rawBlock.indexOf("{");
      if (braceIdx < 0) continue;
      const selectorGroup = rawBlock.slice(0, braceIdx).trim();
      if (!selectorGroup || selectorGroup.startsWith("@")) continue;

      for (const rawSelector of selectorGroup.split(",")) {
        const selector = rawSelector.trim();
        if (!selector) continue;

        const classMatches = [...selector.matchAll(/\.([a-zA-Z0-9_-]+)/g)].map(
          (m) => m[1]
        );
        const hasPluginScopedClass = classMatches.some(
          (cls) => !OBSIDIAN_GLOBAL_ONLY_CLASSES.has(cls)
        );
        assert.ok(
          hasPluginScopedClass,
          `CSS selector "${selector}" in styles.css lacks a plugin-scoped class and will pollute Obsidian core UI`
        );
      }
    }
  });

  it("does not truncate or pad Obsidian mobile Settings / Community plugins modal-content when enabled", () => {
    const dom = new JSDOM(
      `<!DOCTYPE html>
      <html>
        <head><style>${stylesCss}</style></head>
        <body class="is-mobile is-ios">
          <div class="modal-container mod-dim">
            <div class="modal mod-settings">
              <div class="modal-content vertical-tabs-container">
                <div class="vertical-tab-content-container">
                  <div class="vertical-tab-content" id="community-plugins-tab">
                    <div class="setting-item">
                      <div class="setting-item-control">
                        <input id="community-search" type="text" />
                      </div>
                    </div>
                    <a id="community-link" href="https://obsidian.md">Docs</a>
                  </div>
                  <div class="vertical-tab-content remotely-save-settings-container" id="rs-tab">
                    <div class="setting-item">
                      <div class="setting-item-control">
                        <input id="rs-base-dir" type="text" />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="modal-container mod-dim">
            <div class="modal" id="rs-auth-modal">
              <div class="modal-content" id="rs-auth-modal-content">
                <p><a id="rs-auth-link" href="https://remotelysave.com/auth">auth</a></p>
                <input id="rs-auth-input" type="text" />
              </div>
            </div>
          </div>
        </body>
      </html>`
    );

    const { window } = dom;
    const { document } = window;

    const settingsModalContent = document.querySelector(
      ".modal.mod-settings > .modal-content"
    ) as HTMLElement;
    const communitySearch = document.getElementById(
      "community-search"
    ) as HTMLElement;
    const communityLink = document.getElementById(
      "community-link"
    ) as HTMLElement;

    // 1. Core Obsidian mobile Settings modal-content must remain completely untouched
    const settingsStyle = window.getComputedStyle(settingsModalContent);
    assert.equal(settingsStyle.maxHeight, "");
    assert.equal(settingsStyle.overflowY, "");
    assert.equal(settingsStyle.paddingBottom, "");
    assert.equal(window.getComputedStyle(communitySearch).minWidth, "");
    assert.equal(window.getComputedStyle(communityLink).wordBreak, "");

    // 2. Remotely Save's own setting tab & auth modal receive scoped styles
    const rsBaseDir = document.getElementById("rs-base-dir") as HTMLElement;
    assert.equal(window.getComputedStyle(rsBaseDir).minWidth, "10em");

    const rsAuthModal = document.getElementById("rs-auth-modal") as HTMLElement;
    const rsAuthModalContent = document.getElementById(
      "rs-auth-modal-content"
    ) as HTMLElement;
    markRemotelySaveModal(
      { modalEl: rsAuthModal, contentEl: rsAuthModalContent },
      { authInput: true }
    );

    const rsAuthStyle = window.getComputedStyle(rsAuthModalContent);
    assert.equal(rsAuthStyle.maxHeight, "80dvh");
    assert.equal(rsAuthStyle.overflowY, "auto");
    // Unfocused auth modal must NOT have a permanent 35vh blank bottom gap
    assert.equal(rsAuthStyle.paddingBottom, "");

    const rsAuthLink = document.getElementById("rs-auth-link") as HTMLElement;
    assert.equal(window.getComputedStyle(rsAuthLink).wordBreak, "break-all");
  });

  it("cleanly detaches mobile status bar observer, visualViewport listener, and inline styles on disable/unload", () => {
    const dom = new JSDOM(
      `<!DOCTYPE html>
      <html>
        <body class="is-mobile">
          <div class="app-container">
            <div class="mobile-navbar" style="height: 48px"></div>
            <div class="status-bar"></div>
          </div>
        </body>
      </html>`
    );

    const g = globalThis as unknown as {
      document: Document | undefined;
      window: (Window & typeof globalThis) | undefined;
      MutationObserver: typeof MutationObserver | undefined;
      HTMLElement: typeof HTMLElement | undefined;
    };
    const prevDocument = g.document;
    const prevWindow = g.window;
    const prevMutationObserver = g.MutationObserver;
    const prevHTMLElement = g.HTMLElement;

    const listeners = new Set<EventListenerOrEventListenerObject>();
    const domWin = dom.window as unknown as Omit<
      Window & typeof globalThis,
      "innerHeight" | "visualViewport"
    > & {
      innerHeight: number;
      visualViewport: Pick<
        VisualViewport,
        "height" | "addEventListener" | "removeEventListener"
      >;
    };
    domWin.innerHeight = 800;
    domWin.visualViewport = {
      height: 800,
      addEventListener: (_ev: string, fn: EventListenerOrEventListenerObject) =>
        listeners.add(fn),
      removeEventListener: (
        _ev: string,
        fn: EventListenerOrEventListenerObject
      ) => listeners.delete(fn),
    };

    g.document = dom.window.document;
    g.window = domWin as unknown as Window & typeof globalThis;
    g.MutationObserver = dom.window.MutationObserver;
    g.HTMLElement = dom.window.HTMLElement;

    try {
      const statusbar = dom.window.document.querySelector(
        ".status-bar"
      ) as HTMLElement;
      const observer = changeMobileStatusBar("enable");
      assert.ok(observer, "Expected MutationObserver on enable");
      assert.equal(listeners.size, 1);
      assert.equal(statusbar.style.getPropertyValue("display"), "flex");
      assert.equal(statusbar.style.getPropertyValue("margin-bottom"), "48px");

      // Disabling restores status-bar styles and removes visualViewport listener
      changeMobileStatusBar("disable", observer);
      assert.equal(listeners.size, 0);
      assert.equal(statusbar.style.getPropertyValue("display"), "");
      assert.equal(statusbar.style.getPropertyValue("margin-bottom"), "");

      // Disabling when status-bar was already detached from DOM must not throw
      const observer2 = changeMobileStatusBar("enable");
      assert.equal(listeners.size, 1);
      statusbar.remove();
      assert.doesNotThrow(() => {
        changeMobileStatusBar("disable", observer2);
      });
      assert.equal(listeners.size, 0);
    } finally {
      g.document = prevDocument;
      g.window = prevWindow;
      g.MutationObserver = prevMutationObserver;
      g.HTMLElement = prevHTMLElement;
    }
  });
});

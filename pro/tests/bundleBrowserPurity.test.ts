import { obsidianMockModule } from "../../tests/static_assets/obsidianRuntimeMock.mjs";

import { strict as assert } from "assert";
import { execFileSync } from "child_process";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import vm from "vm";
import * as acorn from "acorn";
import { JSDOM } from "jsdom";

describe("Bundle Purity: Browser/Mobile ES2020 Single-File Target & JSDOM Sandbox", function () {
  this.timeout(60000);

  it("bundles cleanly for pure browser ES2020 environment (zero Node module leaks, mobile WebView loadable)", async () => {
    const repoRoot = path.resolve(__dirname, "../..");
    const mainJsPath = path.join(repoRoot, "main.js");
    execFileSync(process.execPath, ["esbuild.config.mjs", "production"], {
      cwd: repoRoot,
      stdio: "pipe",
    });
    assert.ok(
      fs.existsSync(mainJsPath),
      "esbuild production must emit main.js"
    );
    const bundledCode = fs.readFileSync(mainJsPath, "utf8");
    fs.rmSync(mainJsPath, { force: true });
    assert.ok(bundledCode.length > 1_000_000, "Bundle should be non-trivial");

    // 1. Parse AST strictly as ES2020 — guarantees compatibility with mobile WebViews
    interface AcornNodeLike {
      type?: string;
      callee?: AcornNodeLike;
      name?: string;
      arguments?: AcornNodeLike[];
      value?: unknown;
      [key: string]: unknown;
    }
    let ast: AcornNodeLike | undefined;
    assert.doesNotThrow(() => {
      ast = acorn.parse(bundledCode, {
        ecmaVersion: 2020,
        sourceType: "script",
      }) as unknown as AcornNodeLike;
    }, "Bundled main.js must strictly conform to ES2020 syntax");

    // 2. Walk AST to collect all real top-level/bare require("...") CallExpressions
    const externalRequires = new Set<string>();
    const stack: Array<AcornNodeLike | undefined> = [ast];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      if (
        node.type === "CallExpression" &&
        node.callee?.type === "Identifier" &&
        node.callee.name === "require" &&
        node.arguments?.length === 1 &&
        node.arguments[0]?.type === "Literal" &&
        typeof node.arguments[0].value === "string"
      ) {
        externalRequires.add(node.arguments[0].value);
      }
      for (const key of Object.keys(node)) {
        const child = node[key];
        if (Array.isArray(child)) {
          for (let i = 0; i < child.length; i++) {
            stack.push(child[i] as AcornNodeLike);
          }
        } else if (
          child &&
          typeof child === "object" &&
          (child as AcornNodeLike).type
        ) {
          stack.push(child as AcornNodeLike);
        }
      }
    }
    assert.deepEqual(
      [...externalRequires],
      ["obsidian"],
      `Mobile WebView cannot resolve non-obsidian external modules, found: ${[...externalRequires].join(", ")}`
    );

    // 3. Execute bundle inside a pure JSDOM browser VM context (window === self === globalThis, no Node builtins)
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
      url: "app://obsidian.md/index.html",
      runScripts: "outside-only",
    });
    type SandboxPluginCtor = new (app: unknown, manifest: unknown) => unknown;
    const moduleExports: { default?: SandboxPluginCtor } = {};
    const moduleObj: {
      exports: SandboxPluginCtor | { default?: SandboxPluginCtor };
    } = { exports: moduleExports };
    const w = dom.window as unknown as Record<string, unknown>;
    const globalRecord = globalThis as unknown as Record<string, unknown>;
    Object.defineProperty(w, "crypto", {
      value: crypto.webcrypto,
      configurable: true,
    });
    w.moment = obsidianMockModule.moment;
    for (const webApi of [
      "fetch",
      "Headers",
      "Request",
      "Response",
      "ReadableStream",
      "WritableStream",
      "TransformStream",
      "TextEncoder",
      "TextDecoder",
      "AbortController",
      "AbortSignal",
      "BroadcastChannel",
      "structuredClone",
    ]) {
      if (!w[webApi] && globalRecord[webApi]) {
        w[webApi] = globalRecord[webApi];
      }
    }
    w.Worker = class FakeWebWorker {
      postMessage() {}
      terminate() {}
    };
    w.module = moduleObj;
    w.exports = moduleExports;
    w.require = (id: string) => {
      if (id === "obsidian") {
        return obsidianMockModule;
      }
      throw new Error(`Mobile WebView sandbox forbids require("${id}")`);
    };

    vm.runInContext(bundledCode, dom.getInternalVMContext(), {
      filename: "main.js",
    });
    const rawExports = moduleObj.exports;
    const PluginClass = (
      typeof rawExports === "function" ? rawExports : rawExports?.default
    ) as SandboxPluginCtor;
    assert.equal(
      typeof PluginClass,
      "function",
      "Exported default class must load in pure browser sandbox"
    );
    const pluginInstance = new PluginClass(
      { vault: { getName: () => "MobileVault", configDir: ".obsidian" } },
      { id: "remotely-save", version: "0.5.25" }
    );
    assert.ok(pluginInstance, "Plugin instance should construct cleanly");
  });
});

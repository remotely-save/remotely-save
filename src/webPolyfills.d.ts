// Pure-browser polyfill ambient declarations corresponding strictly to the
// browser polyfills bundled by webpack.config.js and esbuild.config.mjs:
//   - "buffer" (npm `buffer` browser implementation)
//   - "path"   (npm `path-browserify`)
//   - "stream" (npm `stream-browserify`, used for S3 GetObject Readable body fallback)
//   - `global` (aliased to `globalThis` by DefinePlugin / esbuild.injecthelper.mjs)
//
// IMPORTANT: Keep this file as a pure ambient script (no top-level `import` or `export`).
// Do NOT add Node-only built-in modules (fs, http, net, os, child_process, process, etc.) here.

declare const Buffer: typeof import("buffer").Buffer;
type Buffer = import("buffer").Buffer;
declare const global: typeof globalThis;

declare module "path" {
  export interface PlatformPath {
    normalize(p: string): string;
    join(...paths: string[]): string;
    resolve(...pathSegments: string[]): string;
    isAbsolute(p: string): boolean;
    relative(from: string, to: string): string;
    dirname(p: string): string;
    basename(p: string, ext?: string): string;
    extname(p: string): string;
    sep: string;
    delimiter: string;
    posix: PlatformPath;
  }
  export const normalize: PlatformPath["normalize"];
  export const join: PlatformPath["join"];
  export const resolve: PlatformPath["resolve"];
  export const isAbsolute: PlatformPath["isAbsolute"];
  export const relative: PlatformPath["relative"];
  export const dirname: PlatformPath["dirname"];
  export const basename: PlatformPath["basename"];
  export const extname: PlatformPath["extname"];
  export const sep: string;
  export const delimiter: string;
  export const posix: PlatformPath;
}

declare module "stream" {
  export class Readable {
    on(event: "data", listener: (chunk: Uint8Array) => void): this;
    on(event: "end", listener: () => void): this;
    on(event: "error", listener: (err: Error) => void): this;
    on(event: string, listener: (...args: unknown[]) => void): this;
  }
}

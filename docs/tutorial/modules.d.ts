// Ambient modules for the kit's non-JS imports and optional packages. A script file (no
// top-level import or export), so these declare modules rather than augment them.
// Asset imports the kit's esbuild configuration resolves to URLs or text (scripts/build.mjs).
declare module '@jitl/quickjs-ng-wasmfile-release-sync/wasm' { const url: string; export default url; }
declare module '@chronolog/peer-session/quickjs.wasm' { const url: string; export default url; }
declare module '@chronolog/peer-session/sqlite-cas.wasm' { const url: string; export default url; }
declare module '@chronolog/peer-session/state-tree.wasm' { const url: string; export default url; }
declare module '@chronolog/peer-session/rights.wasm' { const url: string; export default url; }
declare module '@chronolog/peer-session/zk-seat.wasm' { const url: string; export default url; }
declare module '*.css' { const css: string; export default css; }

// Optional pure-WASM Opus decoder a native page may install (media/native-audio.mjs).
declare module 'opus-decoder' {
  export class OpusDecoder {
    constructor(options: { sampleRate?: number; channels?: number });
    readonly ready: Promise<void>;
    decodeFrame(frame: Uint8Array): { channelData: Float32Array[]; samplesDecoded: number; sampleRate: number };
    free(): void;
  }
  /** CommonJS builds expose the class on the default export. */
  const commonJs: { OpusDecoder?: typeof OpusDecoder } | undefined;
  export default commonJs;
}

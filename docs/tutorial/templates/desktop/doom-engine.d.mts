// The engine is Emscripten output, which is not type-checked.
export function createEngine(options: { wad: Uint8Array; seat: number; seats: number; [key: string]: unknown }): ReturnType<typeof import('./doom-engine.mjs').createEngine>;

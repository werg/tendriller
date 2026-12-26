const lifeWasm = 'AGFzbQEAAAABJQdgAAF/YAJ/fwF/YAAAYAN/f38AYAV/f39/fwBgAn9/AGAAAX4DFhUAAAAAAAAAAQEDBAMFAwUEAgIAAgYFAwEAAgYGAX8BQQALB1IJBm1lbW9yeQIACHN0YXRlTGVuAAUIZnJhbWVQdHIABgRpbml0AAcFYXBwbHkADwZmaW5pc2gAEQVhbGl2ZQASBnJlbmRlcgATBmRpZ2VzdAAUDAEDCswMFQcAQQQoAgALBwBBCCgCAAsHABAAEAFsCwcAQSAQAmoLCgBBIBACQQF0agsHAEEgEAJqCwQAEAQLUgAgAEEISSAAQYABS3IgAUEISSABQYABS3JyBEBBAA8LQQBBAEGA4Af8CwBBAEHMkpmKAzYCAEEEIAA2AgBBCCABNgIAQRhBAjYCAEEAJABBAQsTAEEgIAEQAXAQAGwgABAAcGpqCykBAX8gACABEAghAyACBEAgAy0AAEUEQCADQQE6AAALBSADQQA6AAALC5sBAQZ/IAIgAGsgACACayACIABOGyEFQQAgAyABayABIANrIAMgAU4bayEGQQFBfyAAIAJIGyEHQQFBfyABIANIGyEIIAUgBmohCQJAA0AgACABIAQQCSAAIAJGIAEgA0ZxDQEgCUEBdCEKIAogBk4EQCAJIAZqIQkgACAHaiEACyAKIAVMBEAgCSAFaiEJIAEgCGohAQsMAAsACwtfAQN/A0BBgOAHIANBAXRqLQAAIQRBgeAHIANBAXRqLQAAIQUgAkEBcQRAQQIgBGshBAsgAkECcQRAQQIgBWshBQsgACAEaiABIAVqQQEQCSADQQFqIQMgA0EFSQ0ACws4AQJ/A0BBoOAHIAJBAXRqIQMgACADLQAAaiABIANBAWotAABqQQEQCSACQQFqIQIgAkEwSQ0ACwtfAQN/A0BBoOEHIANBAXRqLQAAIQRBoeEHIANBAXRqLQAAIQUgAkEBcQRAQSMgBGshBAsgAkECcQRAQQggBWshBQsgACAEaiABIAVqQQEQCSADQQFqIQMgA0EkSQ0ACwt5AQN/QRQoAgBBAWpBsfPd8XlsIABBEHQgAXJzQQFyIQIDQEEAIQMDQCACIAJBDXRzIQIgAiACQRF2cyECIAIgAkEFdHMhAiAAIANqIAEgBGogAkEHcUEDSRAJIANBAWohAyADQRBJDQALIARBAWohBCAEQRBJDQALC+ABAQJ/EAAhBRABIQYgASAFcCEBIAIgBnAhAiAAQQFGIABBAkZyBEAgASACIAMgBXAgBCAGcCAAQQFGEAoPCyAAQQNGBEAgASACIAMQCw8LIABBBEYEQCABIAIQDA8LIABBBUYEQEEQQQE2AgAPCyAAQQZGBEBBEEEANgIADwsgAEEHRgRAQQEkAA8LIABBCEYEQEEgQQAQAvwLAA8LIABBCUYEQCABIAIQDg8LIABBC0YEQCABIAIgAxANDwsgAEEKRgRAQRhBDCABQQEgARsgAUEMSxs2AgBBHEEANgIACwvNAgENfxAAIQAQASEBEAMhCwNAQSAgAyAAbGohBUEgIAFBAWsgA0EBayADRRsgAGxqIQRBIEEAIANBAWogA0EBaiABRhsgAGxqIQZBACECA0AgAEEBayACQQFrIAJFGyEHQQAgAkEBaiACQQFqIABGGyEIIAQgB2otAABBAEcgBCACai0AAEEAR2ogBCAIai0AAEEARyAFIAdqLQAAQQBHamogBSAIai0AAEEARyAGIAdqLQAAQQBHaiAGIAJqLQAAQQBHIAYgCGotAABBAEdqamohCSAFIAJqLQAAIQogCgR/IAlBAkYgCUEDRnIEf0H/ASAKQQFqIApB/wFGGwVBAAsFIAlBA0YLIQwgCyAMOgAAIAtBAWohCyACQQFqIQIgAiAASQ0ACyADQQFqIQMgAyABSQ0AC0EgEAMQAvwKAABBDEEMKAIAQQFqNgIAC0cBAX9BFEEUKAIAQQFqNgIAQRAoAgAEQCMABEAQEAsFQRwoAgBBAWohACAAQRgoAgBPBEBBACEAEBALQRwgADYCAAtBACQACzIBA39BICEAEAMhAQJAA0AgACABTw0BIAIgAC0AAEEAR2ohAiAAQQFqIQAMAAsACyACC38BBH9BICEAEAMhARAEIQICQANAIAAgAU8NASAALQAAIQMgAwRAQSAgAyADQSBLGyEDIAJB3AEgA0EGbGtB+gEgA0EDbGtBCHRyQaABIANBAXRqQRB0QYCAgHhycjYCAAUgAkGHlMB4NgIACyAAQQFqIQAgAkEEaiECDAALAAsLRQICfwF+QqXGiKHInKf5SyECQSAQAmohAQJAA0AgACABTw0BIAIgAC0AAK2FQrODgICAIH4hAiAAQQFqIQAMAAsACyACCwvIAQMAQYDgBwsKAQACAQACAQICAgBBoOAHC2ACAAMABAAIAAkACgAAAgUCBwIMAgADBQMHAwwDAAQFBAcEDAQCBQMFBAUIBQkFCgUCBwMHBAcIBwkHCgcACAUIBwgMCAAJBQkHCQwJAAoFCgcKDAoCDAMMBAwIDAkMCgwAQaDhBwtIGAAWARgBDAINAhQCFQIiAiMCCwMPAxQDFQMiAyMDAAQBBAoEEAQUBBUEAAUBBQoFDgUQBREFFgUYBQoGEAYYBgsHDwcMCA0I'
// SPDX-License-Identifier: MIT
// Appended by life-engine-build.mjs after `const lifeWasm = '<base64>'`. The
// simulation contract: tick({ inputs, render }), save(), restore(bytes),
// stateDigest(), frame(); players() feeds the heads-up display.

export const ops = Object.freeze({
  none: 0, draw: 1, erase: 2, glider: 3, pulsar: 4, pause: 5, resume: 6, step: 7, clear: 8, soup: 9, speed: 10, gun: 11,
});
const MAGIC = 0x3146494c;
let compiled: Promise<WebAssembly.Module> | undefined;

const decode = (text: string) => Uint8Array.fromBase64
  ? Uint8Array.fromBase64(text)
  : Uint8Array.from(atob(text), c => c.charCodeAt(0));

function integer(value: number, maximum: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new RangeError(`${field} must be an integer from 0 through ${maximum}`);
  }
  return value;
}

export interface LifeBoard {
  width: number;
  height: number;
  seed: number[][];
}

export function readBoard(bytes: unknown): LifeBoard {
  if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
  if (!(bytes instanceof Uint8Array) || bytes.length > 4096) throw new TypeError('Expected a Life board');
  const board = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const width = board?.width, height = board?.height;
  if (!Number.isSafeInteger(width) || width < 8 || width > 128 || !Number.isSafeInteger(height) || height < 8 ||
      height > 128 || !Array.isArray(board.seed) || board.seed.length > 64) throw new TypeError('Invalid Life board');
  const seed = board.seed.map((op: number[]) => {
    if (!Array.isArray(op) || op.length < 3 || op.length > 5) throw new TypeError('Invalid Life seed');
    return [integer(op[0] ?? 0, 11, 'op'), integer(op[1] ?? 0, width - 1, 'x'), integer(op[2] ?? 0, height - 1, 'y'),
      integer(op[3] ?? 0, width - 1, 'a'), integer(op[4] ?? 0, height - 1, 'b')];
  });
  return { width, height, seed };
}

export interface LifeExports {
  memory: WebAssembly.Memory;
  init(width: number, height: number): number;
  apply(...op: number[]): void;
  render(): void;
  stateLen(): number;
  alive(): number;
  digest(): bigint;
  finish(): void;
  framePtr(): number;
}

export async function createEngine({ board, seats = 1 }: { board?: unknown; seats?: number } = {}) {
  const { width, height, seed } = readBoard(board);
  integer(seats, 16, 'seats');
  compiled ??= WebAssembly.compile(decode(lifeWasm));
  // The engine's exports, whose shape life-engine.wat fixes
  const exports = (await WebAssembly.instantiate(await compiled)).exports as unknown as LifeExports;
  if (!exports.init(width, height)) throw new Error('Unsupported Life board');
  for (const op of seed) exports.apply(...op);
  exports.render();
  const length = exports.stateLen();
  const header = () => new Int32Array(exports.memory.buffer, 0, 8);
  const status = () => {
    const h = header();
    return { generation: h[3], paused: h[4] === 1, speed: h[6], alive: exports.alive() };
  };
  const op = (input: Record<string, number | undefined>, field: string, maximum: number) => integer(input[field] ?? 0, maximum, field);
  return {
    width, height,
    tick({ inputs, render = true }: { inputs?: unknown; render?: boolean } = {}) {
      if (!Array.isArray(inputs) || inputs.length !== seats) throw new TypeError(`Each tick needs ${seats} inputs`);
      for (const input of inputs as Record<string, number | undefined>[]) {
        exports.apply(op(input, 'op', 11), op(input, 'x', width - 1), op(input, 'y', height - 1),
          op(input, 'a', width - 1), op(input, 'b', height - 1));
      }
      exports.finish();
      if (render) exports.render();
    },
    save: () => new Uint8Array(exports.memory.buffer, 0, length).slice(),
    restore(bytes: unknown) {
      if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new TypeError('Life state has the wrong size');
      const h = new Int32Array(bytes.slice(0, 32).buffer);
      const h0 = h[0] ?? -1, h1 = h[1] ?? -1, h2 = h[2] ?? -1, h3 = h[3] ?? -1, h4 = h[4] ?? -1, h5 = h[5] ?? -1, h6 = h[6] ?? -1, h7 = h[7] ?? -1;
      if (h0 !== MAGIC || h1 !== width || h2 !== height || h3 < 0 || (h4 !== 0 && h4 !== 1) ||
          h5 < 0 || h6 < 1 || h6 > 12 || h7 < 0 || h7 >= h6) throw new TypeError('Invalid Life state');
      new Uint8Array(exports.memory.buffer).set(bytes, 0);
      exports.render();
    },
    stateDigest: () => BigInt.asUintN(64, exports.digest()).toString(16).padStart(16, '0'),
    frame() {
      const start = exports.framePtr();
      return { width, height, rgba: new Uint8ClampedArray(exports.memory.buffer.slice(start, start + width * height * 4)) };
    },
    players: () => Array.from({ length: seats }, status),
  };
}

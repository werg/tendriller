// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level L,
// Versions 1–14) with crisp Unicode half-block terminal rendering (`▀`, `▄`, `█`, ` `).
//
// Powers `tendril qr <url-or-slug>` and `--qr` / `config.qrOnStart` on `session start`,
// `hub init`, `hub join`, `page invite`, and `tunnel start`.
import { readEffectiveConfigSync } from './config-cascade.ts';

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  /** `modules[row][col] === true` means dark module. */
  readonly modules: readonly (readonly boolean[])[];
}

export interface RenderQrOptions {
  /** Quiet zone width in modules around all four sides (default 2). */
  readonly quietZone?: number;
  /**
   * Polarity for terminal rendering:
   * - `true` (default): renders light modules (and quiet zone) as bright blocks (`█`) and dark modules as spaces (` `),
   *   which scans reliably on dark-background terminals without ANSI color codes.
   * - `false`: renders dark modules as blocks (`█`) and light modules as spaces (` `), for light-background terminals.
   */
  readonly invert?: boolean;
}

interface VersionSpec {
  readonly version: number;
  readonly dataCodewords: number;
  readonly ecPerBlock: number;
  readonly blocks: readonly (readonly [count: number, dataWords: number])[];
  readonly alignment: readonly number[];
}

// ISO/IEC 18004 Table 9 (EC Level L) + Annex E alignment center coordinates for Versions 1–14.
const VERSION_SPECS: readonly VersionSpec[] = [
  { version: 1, dataCodewords: 19, ecPerBlock: 7, blocks: [[1, 19]], alignment: [] },
  { version: 2, dataCodewords: 34, ecPerBlock: 10, blocks: [[1, 34]], alignment: [6, 18] },
  { version: 3, dataCodewords: 55, ecPerBlock: 15, blocks: [[1, 55]], alignment: [6, 22] },
  { version: 4, dataCodewords: 80, ecPerBlock: 20, blocks: [[1, 80]], alignment: [6, 26] },
  { version: 5, dataCodewords: 108, ecPerBlock: 26, blocks: [[1, 108]], alignment: [6, 30] },
  { version: 6, dataCodewords: 136, ecPerBlock: 18, blocks: [[2, 68]], alignment: [6, 34] },
  { version: 7, dataCodewords: 156, ecPerBlock: 20, blocks: [[2, 78]], alignment: [6, 22, 38] },
  { version: 8, dataCodewords: 194, ecPerBlock: 24, blocks: [[2, 97]], alignment: [6, 24, 42] },
  { version: 9, dataCodewords: 232, ecPerBlock: 30, blocks: [[2, 116]], alignment: [6, 26, 46] },
  { version: 10, dataCodewords: 274, ecPerBlock: 18, blocks: [[2, 68], [2, 69]], alignment: [6, 28, 50] },
  { version: 11, dataCodewords: 324, ecPerBlock: 20, blocks: [[4, 81]], alignment: [6, 30, 54] },
  { version: 12, dataCodewords: 370, ecPerBlock: 24, blocks: [[2, 92], [2, 93]], alignment: [6, 32, 58] },
  { version: 13, dataCodewords: 428, ecPerBlock: 26, blocks: [[4, 107]], alignment: [6, 34, 62] },
  { version: 14, dataCodewords: 461, ecPerBlock: 30, blocks: [[3, 115], [1, 116]], alignment: [6, 26, 46, 66] },
];

// GF(256) multiplication modulo x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

/** Compute Reed-Solomon generator polynomial coefficients (leading x^degree term omitted, highest-to-lowest). */
function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      const coef = poly[j]!;
      next[j] = (next[j]! ^ coef) & 0xff;
      next[j + 1] = (next[j + 1]! ^ gfMul(coef, root)) & 0xff;
    }
    poly = next;
  }
  return poly.subarray(1);
}

/** Compute `ecCount` Reed-Solomon error correction bytes for `data`. */
function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] = rem[j]! ^ gfMul(gen[j]!, factor);
      }
    }
  }
  return rem;
}

function chooseVersion(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const capacityBytes = Math.floor((spec.dataCodewords * 8 - 4 - countBits) / 8);
    if (byteLength <= capacityBytes) return spec;
  }
  throw Object.assign(
    new Error(`QR payload (${byteLength} bytes) exceeds maximum supported capacity (458 bytes, Version 14-L).`),
    { code: 'qr_payload_too_long', exit: 64 },
  );
}

function appendBits(out: number[], value: number, bitCount: number): void {
  for (let i = bitCount - 1; i >= 0; i--) {
    out.push((value >>> i) & 1);
  }
}

function buildCodewords(payload: Uint8Array, spec: VersionSpec): Uint8Array {
  const bits: number[] = [];
  // Byte mode indicator (0100)
  appendBits(bits, 0b0100, 4);
  // Character count indicator (8 bits for V1-9, 16 bits for V10-26)
  appendBits(bits, payload.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < payload.length; i++) {
    appendBits(bits, payload[i]!, 8);
  }
  const totalDataBits = spec.dataCodewords * 8;
  // Terminator (up to 4 zero bits)
  const terminator = Math.min(4, totalDataBits - bits.length);
  for (let i = 0; i < terminator; i++) bits.push(0);
  // Pad to byte boundary
  while (bits.length % 8 !== 0) bits.push(0);
  const dataBytes = new Uint8Array(spec.dataCodewords);
  const filledBytes = bits.length / 8;
  for (let i = 0; i < filledBytes; i++) {
    let byte = 0;
    for (let b = 0; b < 8; b++) byte = (byte << 1) | bits[i * 8 + b]!;
    dataBytes[i] = byte;
  }
  // Alternate pad codewords 0xEC, 0x11
  for (let i = filledBytes; i < spec.dataCodewords; i++) {
    dataBytes[i] = (i - filledBytes) % 2 === 0 ? 0xec : 0x11;
  }

  // Split into RS blocks and compute EC bytes per block
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  let maxDataLen = 0;
  for (const [count, words] of spec.blocks) {
    for (let b = 0; b < count; b++) {
      const slice = dataBytes.subarray(offset, offset + words);
      offset += words;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock));
      if (words > maxDataLen) maxDataLen = words;
    }
  }

  // Interleave data codewords, then EC codewords
  const totalCodewords = spec.dataCodewords + ecBlocks.length * spec.ecPerBlock;
  const interleaved = new Uint8Array(totalCodewords);
  let pos = 0;
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) interleaved[pos++] = block[i]!;
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) {
      interleaved[pos++] = block[i]!;
    }
  }
  return interleaved;
}

function formatBitsForMask(mask: number): number {
  // Error Correction Level L = 01
  const data = (0b01 << 3) | (mask & 0b111);
  let rem = data;
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBitsFor(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i++) {
    rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  }
  return (version << 12) | rem;
}

function maskPredicate(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function drawFormatBits(modules: boolean[][], isFunc: boolean[][], size: number, mask: number): void {
  const bits = formatBitsForMask(mask);
  const set = (r: number, c: number, dark: boolean) => {
    modules[r]![c] = dark;
    isFunc[r]![c] = true;
  };
  // Copy 1 (around top-left finder)
  for (let i = 0; i <= 5; i++) set(i, 8, Boolean((bits >>> i) & 1));
  set(7, 8, Boolean((bits >>> 6) & 1));
  set(8, 8, Boolean((bits >>> 7) & 1));
  set(8, 7, Boolean((bits >>> 8) & 1));
  for (let i = 9; i < 15; i++) set(8, 14 - i, Boolean((bits >>> i) & 1));
  // Copy 2 (top-right and bottom-left)
  for (let i = 0; i < 8; i++) set(8, size - 1 - i, Boolean((bits >>> i) & 1));
  for (let i = 8; i < 15; i++) set(size - 15 + i, 8, Boolean((bits >>> i) & 1));
  // Fixed dark module
  set(size - 8, 8, true);
}

function drawFunctionPatterns(modules: boolean[][], isFunc: boolean[][], spec: VersionSpec): void {
  const size = 17 + 4 * spec.version;
  const set = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r]![c] = dark;
      isFunc[r]![c] = true;
    }
  };

  // Timing patterns
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }

  // Three finder patterns + 1-module white separator
  const drawFinder = (centerR: number, centerC: number) => {
    for (let dr = -4; dr <= 4; dr++) {
      for (let dc = -4; dc <= 4; dc++) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        set(centerR + dr, centerC + dc, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(3, size - 4);
  drawFinder(size - 4, 3);

  // Alignment patterns (skip corners that overlap finders)
  const centers = spec.alignment;
  for (let i = 0; i < centers.length; i++) {
    for (let j = 0; j < centers.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) continue;
      const cr = centers[i]!;
      const cc = centers[j]!;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          set(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
        }
      }
    }
  }

  // Reserve format areas (mask 0 placeholder; overwritten when scoring masks)
  drawFormatBits(modules, isFunc, size, 0);

  // Version info blocks (Versions 7+)
  if (spec.version >= 7) {
    const bits = versionBitsFor(spec.version);
    for (let i = 0; i < 18; i++) {
      const dark = Boolean((bits >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      set(a, b, dark);
      set(b, a, dark);
    }
  }
}

function drawCodewords(modules: boolean[][], isFunc: boolean[][], codewords: Uint8Array): void {
  const size = modules.length;
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      const upward = ((right + 1) & 2) === 0;
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (isFunc[r]![c]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          dark = Boolean((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1);
          bitIndex++;
        }
        modules[r]![c] = dark;
      }
    }
  }
}

function finderLikePenalty(line: readonly boolean[]): number {
  let score = 0;
  for (let i = 0; i <= line.length - 11; i++) {
    const matchA = line[i] && !line[i + 1] && line[i + 2] && line[i + 3] && line[i + 4] && !line[i + 5] && line[i + 6]
      && !line[i + 7] && !line[i + 8] && !line[i + 9] && !line[i + 10];
    const matchB = !line[i] && !line[i + 1] && !line[i + 2] && !line[i + 3] && line[i + 4] && !line[i + 5] && line[i + 6]
      && line[i + 7] && line[i + 8] && !line[i + 9] && line[i + 10];
    if (matchA || matchB) score += 40;
  }
  return score;
}

function penaltyScore(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1 & Rule 3 across rows
  for (let r = 0; r < size; r++) {
    const row = modules[r]!;
    let runColor = row[0]!;
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (row[c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = row[c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
    penalty += finderLikePenalty(row);
  }

  // Rule 1 & Rule 3 across columns
  const colBuf: boolean[] = new Array(size);
  for (let c = 0; c < size; c++) {
    let runColor = modules[0]![c]!;
    let runLen = 1;
    colBuf[0] = runColor;
    for (let r = 1; r < size; r++) {
      const val = modules[r]![c]!;
      colBuf[r] = val;
      if (val === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = val;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
    penalty += finderLikePenalty(colBuf);
  }

  // Rule 2: 2x2 uniform blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r]![c]!;
      if (v === modules[r]![c + 1] && v === modules[r + 1]![c] && v === modules[r + 1]![c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark/light balance
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r]![c]) dark++;
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(dark * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

/** Encode a UTF-8 string into an ISO/IEC 18004 QR Code matrix (Byte mode, Level L, Versions 1–14). */
export function encodeQrMatrix(text: string): QrMatrix {
  const payload = new TextEncoder().encode(text);
  const spec = chooseVersion(payload.length);
  const size = 17 + 4 * spec.version;
  const base: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const isFunc: boolean[][] = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));

  drawFunctionPatterns(base, isFunc, spec);
  const codewords = buildCodewords(payload, spec);
  drawCodewords(base, isFunc, codewords);

  let bestPenalty = Infinity;
  let bestModules: boolean[][] = base;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = base.map((row, r) =>
      row.map((val, c) => (isFunc[r]![c] ? val : (maskPredicate(mask, r, c) ? !val : val))),
    );
    const funcCopy = isFunc.map(row => [...row]);
    drawFormatBits(candidate, funcCopy, size, mask);
    const score = penaltyScore(candidate);
    if (score < bestPenalty) {
      bestPenalty = score;
      bestModules = candidate;
    }
  }

  return { version: spec.version, size, modules: bestModules };
}

/** Render a QR Code using crisp Unicode half-block characters (`▀`, `▄`, `█`, ` `) with quiet zone. */
export function renderTerminalQr(text: string, { quietZone = 2, invert = true }: RenderQrOptions = {}): string {
  const matrix = encodeQrMatrix(text);
  return renderQrMatrix(matrix, { quietZone, invert });
}

export function renderQrMatrix(matrix: QrMatrix, { quietZone = 2, invert = true }: RenderQrOptions = {}): string {
  const qz = Math.max(0, Math.min(8, Math.floor(quietZone)));
  const total = matrix.size + qz * 2;
  const isDark = (r: number, c: number): boolean => {
    const mr = r - qz;
    const mc = c - qz;
    if (mr < 0 || mr >= matrix.size || mc < 0 || mc >= matrix.size) return false;
    return Boolean(matrix.modules[mr]?.[mc]);
  };
  const filled = (r: number, c: number): boolean => (invert ? !isDark(r, c) : isDark(r, c));

  const lines: string[] = [];
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c++) {
      const top = filled(r, c);
      const bottom = r + 1 < total ? filled(r + 1, c) : (invert ? true : false);
      if (top && bottom) line += '█';
      else if (top && !bottom) line += '▀';
      else if (!top && bottom) line += '▄';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * Optionally print a terminal QR code to stderr (never corrupting stdout JSON)
 * when `--qr` is explicitly passed or when `config.qrOnStart` is enabled on a TTY.
 */
export function maybePrintTerminalQr(
  url: string | null | undefined,
  {
    explicit = false,
    label,
    invert,
    stream = process.stderr,
    cwd,
    workspaceDir,
  }: {
    explicit?: boolean;
    label?: string;
    invert?: boolean;
    stream?: Pick<NodeJS.WriteStream, 'write' | 'isTTY'>;
    cwd?: string;
    workspaceDir?: string | null;
  } = {},
): boolean {
  if (!url || typeof url !== 'string') return false;
  let shouldPrint = explicit;
  if (!shouldPrint && stream.isTTY) {
    try {
      shouldPrint = readEffectiveConfigSync({ cwd, workspaceDir }).qrOnStart === true;
    } catch {
      shouldPrint = false;
    }
  }
  if (!shouldPrint) return false;
  try {
    const rendered = renderTerminalQr(url, { ...(invert !== undefined ? { invert } : {}) });
    const header = label ? `\n${label}\n` : '\n';
    stream.write(`${header}${rendered}\n${url}\n\n`);
    return true;
  } catch {
    return false;
  }
}

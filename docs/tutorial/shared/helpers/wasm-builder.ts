// SPDX-License-Identifier: MIT
import type { createOsBridge } from '@tendriller/core/os-bridge';
import type { OsState } from '@chronolog/wasm-os/shapes';
import { operation, planOperations } from './operation.ts';
import { planBuild, buildPackage, publicationPlan, type BuildRecipe } from './build-plan.ts';

export const DERIVATION_FORMAT = 'tendriller/build-recipe/v2';
export const BUILD_RECEIPT_FORMAT = 'tendriller/build-receipt/v2';

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();
const PACKAGE_MAX_BYTES = 1024 * 1024;

export type OsBridge = ReturnType<typeof createOsBridge>;
export type { BuildRecipe };

/** The metered work of a compiler run. */
export type BuildUsage = { wasmOps?: number } & Readonly<Record<string, number>>;

/** What a build keeps to show where its output came from. */
export interface BuildReceipt {
  format: string;
  operationId: string;
  drvHash: string;
  sourceSha256: string;
  rawDigest: string;
  outputSha256: string;
  compiler: string;
  compilerRef: string;
  validatorRef: string;
  usage: BuildUsage | undefined;
}

/** A build the consumer's topic recorded, by `drvHash`. */
export interface RetainedBuild {
  drv: unknown;
  drvHash: string;
  rawDigest: string;
  operationId: string;
  usage?: BuildUsage;
}

/** A file a build leaves on the drive. */
export type BuildOutput = { path: string; mediaType: string } & (
  | { bytes: Uint8Array; text?: undefined }
  | { text: string; bytes?: undefined }
);

/**
 * Deterministic canonical JSON serialization (sorted object keys).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(',')}}`;
}

/**
 * SHA-256 hex digest over Uint8Array or UTF-8 string.
 */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? TEXT_ENCODER.encode(input) : input;
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>); // never shared memory
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

function readUleb128(bytes: Uint8Array, offset: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < bytes.length) {
    const byte = bytes[pos++];
    if (byte === undefined) break;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result >>> 0, next: pos };
    shift += 7;
    if (shift > 35) throw new Error('WASM_INVALID_LEB128');
  }
  throw new Error('WASM_TRUNCATED_LEB128');
}

/**
 * Deterministic WebAssembly binary optimizer: strips all non-semantic custom sections
 * (`section id == 0`: debug info, `name`, `producers`, `target_features`, etc.) while
 * preserving every semantic section (`1..12`) bit-for-bit.
 */
export function stripWasmCustomSections(wasmBytes: Uint8Array | ArrayBuffer) {
  const bytes = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
  if (
    bytes.length < 8 ||
    bytes[0] !== 0x00 ||
    bytes[1] !== 0x61 ||
    bytes[2] !== 0x73 ||
    bytes[3] !== 0x6d ||
    bytes[4] !== 0x01 ||
    bytes[5] !== 0x00 ||
    bytes[6] !== 0x00 ||
    bytes[7] !== 0x00
  ) {
    throw new Error('WASM_INVALID_HEADER');
  }
  const kept = [bytes.subarray(0, 8)];
  const strippedSections: string[] = [];
  let pos = 8;
  while (pos < bytes.length) {
    const sectionStart = pos;
    const id = bytes[pos++];
    const { value: size, next } = readUleb128(bytes, pos);
    const sectionEnd = next + size;
    if (sectionEnd > bytes.length) throw new Error('WASM_TRUNCATED_SECTION');
    if (id === 0) {
      let name = 'custom';
      try {
        const { value: nameLen, next: nameStart } = readUleb128(bytes, next);
        if (nameStart + nameLen <= sectionEnd) {
          name = TEXT_DECODER.decode(bytes.subarray(nameStart, nameStart + nameLen));
        }
      } catch {}
      strippedSections.push(name);
    } else {
      kept.push(bytes.subarray(sectionStart, sectionEnd));
    }
    pos = sectionEnd;
  }
  const totalLen = kept.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let off = 0;
  for (const chunk of kept) {
    out.set(chunk, off);
    off += chunk.byteLength;
  }
  return {
    bytes: out,
    rawBytes: bytes.byteLength,
    optimizedBytes: out.byteLength,
    savedBytes: bytes.byteLength - out.byteLength,
    strippedSections,
  };
}

// Adapt the C compiler's one defined memory to the portable ABI. The
// original compiler output is retained verbatim in the package for audit.
export function executableBytes(
  raw: Uint8Array | ArrayBuffer,
  language: string,
  kind: string,
): Uint8Array<ArrayBuffer> {
  const { bytes } = stripWasmCustomSections(raw);
  if (language !== 'c' || kind !== 'rgba-wasm') return bytes;
  const sections = [bytes.slice(0, 8)];
  let memory = false,
    imported = false;
  for (let i = 8; i < bytes.length; ) {
    const start = i,
      id = bytes[i++];
    if (id === undefined) break;
    const { value: size, next } = readUleb128(bytes, i);
    i = next + size;
    if (id === 2) throw Error('Unexpected C imports');
    if (!imported && id > 2) {
      sections.push(Uint8Array.of(2, 15, 1, 3, 101, 110, 118, 6, 109, 101, 109, 111, 114, 121, 2, 0, 1));
      imported = true;
    }
    if (id === 5) {
      if (size !== 3 || bytes[next] !== 1 || bytes[next + 1] !== 0 || bytes[next + 2] !== 1)
        throw Error('Expected one C memory page');
      memory = true;
    } else sections.push(bytes.slice(start, i));
  }
  if (!memory) throw Error('Missing C memory');
  const output = new Uint8Array(sections.reduce((sum, s) => sum + s.length, 0));
  let pos = 0;
  for (const section of sections) {
    output.set(section, pos);
    pos += section.length;
  }
  return output;
}

/**
 * Validate compiled Wasm ABI for either `rgba-wasm` (`env.memory` + `step`) or `wasi-cli` (`_start` + `memory`).
 */
export async function validateCompiledWasmAbi(wasmBytes: BufferSource, kind = 'rgba-wasm') {
  const mod = await WebAssembly.compile(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  const exports = WebAssembly.Module.exports(mod);
  if (kind === 'rgba-wasm') {
    const firstImport = imports[0];
    const okImport =
      imports.length === 1 &&
      firstImport?.module === 'env' &&
      firstImport.name === 'memory' &&
      firstImport.kind === 'memory';
    const hasStep = exports.some((e) => e.kind === 'function' && e.name === 'step');
    if (!okImport || !hasStep) {
      throw new Error(
        `ABI_INVALID_RGBA_WASM: expected single import env.memory and export step (got imports=${imports.map((i) => `${i.module}.${i.name}`).join(',')})`
      );
    }
    return { imports, exports };
  }
  if (kind === 'wasi-cli') {
    const hasStart = exports.some((e) => e.kind === 'function' && e.name === '_start');
    const hasMem = exports.some((e) => e.kind === 'memory' && e.name === 'memory');
    const badImport = imports.find((i) => i.module !== 'wasi_snapshot_preview1' || i.kind !== 'function');
    if (!hasStart || !hasMem || badImport) {
      throw new Error(
        `ABI_INVALID_WASI_CLI: expected _start, memory, and only wasi_snapshot_preview1 imports`
      );
    }
    return { imports, exports };
  }
  throw new Error(`UNKNOWN_BUILD_KIND:${kind}`);
}

export interface DerivationRecipeInput {
  name?: string;
  title?: string;
  kind?: string;
  language?: string;
  sourcePath?: string;
  sourceSha256?: string;
  compiler?: { tool?: string; ref?: string | null } | null;
  validatorRef?: string;
  display?: { width: number; height: number; stateBytes: number; buttons: readonly string[] } | null;
}

/**
 * Build a canonical `tendriller/build-recipe/v2` derivation descriptor and its deterministic `drvHash`.
 */
export async function createDerivationDescriptor({
  name,
  title,
  kind = 'rgba-wasm',
  language = 'c',
  sourcePath,
  sourceSha256,
  compiler = { tool: language === 'c' ? 'wcc' : 'wasm-tools', ref: null },
  validatorRef,
  display = null,
}: DerivationRecipeInput) {
  const cleanName = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  if (!/^[a-z][a-z0-9-]{0,43}$/u.test(cleanName)) {
    throw new Error(
      'App name must start with a letter and use lowercase letters, digits, or hyphens (max 44 chars).'
    );
  }
  const drv = {
    format: DERIVATION_FORMAT,
    name: cleanName,
    title: String(title || cleanName)
      .trim()
      .slice(0, 48),
    kind,
    language,
    sourcePath,
    sourceSha256,
    compiler: {
      tool: String(compiler?.tool || 'unknown'),
      ...(compiler?.ref ? { ref: String(compiler.ref) } : {}),
    },
    validatorRef,
    optimizer: 'portable-v2',
    abi: kind === 'rgba-wasm' ? 'chronolog/rgba-wasm/v1' : 'wasi-proc-v3',
    ...(display ? { display } : {}),
  };
  const drvHash = await sha256Hex(canonicalJson(drv));
  return { drv, drvHash };
}

export interface CompileAppInSandboxOptions {
  name?: string;
  title?: string;
  language?: string;
  sourcePath?: string;
  kind?: string;
  width?: number;
  height?: number;
  stateBytes?: number;
  buttons?: readonly string[];
  builds?: Readonly<Record<string, RetainedBuild>>;
  /** What records the recipe with the run. */
  consumer?: { topic: string; command: string };
  operationId?: string;
  onProgress?: (message: string) => unknown;
}

export async function compileAppInSandbox(
  os: Pick<OsBridge, 'file' | 'run' | 'environment' | 'writeFiles'>,
  {
    name,
    title,
    language = 'c',
    sourcePath,
    kind = 'rgba-wasm',
    width = 96,
    height = 72,
    stateBytes = 16,
    buttons = ['Step', 'Palette', 'Reset'],
    builds = {},
    consumer = { topic: 'wm', command: 'recordBuild' },
    operationId = 'build.' + crypto.randomUUID(),
    onProgress = () => {},
  }: CompileAppInSandboxOptions = {},
) {
  const cleanVfsPath = String(sourcePath || '').replace(/^\/mnt(?=\/)/u, '');
  if (!cleanVfsPath.startsWith('/'))
    throw new Error('Source path must be an absolute VFS path (e.g. /shared/apps/plasma-c/app.c).');
  const srcText = await os.file(cleanVfsPath).readText();
  if (typeof srcText !== 'string' || !srcText.trim())
    throw new Error(`Source file is empty or missing: ${cleanVfsPath}`);

  const sourceSha256 = await sha256Hex(srcText);
  const compilerTool = language === 'c' ? 'wcc' : 'wasm-tools';
  const { packages } = (await os.environment()) as { packages: OsState['packages'] };
  const compilerRef = packages[compilerTool]?.ref;
  const validatorRef = packages['wasm-tools']?.ref;
  if (!compilerRef || !validatorRef) throw Error('Compiler or validator unavailable.');
  const display = kind === 'rgba-wasm' ? { width, height, stateBytes, buttons } : null;

  const { drv, drvHash } = await createDerivationDescriptor({
    name,
    title,
    kind,
    language,
    sourcePath: cleanVfsPath,
    sourceSha256,
    compiler: { tool: compilerTool, ref: compilerRef },
    validatorRef,
    display,
  });

  const plan = planBuild(drv as unknown as BuildRecipe, drvHash); // planBuild checks each field
  if (!plan) throw Error('Unsupported build recipe or source path.');
  const buildDir = plan.dir;
  // The recipe is closed for WAT and single translation units without
  // preprocessing. Never reuse arbitrary headers via a source-only key.
  const closed = language === 'wat' || !/#|%:|\?\?=|__/u.test(srcText);
  const cached = closed ? builds[drvHash] : undefined;
  let raw: Uint8Array | null = null;
  let rawDigest = '';
  let usage: BuildUsage | undefined;
  let reused = false;
  const output = os.file(plan.out.slice(4));
  if (cached?.drvHash === drvHash && canonicalJson(cached.drv) === canonicalJson(drv) &&
      cached.operationId && (cached.usage?.wasmOps ?? 0) > 0) {
    onProgress('Checking retained compiler output…');
    const candidate = await output.readBytes().catch(() => null);
    if (candidate && await sha256Hex(candidate) === cached.rawDigest) {
      raw = candidate;
      rawDigest = cached.rawDigest;
      operationId = cached.operationId;
      usage = cached.usage;
      reused = true;
    }
  }
  if (!reused) {
    onProgress('Compiling and validating with the pinned OS tools…');
    const run = await os.run(plan.cmd, {
      operationId,
      also: [{ topic: consumer.topic, command: consumer.command, input: { command: consumer.command, arguments: { recipe: canonicalJson(drv) } } }],
    });
    if (!run.ok) throw Error(run.reason || run.stderr || 'Compiler failed');
    raw = await os.file(plan.out.slice(4)).readBytes();
    if (!raw) throw Error('Compiler output changed after settlement.');
    rawDigest = await sha256Hex(raw);
    if (!run.stdout?.includes(rawDigest)) throw Error('Compiler output changed after settlement.');
    usage = run.usage as BuildUsage | undefined;
  }
  if (!raw) throw Error('Compiler output changed after settlement.');
  const bytes = executableBytes(raw, language, kind);
  await validateCompiledWasmAbi(bytes, kind);
  const outputSha256 = await sha256Hex(bytes);
  const opt = {
    bytes,
    rawBytes: raw.length,
    optimizedBytes: bytes.length,
    savedBytes: raw.length - bytes.length,
  };
  const receipt: BuildReceipt = {
    format: BUILD_RECEIPT_FORMAT,
    operationId,
    drvHash,
    sourceSha256,
    rawDigest,
    outputSha256,
    compiler: compilerTool,
    compilerRef,
    validatorRef,
    usage,
  };
  let packageDoc: { wasm?: unknown } | null = null;
  let packageBytes: Uint8Array | null = null;
  let packageBuild: string | null = null;

  const extraWrites: BuildOutput[] = [
    { path: `${buildDir}/${drv.name}.opt.wasm`, bytes: opt.bytes, mediaType: 'application/wasm' },
    {
      path: `${buildDir}/${drv.name}.drv.json`,
      text: `${JSON.stringify(drv, null, 2)}\n`,
      mediaType: 'application/json',
    },
    {
      path: `${buildDir}/${drv.name}.receipt.json`,
      text: `${JSON.stringify(receipt, null, 2)}\n`,
      mediaType: 'application/json',
    },
  ];

  if (kind === 'rgba-wasm') {
    const pkgJson = buildPackage(drv as unknown as BuildRecipe, drvHash, bytesToBase64(raw)); // planBuild accepted it
    packageDoc = JSON.parse(pkgJson);
    packageBytes = TEXT_ENCODER.encode(pkgJson);
    if (packageBytes.byteLength > PACKAGE_MAX_BYTES) {
      throw new Error(`Compiled package exceeds 1 MiB (${packageBytes.byteLength} bytes).`);
    }
    packageBuild = await sha256Hex(packageBytes);
    extraWrites.push({
      path: `${buildDir}/${drv.name}.pkg.json`,
      text: pkgJson,
      mediaType: 'application/json',
    });
  }

  onProgress('Committing optimized Wasm & build receipt to CAS VFS…');
  await stageOutputs(os, extraWrites);

  return {
    drv,
    drvHash,
    receipt,
    reused,
    wasmBytes: opt.bytes,
    rawBytes: opt.rawBytes,
    optimizedBytes: opt.optimizedBytes,
    savedBytes: opt.savedBytes,
    outputSha256,
    packageDoc,
    packageBytes,
    packageBuild,
    buildDir,
  };
}

/** Curated editable starter apps pre-seeded under `/shared/apps/` for 1-click in-sandbox Wasm compilation. */
export const STARTER_BUILD_APPS = Object.freeze([
  Object.freeze({
    id: 'plasma-c',
    name: 'plasma',
    title: 'Plasma Synth (C)',
    language: 'c',
    kind: 'rgba-wasm',
    sourcePath: '/shared/apps/plasma-c/app.c',
    width: 96,
    height: 72,
    stateBytes: 16,
    buttons: ['Step', 'Palette', 'Reset'],
    description:
      'Interactive C ripple & plasma synthesizer compiled live in-browser via /pkg/wcc + /pkg/wasm-tools.',
    source: [
      '/* Interactive Plasma Synth compiled inside Chronolog OS via /pkg/wcc (340 KiB C compiler) */',
      '/* ABI: chronolog/rgba-wasm/v1 — 16 bytes state at 0..15, 96x72 RGBA pixels at 16..27663 */',
      'void step(int action, int tap_x, int tap_y) {',
      '  unsigned char *state = (unsigned char *)0;',
      '  unsigned char *fb = (unsigned char *)16;',
      '  int tick = (int)state[0];',
      '  int palette = (int)state[1];',
      '  int cx = (int)state[2];',
      '  int cy = (int)state[3];',
      '  if (action == 0 || action == 3) {',
      '    tick = 0; palette = 0; cx = 48; cy = 36;',
      '  } else if (action == -1) {',
      '    cx = tap_x; cy = tap_y; tick = (tick + 3) & 255;',
      '  } else if (action == 1) {',
      '    tick = (tick + 9) & 255;',
      '  } else if (action == 2) {',
      '    palette = (palette + 1) & 3;',
      '  }',
      '  state[0] = (unsigned char)tick;',
      '  state[1] = (unsigned char)palette;',
      '  state[2] = (unsigned char)cx;',
      '  state[3] = (unsigned char)cy;',
      '  for (int y = 0; y < 72; y++) {',
      '    for (int x = 0; x < 96; x++) {',
      '      int dx = x - cx;',
      '      int dy = y - cy;',
      '      int dist = (dx * dx + dy * dy) >> 3;',
      '      int wave = (x * 4 + y * 3 + dist + tick * 6) & 255;',
      '      int off = (y * 96 + x) * 4;',
      '      int r = (palette == 0) ? ((wave + 20) & 255) : (palette == 1) ? ((255 - wave) & 255) : ((wave ^ dist) & 255);',
      '      int g = (palette == 0) ? (((wave * 2) ^ dist) & 255) : (palette == 2) ? ((wave + 90) & 255) : ((180 - (wave >> 1)) & 255);',
      '      int b = (palette == 3) ? ((wave + 120) & 255) : ((255 - (wave >> 1) + palette * 36) & 255);',
      '      if (dx * dx + dy * dy < 12) { r = 255; g = 250; b = 220; }',
      '      fb[off + 0] = (unsigned char)r;',
      '      fb[off + 1] = (unsigned char)g;',
      '      fb[off + 2] = (unsigned char)b;',
      '      fb[off + 3] = 255;',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'mandelbrot-wat',
    name: 'mandelbrot',
    title: 'Mandelbrot (WAT)',
    language: 'wat',
    kind: 'rgba-wasm',
    sourcePath: '/shared/apps/mandelbrot-wat/app.wat',
    width: 96,
    height: 72,
    stateBytes: 16,
    buttons: ['Zoom In', 'Zoom Out', 'Reset'],
    description:
      'Hand-crafted WebAssembly Text fractal explorer assembled & stripped in-browser via /pkg/wasm-tools.',
    source: [
      ';; Interactive Mandelbrot Explorer — compiled live via /pkg/wasm-tools',
      ';; State (i32 at 0..12): [0]=cx(fp10), [4]=cy(fp10), [8]=scale(fp10)',
      '(module',
      '  (import "env" "memory" (memory 1))',
      '  (func (export "step") (param $act i32) (param $tx i32) (param $ty i32)',
      '    (local $cx i32) (local $cy i32) (local $scale i32)',
      '    (local $x i32) (local $y i32) (local $cr i32) (local $ci i32)',
      '    (local $zr i32) (local $zi i32) (local $zr2 i32) (local $zi2 i32) (local $iter i32) (local $off i32)',
      '    (if (i32.or (i32.eqz (local.get $act)) (i32.eq (local.get $act) (i32.const 3)))',
      '      (then',
      '        (i32.store (i32.const 0) (i32.const -512))',
      '        (i32.store (i32.const 4) (i32.const 0))',
      '        (i32.store (i32.const 8) (i32.const 36))',
      '      )',
      '    )',
      '    (local.set $cx (i32.load (i32.const 0)))',
      '    (local.set $cy (i32.load (i32.const 4)))',
      '    (local.set $scale (i32.load (i32.const 8)))',
      '    (if (i32.eq (local.get $act) (i32.const -1))',
      '      (then',
      '        (local.set $cx (i32.add (local.get $cx) (i32.mul (i32.sub (local.get $tx) (i32.const 48)) (local.get $scale))))',
      '        (local.set $cy (i32.add (local.get $cy) (i32.mul (i32.sub (local.get $ty) (i32.const 36)) (local.get $scale))))',
      '        (local.set $scale (i32.div_s (i32.mul (local.get $scale) (i32.const 3)) (i32.const 4)))',
      '        (if (i32.lt_s (local.get $scale) (i32.const 1)) (then (local.set $scale (i32.const 1))))',
      '      )',
      '    )',
      '    (if (i32.eq (local.get $act) (i32.const 1))',
      '      (then',
      '        (local.set $scale (i32.div_s (i32.mul (local.get $scale) (i32.const 2)) (i32.const 3)))',
      '        (if (i32.lt_s (local.get $scale) (i32.const 1)) (then (local.set $scale (i32.const 1))))',
      '      )',
      '    )',
      '    (if (i32.eq (local.get $act) (i32.const 2))',
      '      (then',
      '        (local.set $scale (i32.div_s (i32.mul (local.get $scale) (i32.const 3)) (i32.const 2)))',
      '        (if (i32.gt_s (local.get $scale) (i32.const 96)) (then (local.set $scale (i32.const 96))))',
      '      )',
      '    )',
      '    (i32.store (i32.const 0) (local.get $cx))',
      '    (i32.store (i32.const 4) (local.get $cy))',
      '    (i32.store (i32.const 8) (local.get $scale))',
      '    (local.set $y (i32.const 0))',
      '    (loop $yloop',
      '      (local.set $ci (i32.add (local.get $cy) (i32.mul (i32.sub (local.get $y) (i32.const 36)) (local.get $scale))))',
      '      (local.set $x (i32.const 0))',
      '      (loop $xloop',
      '        (local.set $cr (i32.add (local.get $cx) (i32.mul (i32.sub (local.get $x) (i32.const 48)) (local.get $scale))))',
      '        (local.set $zr (i32.const 0))',
      '        (local.set $zi (i32.const 0))',
      '        (local.set $iter (i32.const 0))',
      '        (block $esc',
      '          (loop $iloop',
      '            (local.set $zr2 (i32.shr_s (i32.mul (local.get $zr) (local.get $zr)) (i32.const 10)))',
      '            (local.set $zi2 (i32.shr_s (i32.mul (local.get $zi) (local.get $zi)) (i32.const 10)))',
      '            (br_if $esc (i32.gt_s (i32.add (local.get $zr2) (local.get $zi2)) (i32.const 4096)))',
      '            (local.set $zi (i32.add (i32.shr_s (i32.mul (local.get $zr) (local.get $zi)) (i32.const 9)) (local.get $ci)))',
      '            (local.set $zr (i32.add (i32.sub (local.get $zr2) (local.get $zi2)) (local.get $cr)))',
      '            (local.set $iter (i32.add (local.get $iter) (i32.const 1)))',
      '            (br_if $iloop (i32.lt_s (local.get $iter) (i32.const 28)))',
      '          )',
      '        )',
      '        (local.set $off (i32.add (i32.const 16) (i32.shl (i32.add (i32.mul (local.get $y) (i32.const 96)) (local.get $x)) (i32.const 2))))',
      '        (if (i32.ge_s (local.get $iter) (i32.const 28))',
      '          (then',
      '            (i32.store8 (local.get $off) (i32.const 12))',
      '            (i32.store8 (i32.add (local.get $off) (i32.const 1)) (i32.const 28))',
      '            (i32.store8 (i32.add (local.get $off) (i32.const 2)) (i32.const 22))',
      '          )',
      '          (else',
      '            (i32.store8 (local.get $off) (i32.and (i32.mul (local.get $iter) (i32.const 11)) (i32.const 255)))',
      '            (i32.store8 (i32.add (local.get $off) (i32.const 1)) (i32.and (i32.add (i32.mul (local.get $iter) (i32.const 19)) (i32.const 40)) (i32.const 255)))',
      '            (i32.store8 (i32.add (local.get $off) (i32.const 2)) (i32.and (i32.add (i32.mul (local.get $iter) (i32.const 7)) (i32.const 90)) (i32.const 255)))',
      '          )',
      '        )',
      '        (i32.store8 (i32.add (local.get $off) (i32.const 3)) (i32.const 255))',
      '        (local.set $x (i32.add (local.get $x) (i32.const 1)))',
      '        (br_if $xloop (i32.lt_s (local.get $x) (i32.const 96)))',
      '      )',
      '      (local.set $y (i32.add (local.get $y) (i32.const 1)))',
      '      (br_if $yloop (i32.lt_s (local.get $y) (i32.const 72)))',
      '    )',
      '  )',
      ')',
      '',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'wordstats-c',
    name: 'wordstats',
    title: 'WordStats CLI (C)',
    language: 'c',
    kind: 'wasi-cli',
    sourcePath: '/shared/apps/wordstats-c/main.c',
    description:
      'Standalone C WASI CLI compiled inside the sandbox via /pkg/wcc — counts lines, words, and bytes.',
    source: [
      '#include <stdio.h>',
      '',
      'int main(void) {',
      '  int c, in_word = 0;',
      '  long lines = 0, words = 0, bytes = 0;',
      '  while ((c = getchar()) != EOF) {',
      '    bytes++;',
      "    if (c == '\\n') lines++;",
      "    if (c == ' ' || c == '\\n' || c == '\\t' || c == '\\r') {",
      '      in_word = 0;',
      '    } else if (!in_word) {',
      '      in_word = 1;',
      '      words++;',
      '    }',
      '  }',
      '  printf("lines=%ld words=%ld bytes=%ld\\n", lines, words, bytes);',
      '  return 0;',
      '}',
      '',
    ].join('\n'),
  }),
]);

// Repair only missing or damaged members. Limit concurrent VFS reads so
// a large package does not monopolize the worker's request queue.
/** Returns how many files it wrote. */
export async function stageOutputs(
  os: Pick<OsBridge, 'file' | 'writeFiles'>,
  files: readonly BuildOutput[],
  signal?: AbortSignal,
): Promise<number> {
  const pending: BuildOutput[] = [];
  for (let i = 0; i < files.length; i += 4) {
    signal?.throwIfAborted();
    const batch = files.slice(i,i+4);
    const current = await Promise.all(batch.map(file => os.file(file.path).readBytes()));
    batch.forEach((file,index) => {
      const bytes = file.bytes !== undefined ? file.bytes : TEXT_ENCODER.encode(file.text);
      const prior = current[index];
      if (!prior || prior.length !== bytes.length || !bytes.every((b,j) => prior[j] === b)) pending.push(file);
    });
  }
  signal?.throwIfAborted();
  if (pending.length) await os.writeFiles(pending,{push:true,signal});
  return pending.length;
}

export interface PublishCompiledRoomAppOptions {
  os: Pick<OsBridge, 'file' | 'run' | 'writeFiles' | 'applicationId'>;
  /** For a recipe of an older format. */
  wmCommand?: (command: string, args: Record<string, unknown>) => unknown;
  compiled: Partial<Awaited<ReturnType<typeof compileAppInSandbox>>> | null | undefined;
  existingPackages?: Readonly<Record<string, { build?: string }>> | null;
  prefix?: string;
  operationId?: string;
  signal?: AbortSignal;
  onProgress?: (message: string) => unknown;
}

export async function publishCompiledRoomApp({
  os,
  wmCommand,
  compiled,
  existingPackages = {},
  prefix = '/shared/packages',
  operationId = 'publish.' + crypto.randomUUID(),
  signal,
  onProgress = () => {},
}: PublishCompiledRoomAppOptions) {
  if (!compiled?.packageBytes || !compiled?.packageBuild || !compiled?.receipt) {
    throw new Error('Expected compiled rgba-wasm package with derivation receipt.');
  }
  // What compiled a package also describes it
  const { drv, drvHash, packageBuild, packageDoc } = compiled as Awaited<ReturnType<typeof compileAppInSandbox>> & {
    packageBuild: string;
    packageDoc: { wasm?: unknown };
  };
  const cleanPrefix = prefix === '/system' ? '/system' : '/shared/packages';
  const pkgId = `pkg-${drv.name}`;
  const prior = existingPackages?.[pkgId] ?? null;
  const bytes = compiled.packageBytes;
  const layout = publicationPlan(drv, packageBuild, bytes.length, cleanPrefix);
  if (!layout || await sha256Hex(bytes) !== packageBuild) throw Error('Package bytes changed.');
  const chunks: BuildOutput[] = layout.paths.map((path,i) => ({
    path, bytes: bytes.subarray(i*layout.chunkSize,(i+1)*layout.chunkSize), mediaType:'application/octet-stream',
  }));
  const scope = os.applicationId ?? 'wm';
  const basis = drvHash;
  const stage = operation({
    scope, basis, id:'stage.'+packageBuild,
    intent:{kind:'stage',digest:packageBuild}, writes:layout.paths,
  });
  const install = operation({
    scope, basis, id:operationId, intent:{kind:'install',name:pkgId}, dependsOn:[stage.id],
    reads:{
      [pkgId]:prior?.build ?? null,
      ...Object.fromEntries(await Promise.all(chunks.map(async c=>[c.path,await sha256Hex(c.bytes!)]))), // a chunk
      ...(drv.sourcePath ? {
        [drv.sourcePath]:drv.sourceSha256,
        ['/pkg/'+drv.compiler.tool]:drv.compiler.ref,
        '/pkg/wasm-tools':drv.validatorRef,
      } : {}),
    },
    writes:[pkgId],effects:['publish.'+pkgId],
  });
  const steps = planOperations([install, stage]);
  const args = {
    name: pkgId,
    build: packageBuild,
    title: drv.title,
    base: install.reads[pkgId],
    bytes: bytes.length,
    prefix: cleanPrefix,
    recipe: drvHash,
    artifact: packageDoc.wasm,
  };
  let repaired = 0;
  for (const task of steps) {
    signal?.throwIfAborted();
    if ((task.intent as { kind: string }).kind === 'stage') {
      onProgress('Checking '+chunks.length+' package chunks…');
      repaired = await stageOutputs(os, chunks,signal);
      continue;
    }
    onProgress('Publishing '+drv.title+' to Room Apps…');
    if (drv.format === DERIVATION_FORMAT) {
      const result = await os.run(layout.cmd!, { // a system or shared prefix has one
        operationId: task.id,
        also: [{ topic: 'wm', command: 'installPackage', input: { command: 'installPackage', arguments: args } }],
      });
      if (!result.ok) throw Error(result.reason || 'Publish failed');
    } else {
      await wmCommand!('installPackage', args);
    }
  }
  return {
    id: pkgId,
    steps, repaired,
    title: drv.title,
    build: packageBuild,
    drvHash: drvHash,
    bytes: bytes.length,
    prefix: cleanPrefix,
  };
}

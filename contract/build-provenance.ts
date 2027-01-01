// SPDX-License-Identifier: MIT
/**
 * Hermetic SLSA-Style Build Provenance & Zero-Trust Verification (`tendriller/slsa-provenance/v1`).
 *
 * Portable across browsers, Workers, and Node (zero `@chronolog/*` or `node:*` imports).
 *
 * Binds every deterministic in-log build output (`treeRoot` + per-file SHA-256 digests) to its
 * exact inputs:
 * - `sourceCommit` + canonical `sourceTreeHash`
 * - `lockfileHash` + extracted SRI `packageIntegrities` (`npm` / `cargo` lockfiles)
 * - `compilerRef` (`tendril-build.wasm` CAS hash) + `sdkImportmapHash`
 * - `testReceiptHash` (`tendriller/test-receipt/v1` pre-publish test/lint gate)
 *
 * Any Paranoid client or agent can independently reproduce the build from those inputs inside an
 * isolated Wasm sandbox and verify bit-identical output with zero trust in the publisher's machine.
 */

import { bytesToHex } from './codec.ts';

/** What a provenance records and checks of a page build (`runSandboxPageBuild`). */
export interface ProvenanceBuild {
  treeRoot?: string | null;
  entry?: string;
  entries?: readonly { path: string; bytes: Uint8Array | string }[];
  lint?: { ok?: boolean } | null;
}

/** A `tendriller/test-receipt/v1`. */
export interface ProvenanceTestReceipt {
  format?: string;
  ok?: boolean;
  passed?: number;
  failed?: number;
  total?: number;
}

/** An npm `package-lock.json`. */
export interface PackageLock {
  packages?: Record<string, { integrity?: unknown } | null | undefined>;
}

export interface SlsaBuilder {
  id: string;
  compilerRef: string | null;
  sdkImportmapHash: string | null;
  builderKeyHex: string | null;
}

export interface SlsaMaterials {
  sourceCommit: string | null;
  sourceTreeHash: string | null;
  lockfileHash: string | null;
  packageIntegrities: Record<string, string>;
}

export interface SlsaVerification {
  lintOk: boolean | null;
  testSummary: {
    ok: boolean;
    passed: number;
    failed: number;
    total: number;
    receiptHash: string;
  } | null;
}

export interface SlsaProvenance {
  format: 'tendriller/slsa-provenance/v1';
  builtAtMs: number;
  /** Over `format`, `subject` and `predicate`. */
  provenanceDigest: string;
  subject: {
    treeRoot: string | null;
    entry: string;
    fileCount: number;
    outputFileDigests: Record<string, string>;
  };
  predicate: {
    builder: SlsaBuilder;
    materials: SlsaMaterials;
    verification: SlsaVerification;
  };
}

export const SLSA_PROVENANCE_FORMAT = 'tendriller/slsa-provenance/v1' as const;

const TEXT_ENCODER = new TextEncoder();

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Strip `cas:` prefix so provenance embedded in private encrypted releases never carries
 * raw `cas:sha256-` strings that Chronolog's content-declaration validator rejects as undeclared.
 */
function sanitizeCasMetadataRef(value: unknown, replacementPrefix = ''): string | null {
  const s = normalizeOptionalString(value);
  if (!s) return null;
  if (s.startsWith('cas:sha256-')) return `${replacementPrefix}sha256-${s.slice('cas:sha256-'.length)}`;
  return s;
}

function canonicalDigestRef(value: unknown): string | null {
  const s = normalizeOptionalString(value);
  if (!s) return null;
  return s.replace(/^(?:cas|build|tree):/u, '');
}

function normalizeBuilderKeyHex(value: unknown): string | null {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value instanceof Uint8Array && value.byteLength > 0) return bytesToHex(value);
  return null;
}

async function sha256HexBytes(bytes: Uint8Array | string | null | undefined): Promise<string> {
  const buf = bytes instanceof Uint8Array ? bytes : TEXT_ENCODER.encode(String(bytes ?? ''));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', buf as Uint8Array<ArrayBuffer>));
  return bytesToHex(digest);
}

/** JSON with sorted keys. */
function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

/** Extract sorted `{ name: integrity }` map from an npm `package-lock.json` string or object. */
export function extractLockfileIntegrities(lockfile: string | PackageLock | null | undefined): Record<string, string> {
  let doc: PackageLock | null | undefined;
  if (typeof lockfile === 'string') {
    try { doc = JSON.parse(lockfile) as PackageLock; } catch { return {}; }
  } else {
    doc = lockfile;
  }
  if (!doc || typeof doc !== 'object') return {};
  const out: Record<string, string> = {};
  const pkgs = doc.packages && typeof doc.packages === 'object' ? doc.packages : {};
  for (const key of Object.keys(pkgs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const integrity = pkgs[key]?.integrity;
    if (typeof integrity === 'string' && integrity.trim()) {
      out[key] = integrity.trim();
    }
  }
  return out;
}

export interface CreateSlsaBuildProvenanceOptions {
  sourceCommit?: string | null;
  sourceFiles?: Readonly<Record<string, string | Uint8Array>> | null;
  lockfile?: string | PackageLock | null;
  compilerRef?: string | null;
  sdkImportmap?: string | object | null;
  testReceipt?: ProvenanceTestReceipt | null;
  buildResult?: ProvenanceBuild | null;
  builderKeyHex?: string | Uint8Array | null;
  builtAtMs?: number;
}

/**
 * Create a canonical, deterministic SLSA build provenance envelope from build inputs, outputs,
 * and optional `testReceipt` (`tendriller/test-receipt/v1`).
 */
export async function createSlsaBuildProvenance({
  sourceCommit = null,
  sourceFiles = null,
  lockfile = null,
  compilerRef = null,
  sdkImportmap = null,
  testReceipt = null,
  buildResult = null,
  builderKeyHex = null,
  builtAtMs = Date.now(),
}: CreateSlsaBuildProvenanceOptions = {}): Promise<SlsaProvenance> {
  let sourceTreeHash: string | null = null;
  if (sourceFiles && typeof sourceFiles === 'object') {
    const fileDigests: Record<string, string> = {};
    for (const rel of Object.keys(sourceFiles).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      fileDigests[rel] = await sha256HexBytes(sourceFiles[rel]);
    }
    sourceTreeHash = `sha256-${await sha256HexBytes(canonicalStringify(fileDigests))}`;
  }

  const lockfileText = typeof lockfile === 'string' ? lockfile : (lockfile ? canonicalStringify(lockfile) : null);
  const lockfileHash = lockfileText ? `sha256-${await sha256HexBytes(lockfileText)}` : null;
  const packageIntegrities = lockfile ? extractLockfileIntegrities(lockfile) : {};

  const sdkImportmapHash = sdkImportmap
    ? `sha256-${await sha256HexBytes(typeof sdkImportmap === 'string' ? sdkImportmap : canonicalStringify(sdkImportmap))}`
    : null;

  const outputFileDigests: Record<string, string> = {};
  if (buildResult?.entries) {
    const sorted = [...buildResult.entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    for (const entry of sorted) {
      outputFileDigests[entry.path] = `sha256-${await sha256HexBytes(entry.bytes)}`;
    }
  }

  const testSummary = testReceipt && typeof testReceipt === 'object'
    ? {
        ok: Boolean(testReceipt.ok),
        passed: Number(testReceipt.passed ?? 0),
        failed: Number(testReceipt.failed ?? 0),
        total: Number(testReceipt.total ?? 0),
        receiptHash: `sha256-${await sha256HexBytes(canonicalStringify(testReceipt))}`,
      }
    : null;

  const subject = {
    treeRoot: sanitizeCasMetadataRef(buildResult?.treeRoot, 'build:'),
    entry: normalizeOptionalString(buildResult?.entry) ?? 'index.html',
    fileCount: Object.keys(outputFileDigests).length,
    outputFileDigests,
  };

  const predicate = {
    builder: {
      id: 'chronolog-os/tendril-build',
      compilerRef: sanitizeCasMetadataRef(compilerRef, ''),
      sdkImportmapHash,
      builderKeyHex: normalizeBuilderKeyHex(builderKeyHex),
    },
    materials: {
      sourceCommit: normalizeOptionalString(sourceCommit),
      sourceTreeHash,
      lockfileHash,
      packageIntegrities,
    },
    verification: {
      lintOk: buildResult?.lint ? buildResult.lint.ok !== false : null,
      testSummary,
    },
  };

  const provenanceDigest = `sha256-${await sha256HexBytes(canonicalStringify({ format: SLSA_PROVENANCE_FORMAT, subject, predicate }))}`;

  return {
    format: SLSA_PROVENANCE_FORMAT,
    builtAtMs,
    provenanceDigest,
    subject,
    predicate,
  };
}

export interface VerifySlsaBuildProvenanceOptions {
  reproducedBuild?: ProvenanceBuild | null;
  expectedSourceCommit?: string | null;
  expectedCompilerRef?: string | null;
  requirePassingTests?: boolean;
}

export interface VerifySlsaBuildProvenanceResult {
  ok: boolean;
  verified: boolean;
  reproduced?: boolean;
  provenanceDigest?: string;
  mismatches: string[];
}

/**
 * Verify a SLSA build provenance envelope against an independently reproduced build and/or
 * expected input pins (`expectedSourceCommit`, `expectedCompilerRef`, `requirePassingTests`).
 */
export async function verifySlsaBuildProvenance(
  provenance: SlsaProvenance | null | undefined,
  {
    reproducedBuild = null,
    expectedSourceCommit = null,
    expectedCompilerRef = null,
    requirePassingTests = false,
  }: VerifySlsaBuildProvenanceOptions = {},
): Promise<VerifySlsaBuildProvenanceResult> {
  const mismatches: string[] = [];
  if (!provenance || typeof provenance !== 'object' || provenance.format !== SLSA_PROVENANCE_FORMAT) {
    return { ok: false, verified: false, mismatches: ['Invalid or missing SLSA provenance format.'] };
  }

  const recomputedDigest = `sha256-${await sha256HexBytes(canonicalStringify({
    format: provenance.format,
    subject: provenance.subject,
    predicate: provenance.predicate,
  }))}`;
  if (provenance.provenanceDigest !== recomputedDigest) {
    mismatches.push(`Provenance self-digest mismatch (expected ${recomputedDigest}, got ${provenance.provenanceDigest}).`);
  }

  // The envelope is the publisher's: any part of it may be missing
  const materials: Partial<SlsaMaterials> = provenance.predicate?.materials ?? {};
  const builder: Partial<SlsaBuilder> = provenance.predicate?.builder ?? {};
  const verification: Partial<SlsaVerification> = provenance.predicate?.verification ?? {};

  if (expectedSourceCommit && materials.sourceCommit !== expectedSourceCommit) {
    mismatches.push(`Source commit mismatch (expected ${expectedSourceCommit}, got ${materials.sourceCommit}).`);
  }
  if (expectedCompilerRef && canonicalDigestRef(builder.compilerRef) !== canonicalDigestRef(expectedCompilerRef)) {
    mismatches.push(`Compiler ref mismatch (expected ${expectedCompilerRef}, got ${builder.compilerRef}).`);
  }
  if (requirePassingTests && verification.testSummary?.ok !== true) {
    mismatches.push('Build provenance lacks a passing test receipt.');
  }

  let reproduced = false;
  if (reproducedBuild) {
    const expectedTreeRoot = provenance.subject?.treeRoot ?? null;
    if (expectedTreeRoot && reproducedBuild.treeRoot) {
      reproduced = true;
      if (canonicalDigestRef(reproducedBuild.treeRoot) !== canonicalDigestRef(expectedTreeRoot)) {
        mismatches.push(`Reproduced treeRoot mismatch (expected ${expectedTreeRoot}, got ${reproducedBuild.treeRoot}).`);
      }
    }
    const attestedDigests = provenance.subject?.outputFileDigests ?? {};
    if (reproducedBuild.entries) {
      const reproducedDigests: Record<string, string> = {};
      for (const entry of reproducedBuild.entries) {
        reproducedDigests[entry.path] = `sha256-${await sha256HexBytes(entry.bytes)}`;
      }
      if (Object.keys(attestedDigests).length > 0) reproduced = true;
      const allPaths = new Set([...Object.keys(attestedDigests), ...Object.keys(reproducedDigests)]);
      for (const path of [...allPaths].sort()) {
        if (attestedDigests[path] !== reproducedDigests[path]) {
          mismatches.push(`Output digest mismatch for ${path}: attested ${attestedDigests[path] ?? 'missing'} vs reproduced ${reproducedDigests[path] ?? 'missing'}.`);
        }
      }
    }
    if (!reproduced) mismatches.push('The reproduced build has nothing that the provenance attests to compare.');
  }

  return {
    ok: mismatches.length === 0,
    verified: mismatches.length === 0,
    reproduced,
    provenanceDigest: recomputedDigest,
    mismatches,
  };
}

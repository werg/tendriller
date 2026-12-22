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

/**
 * What a provenance records and checks of a page build (`runSandboxPageBuild`).
 * @typedef {object} ProvenanceBuild
 * @property {string | null} [treeRoot]
 * @property {string} [entry]
 * @property {readonly { path: string, bytes: Uint8Array | string }[]} [entries]
 * @property {{ ok?: boolean } | null} [lint]
 */
/** @typedef {{ format?: string, ok?: boolean, passed?: number, failed?: number, total?: number }} ProvenanceTestReceipt a `tendriller/test-receipt/v1` */
/** @typedef {{ packages?: Record<string, { integrity?: unknown } | null | undefined> }} PackageLock an npm `package-lock.json` */
/**
 * @typedef {object} SlsaProvenance
 * @property {'tendriller/slsa-provenance/v1'} format
 * @property {number} builtAtMs
 * @property {string} provenanceDigest over `format`, `subject` and `predicate`
 * @property {{ treeRoot: string | null, entry: string, fileCount: number, outputFileDigests: Record<string, string> }} subject
 * @property {{ builder: SlsaBuilder, materials: SlsaMaterials, verification: SlsaVerification }} predicate
 */
/** @typedef {{ id: string, compilerRef: string | null, sdkImportmapHash: string | null, builderKeyHex: string | null }} SlsaBuilder */
/** @typedef {{ sourceCommit: string | null, sourceTreeHash: string | null, lockfileHash: string | null, packageIntegrities: Record<string, string> }} SlsaMaterials */
/** @typedef {{ lintOk: boolean | null, testSummary: { ok: boolean, passed: number, failed: number, total: number, receiptHash: string } | null }} SlsaVerification */

export const SLSA_PROVENANCE_FORMAT = 'tendriller/slsa-provenance/v1';

const TEXT_ENCODER = new TextEncoder();

/** @param {Uint8Array} bytes */
function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

/** @param {unknown} value */
function normalizeOptionalString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Strip `cas:` prefix so provenance embedded in private encrypted releases never carries
 * raw `cas:sha256-` strings that Chronolog's content-declaration validator rejects as undeclared.
 * @param {unknown} value
 * @param {string} [replacementPrefix]
 */
function sanitizeCasMetadataRef(value, replacementPrefix = '') {
  const s = normalizeOptionalString(value);
  if (!s) return null;
  if (s.startsWith('cas:sha256-')) return `${replacementPrefix}sha256-${s.slice('cas:sha256-'.length)}`;
  return s;
}

/** @param {unknown} value */
function canonicalDigestRef(value) {
  const s = normalizeOptionalString(value);
  if (!s) return null;
  return s.replace(/^(?:cas|build|tree):/u, '');
}

/** @param {unknown} value */
function normalizeBuilderKeyHex(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value instanceof Uint8Array && value.byteLength > 0) return bytesToHex(value);
  return null;
}

/** @param {Uint8Array | string | null | undefined} bytes */
async function sha256HexBytes(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : TEXT_ENCODER.encode(String(bytes ?? ''));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', /** @type {Uint8Array<ArrayBuffer>} */ (buf)));
  return bytesToHex(digest);
}

/** JSON with sorted keys. @param {unknown} value @returns {string} */
function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`).join(',')}}`;
}

/** Extract sorted `{ name: integrity }` map from an npm `package-lock.json` string or object. @param {string | PackageLock | null | undefined} lockfile @returns {Record<string, string>} */
export function extractLockfileIntegrities(lockfile) {
  /** @type {PackageLock | null | undefined} */
  let doc;
  if (typeof lockfile === 'string') {
    try { doc = JSON.parse(lockfile); } catch { return {}; }
  } else doc = lockfile;
  if (!doc || typeof doc !== 'object') return {};
  /** @type {Record<string, string>} */
  const out = {};
  const pkgs = doc.packages && typeof doc.packages === 'object' ? doc.packages : {};
  for (const key of Object.keys(pkgs).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const integrity = pkgs[key]?.integrity;
    if (typeof integrity === 'string' && integrity.trim()) {
      out[key] = integrity.trim();
    }
  }
  return out;
}

/**
 * Create a canonical, deterministic SLSA build provenance envelope from build inputs, outputs,
 * and optional `testReceipt` (`tendriller/test-receipt/v1`).
 * @param {{ sourceCommit?: string | null, sourceFiles?: Readonly<Record<string, string | Uint8Array>> | null, lockfile?: string | PackageLock | null, compilerRef?: string | null,
 *   sdkImportmap?: string | object | null, testReceipt?: ProvenanceTestReceipt | null, buildResult?: ProvenanceBuild | null, builderKeyHex?: string | Uint8Array | null, builtAtMs?: number }} [options]
 * @returns {Promise<SlsaProvenance>}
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
} = {}) {
  let sourceTreeHash = null;
  if (sourceFiles && typeof sourceFiles === 'object') {
    /** @type {Record<string, string>} */
    const fileDigests = {};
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

  /** @type {Record<string, string>} */
  const outputFileDigests = {};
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

/**
 * Verify a SLSA build provenance envelope against an independently reproduced build and/or
 * expected input pins (`expectedSourceCommit`, `expectedCompilerRef`, `requirePassingTests`).
 * @param {SlsaProvenance | null | undefined} provenance
 * @param {{ reproducedBuild?: ProvenanceBuild | null, expectedSourceCommit?: string | null, expectedCompilerRef?: string | null, requirePassingTests?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, verified: boolean, reproduced?: boolean, provenanceDigest?: string, mismatches: string[] }>}
 */
export async function verifySlsaBuildProvenance(provenance, {
  reproducedBuild = null,
  expectedSourceCommit = null,
  expectedCompilerRef = null,
  requirePassingTests = false,
} = {}) {
  /** @type {string[]} */
  const mismatches = [];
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
  /** @type {Partial<SlsaMaterials>} */
  const materials = provenance.predicate?.materials ?? {};
  /** @type {Partial<SlsaBuilder>} */
  const builder = provenance.predicate?.builder ?? {};
  /** @type {Partial<SlsaVerification>} */
  const verification = provenance.predicate?.verification ?? {};

  if (expectedSourceCommit && materials.sourceCommit !== expectedSourceCommit) {
    mismatches.push(`Source commit mismatch (expected ${expectedSourceCommit}, got ${materials.sourceCommit}).`);
  }
  if (expectedCompilerRef && canonicalDigestRef(builder.compilerRef) !== canonicalDigestRef(expectedCompilerRef)) {
    mismatches.push(`Compiler ref mismatch (expected ${expectedCompilerRef}, got ${builder.compilerRef}).`);
  }
  if (requirePassingTests && verification.testSummary?.ok !== true) {
    mismatches.push('Build provenance lacks a passing test receipt.');
  }

  if (reproducedBuild) {
    const expectedTreeRoot = provenance.subject?.treeRoot ?? null;
    if (expectedTreeRoot && reproducedBuild.treeRoot && canonicalDigestRef(reproducedBuild.treeRoot) !== canonicalDigestRef(expectedTreeRoot)) {
      mismatches.push(`Reproduced treeRoot mismatch (expected ${expectedTreeRoot}, got ${reproducedBuild.treeRoot}).`);
    }
    const attestedDigests = provenance.subject?.outputFileDigests ?? {};
    if (reproducedBuild.entries) {
      /** @type {Record<string, string>} */
      const reproducedDigests = {};
      for (const entry of reproducedBuild.entries) {
        reproducedDigests[entry.path] = `sha256-${await sha256HexBytes(entry.bytes)}`;
      }
      const allPaths = new Set([...Object.keys(attestedDigests), ...Object.keys(reproducedDigests)]);
      for (const path of [...allPaths].sort()) {
        if (attestedDigests[path] !== reproducedDigests[path]) {
          mismatches.push(`Output digest mismatch for ${path}: attested ${attestedDigests[path] ?? 'missing'} vs reproduced ${reproducedDigests[path] ?? 'missing'}.`);
        }
      }
    }
  }

  return {
    ok: mismatches.length === 0,
    verified: mismatches.length === 0,
    reproduced: Boolean(reproducedBuild),
    provenanceDigest: recomputedDigest,
    mismatches,
  };
}

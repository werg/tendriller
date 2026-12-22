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

export const SLSA_PROVENANCE_FORMAT = 'tendriller/slsa-provenance/v1';

const TEXT_ENCODER = new TextEncoder();

function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
  return hex;
}

function normalizeOptionalString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Strip `cas:` prefix so provenance embedded in private encrypted releases never carries
 * raw `cas:sha256-` strings that Chronolog's content-declaration validator rejects as undeclared.
 */
function sanitizeCasMetadataRef(value, replacementPrefix = '') {
  const s = normalizeOptionalString(value);
  if (!s) return null;
  if (s.startsWith('cas:sha256-')) return `${replacementPrefix}sha256-${s.slice('cas:sha256-'.length)}`;
  return s;
}

function canonicalDigestRef(value) {
  const s = normalizeOptionalString(value);
  if (!s) return null;
  return s.replace(/^(?:cas|build|tree):/u, '');
}

function normalizeBuilderKeyHex(value) {
  if (typeof value === 'string' && value.length > 0) return value;
  if (value instanceof Uint8Array && value.byteLength > 0) return bytesToHex(value);
  return null;
}

async function sha256HexBytes(bytes) {
  const buf = bytes instanceof Uint8Array ? bytes : TEXT_ENCODER.encode(String(bytes ?? ''));
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', /** @type {any} */ (buf)));
  return bytesToHex(digest);
}

function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

/** Extract sorted `{ name: integrity }` map from an npm `package-lock.json` string or object. */
export function extractLockfileIntegrities(lockfile) {
  let doc = lockfile;
  if (typeof doc === 'string') {
    try { doc = JSON.parse(doc); } catch { return {}; }
  }
  if (!doc || typeof doc !== 'object') return {};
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

  const outputFileDigests = {};
  if (Array.isArray(buildResult?.entries)) {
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
 */
export async function verifySlsaBuildProvenance(provenance, {
  reproducedBuild = null,
  expectedSourceCommit = null,
  expectedCompilerRef = null,
  requirePassingTests = false,
} = {}) {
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

  const materials = provenance.predicate?.materials ?? {};
  const builder = provenance.predicate?.builder ?? {};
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
    if (Array.isArray(reproducedBuild.entries)) {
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

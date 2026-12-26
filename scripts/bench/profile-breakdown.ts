#!/usr/bin/env node
// Where a load's CPU went, per thread, from DevTools CPU profiles (run.ts --cpu-profile).
// Profiles of an unminified build (NO_MINIFY=1 npm run build) keep function names, so each sample
// is put in the kind of work of the frame nearest the leaf that names one: ML-DSA, hashing, CBOR,
// QuickJS, SQLite, the authority fold, the domain folds, decryption, checkpoints, storage, and
// the rest (idle, GC, program, other).
//
//   node scripts/bench/profile-breakdown.ts <dir-or-files...> [--json out.json]
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';

export interface CpuProfileNode {
  id: number;
  callFrame: { functionName?: string; url?: string };
  children?: number[];
}

export interface CpuProfile {
  nodes: CpuProfileNode[];
  samples: number[];
  timeDeltas?: number[];
  startTime: number;
  endTime: number;
}

export interface ProfileBreakdown {
  wallMs: number;
  busyMs: number;
  ms: Record<string, number>;
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { json: { type: 'string' } } });

// First match wins, tested on each frame from the leaf up: put specific kinds before general ones.
export const CATEGORIES: Array<[string, (f: { name: string; url: string }) => boolean]> = [
  ['mldsa', (f) => /mldsa|ml_dsa|MLDSA|dilithium|Dilithium/u.test(f.name) || /mldsa/u.test(f.url)],
  ['mlkem/decrypt', (f) => /mlkem|MlKem|ml_kem|decryptEpochPayload|decryptFact|openGroupLockbox|xchacha|chacha20|poly1305|aesGcm|AES|decrypt/u.test(f.name)],
  ['hash', (f) => /sha256|Sha256|SHA256|sha2|SHA2|blake|hashBlob|computeFactId|computeIntentId|digest/u.test(f.name)],
  ['cbor', (f) => /[Cc]bor|CborWriter|Decoder|writeValue|readValue/u.test(f.name)],
  ['sqlite', (f) => /sqlite|Sqlite|SQLite/u.test(f.name) || /sqlite/u.test(f.url)],
  ['quickjs', (f) => /quickjs|QuickJs|QuickJS|emscripten|evalCode|callFunction/u.test(f.name) || /emscripten-module|quickjs/u.test(f.url)],
  ['authority', (f) => /evaluateLogAuthority|evaluateAuthority|AuthorityRegisters|applyAuthorityFact|LogAuthorityView|datalog|Datalog|evaluateRules|semiNaive/u.test(f.name)],
  ['checkpoint', (f) => /[Cc]heckpoint|importState|restoreHistory/u.test(f.name)],
  ['fold', (f) => /applyBatch|DomainFoldEngine|rebuildDomainEngine|foldDomainEngine|#fold\b|syncBindings/u.test(f.name)],
  ['storage', (f) => /IndexedDB|idb|BytesStore|putFact|putEntries|transaction/u.test(f.name)],
  ['network', (f) => /^fetch$|WebSocket|RTCPeer|postMessage|onmessage/u.test(f.name)],
];
const SPECIAL = new Set(['(idle)', '(program)', '(garbage collector)', '(root)']);

export function breakdown(profile: CpuProfile): ProfileBreakdown {
  const byId = new Map<number, CpuProfileNode>(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of profile.nodes) {
    for (const c of n.children ?? []) parent.set(c, n.id);
  }
  const memo = new Map<number, string>();
  const categoryOf = (id: number): string => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const n = byId.get(id)!;
    const f = { name: n.callFrame.functionName || '', url: n.callFrame.url || '' };
    let cat: string | undefined;
    if (SPECIAL.has(f.name)) {
      cat = f.name.replace(/[()]/gu, '');
    } else {
      cat = CATEGORIES.find(([, test]) => test(f))?.[0];
      if (!cat) {
        const parentId = parent.get(id);
        cat = parentId !== undefined ? categoryOf(parentId) : 'other';
      }
    }
    memo.set(id, cat);
    return cat;
  };
  const ms: Record<string, number> = {};
  const deltas = profile.timeDeltas ?? [];
  for (let i = 0; i < profile.samples.length; i++) {
    const cat = categoryOf(profile.samples[i]);
    ms[cat] = (ms[cat] ?? 0) + (deltas[i] ?? 0) / 1000;
  }
  const wallMs = (profile.endTime - profile.startTime) / 1000;
  const busyMs = Object.entries(ms)
    .filter(([k]) => k !== 'idle')
    .reduce((s, [, v]) => s + v, 0);
  return {
    wallMs: Math.round(wallMs),
    busyMs: Math.round(busyMs),
    ms: Object.fromEntries(
      Object.entries(ms)
        .sort((a, b) => b[1] - a[1])
        .map(([k, v]) => [k, Math.round(v)]),
    ),
  };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  const files = positionals.flatMap((p) =>
    statSync(p).isDirectory()
      ? readdirSync(p).filter((f) => f.endsWith('.cpuprofile')).map((f) => join(p, f))
      : [p],
  );
  const out: Record<string, ProfileBreakdown> = {};
  for (const file of files.sort()) {
    const result = breakdown(JSON.parse(readFileSync(file, 'utf8')) as CpuProfile);
    out[basename(file, '.cpuprofile')] = result;
    console.log(
      `${basename(file, '.cpuprofile').padEnd(36)} wall ${String(result.wallMs).padStart(6)} busy ${String(result.busyMs).padStart(6)}  ` +
        Object.entries(result.ms).filter(([k]) => k !== 'idle').map(([k, v]) => `${k} ${v}`).join(', '),
    );
  }
  if (values.json) writeFileSync(values.json, JSON.stringify(out, null, 2));
}

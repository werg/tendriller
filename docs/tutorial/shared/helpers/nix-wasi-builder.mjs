// SPDX-License-Identifier: MIT
/**
 * On-demand Nixpkgs `pkgsCross.wasi32` builder peer (`CHRONOLOG_NIX_BUILDER=1` / `CHRONOLOG_OS_FLAKE`).
 *
 * Watches queued `language: 'nix'` derivations in `wm.builds` (`pkg port nixpkgs#<attr>`),
 * evaluates `nix build <flakeRef>#wasi.<attr> --no-link --print-out-paths`, validates strict
 * `wasi-proc-v3` ABI, optionally populates the anonymous immutable edge CAS cache
 * (`PUT /_tendril/cas/sha256-<hex>`), installs `/pkg/<name>`, and records `wm.completeBuild`.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  BUILD_REPORT_FORMAT,
  sha256Hex,
  stripWasmCustomSections,
  validateCompiledWasmAbi,
} from './wasm-builder.mjs';

const execFileAsync = promisify(execFile);

export async function runNixWasiPortBuild({
  os,
  build,
  drv,
  flakeRef = process.env.CHRONOLOG_OS_FLAKE || '.',
  builderKey = null,
  casOrigin = process.env.CHRONOLOG_CAS_ORIGIN || null,
  casAuthCookie = process.env.CHRONOLOG_CAS_COOKIE || null,
  fetchImpl = globalThis.fetch,
}) {
  const attr = String(drv?.nixpkgsAttr || build.name).trim().replace(/^nixpkgs#/u, '').replace(/^wasi\./u, '');
  if (!/^[a-zA-Z][a-zA-Z0-9_-]{0,43}$/u.test(attr)) {
    throw new Error(`Invalid Nix WASI attribute: ${attr}`);
  }
  const target = `${flakeRef}#wasi.${attr}`;
  const { stdout } = await execFileAsync('nix', ['build', target, '--no-link', '--print-out-paths'], {
    timeout: 300_000,
    env: { ...process.env, SOURCE_DATE_EPOCH: '0' },
  });
  const outPath = stdout.trim().split('\n').filter(Boolean).at(-1);
  if (!outPath) throw new Error(`nix build ${target} produced no output path`);

  const candidates = [
    join(outPath, `${build.name}.wasm`),
    join(outPath, `${attr}.wasm`),
    join(outPath, 'bin', `${build.name}.wasm`),
    join(outPath, 'bin', `${attr}.wasm`),
  ];
  const wasmPath = candidates.find(p => existsSync(p));
  if (!wasmPath) throw new Error(`No .wasm binary found in Nix output ${outPath}`);

  const rawBytes = new Uint8Array(await readFile(wasmPath));
  const opt = stripWasmCustomSections(rawBytes);
  await validateCompiledWasmAbi(opt.bytes, 'wasi-cli');
  const outputSha256 = await sha256Hex(opt.bytes);
  const casRef = `cas:sha256-${outputSha256}`;

  let edgeCached = false;
  if (casOrigin && casAuthCookie && typeof fetchImpl === 'function') {
    const putUrl = `${String(casOrigin).replace(/\/+$/u, '')}/_tendril/cas/sha256-${outputSha256}`;
    const res = await fetchImpl(putUrl, {
      method: 'PUT',
      headers: { Cookie: casAuthCookie, 'Content-Type': 'application/octet-stream' },
      body: opt.bytes,
    }).catch(() => null);
    edgeCached = Boolean(res?.ok);
  }

  const receipt = {
    format: BUILD_REPORT_FORMAT,
    drvHash: build.drvHash,
    name: build.name,
    title: build.title,
    kind: 'wasi-cli',
    language: 'nix',
    nixpkgsAttr: attr,
    flakeTarget: target,
    compiler: 'nix-pkgsCross-wasi32',
    optimizer: 'wasm-opt-Oz+strip-custom',
    abi: 'wasi-proc-v3',
    rawBytes: opt.rawBytes,
    optimizedBytes: opt.optimizedBytes,
    savedBytes: opt.savedBytes,
    outputSha256,
    casRef,
    edgeCached,
    ...(builderKey ? { builder: String(builderKey).slice(0, 64) } : {}),
    builtAtMs: Date.now(),
    evidence: 'publisher-report',
  };

  const outDir = `/shared/packages/wasi/${build.name}`;
  await os.file(`${outDir}/${build.name}.wasm`).writeBytes(opt.bytes);
  await os.file(`${outDir}/receipt.json`).writeText(`${JSON.stringify(receipt, null, 2)}\n`, { mediaType: 'application/json' });
  if (typeof os.installPackage === 'function') {
    await os.installPackage(build.name, { bytes: opt.bytes, abi: 'wasi-proc-v3', receipt });
  }
  return { drv, drvHash: build.drvHash, receipt, outputSha256, casRef, edgeCached };
}

export function startNixWasiBuilderWatcher({ session, os, onError = console.error }) {
  let active = true;
  let busy = false;
  const seen = new Set();

  const wmCommand = async (name, args) => {
    const op = await session.submit({
      domain: 'os',
      attest: true,
      operationId: `nix-builder.${name}.${globalThis.crypto.randomUUID()}`,
      updates: [{ topic: 'wm', command: name, input: { command: name, arguments: args } }],
    });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? `wm:${name}_refused`);
  };

  const scan = async () => {
    if (!active || busy) return;
    busy = true;
    try {
      const wm = await session.query('wm', { query: 'wm', arguments: {} }).catch(() => null);
      const queued = Object.values(wm?.builds ?? {}).filter(b => b.status === 'queued' && b.language === 'nix' && !seen.has(b.id));
      for (const build of queued) {
        if (!active) break;
        seen.add(build.id);
        try {
          const drvText = await os.file(`/shared/builds/${build.name}.drv.json`).readText().catch(() => null);
          const drv = drvText ? JSON.parse(drvText) : null;
          const compiled = await runNixWasiPortBuild({ os, build, drv, builderKey: session.publicKeyHex ?? null });
          await wmCommand('completeBuild', {
            id: build.id,
            status: 'completed',
            outputSha256: compiled.outputSha256,
            packageName: `/pkg/${build.name}`,
          });
        } catch (err) {
          await wmCommand('completeBuild', {
            id: build.id,
            status: 'failed',
            error: String(err?.message ?? err).slice(0, 380),
          }).catch(() => {});
          onError(err);
        }
      }
    } finally {
      busy = false;
    }
  };

  const unsubscribe = session.onChange(() => void scan());
  void scan();
  return {
    stop() {
      active = false;
      unsubscribe?.();
    },
  };
}

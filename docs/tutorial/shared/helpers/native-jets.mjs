// Node only. A page, manifest or command must never choose a native library.
import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { JetRegistry } from '@chronolog/peer-session/kernel';

export async function nativeJets(env = process.env) {
  const path = env.CHRONOLOG_WASI_JET;
  if (path === '0' || path === 'false' || env.CHRONOLOG_JETS === '0') return undefined;
  if (!path) {
    // Auto-enable persistent Cranelift WASI-Jet caching when the optional native addon is built on this host.
    const candidates = [
      '@chronolog/wasm-os/jets',
      ...(env.TENDRIL_SANDBOX_ROOT ? [pathToFileURL(resolve(env.TENDRIL_SANDBOX_ROOT, 'packages/wasm-os/src/jets.mjs')).href] : []),
      ...[resolve(import.meta.dirname, '../../../../../chronolog-os/packages/wasm-os/src/jets.mjs')].filter(existsSync).map(p => pathToFileURL(p).href),
    ];
    for (const spec of candidates) {
      try {
        const { createDefaultJetRegistry } = await import(spec);
        if (typeof createDefaultJetRegistry === 'function') {
          const reg = await createDefaultJetRegistry({ cacheDir: env.CHRONOLOG_WASI_JET_CACHE });
          if (reg) return reg;
        }
      } catch { /* @chronolog/wasi-jet optional on hosts without native addon */ }
    }
    return undefined;
  }
  const programHashes = [...new Set((env.CHRONOLOG_WASI_PROGRAMS || '').split(',').map((s) => s.trim()))];
  const auditSampleRate = Number(env.CHRONOLOG_JET_AUDIT_RATE ?? '0');
  if (
    !isAbsolute(path) ||
    !programHashes.every((h) => /^[0-9a-f]{64}$/.test(h)) ||
    !(auditSampleRate >= 0 && auditSampleRate <= 1) ||
    env.CHRONOLOG_JET_AUDIT_RATE?.trim() === ''
  )
    throw Error(
      'Expected an absolute local WASI jet module, pinned SHA-256 programs and audit rate in [0,1].'
    );
  const registry = new JetRegistry({ auditSampleRate });
  const { registerJets } = await import(pathToFileURL(path).href);
  await registerJets(registry, { programHashes });
  for (const hash of programHashes)
    if (!registry.resolve(hash, { profileId: 'wasi-proc-v3' }))
      throw Error('WASI jet did not register the pinned program.');
  return registry;
}

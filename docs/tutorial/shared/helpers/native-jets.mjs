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
    // The addon may be built in a Chronolog OS checkout; the programs are the installed package's.
    const checkouts = [env.TENDRIL_SANDBOX_ROOT, resolve(import.meta.dirname, '../../../../../chronolog-os')];
    const wasiJetDir = checkouts.flatMap(root => root ? [resolve(root, 'packages/wasi-jet')] : []).find(existsSync);
    try {
      const { createDefaultJetRegistry } = await import('@chronolog/wasm-os/jets');
      return await createDefaultJetRegistry({ cacheDir: env.CHRONOLOG_WASI_JET_CACHE, wasiJetDir }) ?? undefined;
    } catch { return undefined; /* the addon is optional */ }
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

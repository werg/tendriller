// Node only. A page, manifest or command must never choose a native library.
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { VerifierJetRegistry } from '@chronolog/peer-session/kernel';

export async function nativeJets(env: NodeJS.ProcessEnv = process.env): Promise<VerifierJetRegistry | undefined> {
  const path = env.CHRONOLOG_WASI_JET;
  if (!path || path === '0' || path === 'false' || env.CHRONOLOG_JETS === '0') return undefined;
  const programHashes = [...new Set((env.CHRONOLOG_WASI_PROGRAMS || '').split(',').map(s => s.trim()))];
  const auditSampleRate = Number(env.CHRONOLOG_JET_AUDIT_RATE ?? '0');
  if (
    !isAbsolute(path) ||
    !programHashes.every(h => /^[0-9a-f]{64}$/.test(h)) ||
    !(auditSampleRate >= 0 && auditSampleRate <= 1) ||
    env.CHRONOLOG_JET_AUDIT_RATE?.trim() === ''
  ) {
    throw Error(
      'Expected an absolute local WASI jet module, pinned SHA-256 programs and audit rate in [0,1].',
    );
  }
  const registry = new VerifierJetRegistry({ auditSampleRate });
  const { registerJets } = (await import(pathToFileURL(path).href)) as {
    registerJets: (registry: VerifierJetRegistry, options: { programHashes: string[] }) => unknown;
  };
  await registerJets(registry, { programHashes });
  for (const hash of programHashes) {
    if (!registry.resolve(hash)) {
      throw Error('WASI jet did not register the pinned program.');
    }
  }
  return registry;
}

import { createHash } from 'node:crypto';

/** Bounded post-deploy propagation only; never a runtime health/agent polling loop. */
export interface DeploymentConvergenceOptions {
  attempts?: number;
  delayMs?: number;
  wait?: (ms: number) => Promise<void>;
}

export async function deploymentConvergence<T>(
  readAndVerify: () => Promise<T>,
  {
    attempts = 15,
    delayMs = 2000,
    wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  }: DeploymentConvergenceOptions = {},
): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try { return await readAndVerify(); }
    catch (error) { last = error; }
    if (attempt + 1 < attempts) await wait(delayMs);
  }
  throw last ?? Error('Deployment identity did not converge');
}

/**
 * A file at a fixed address, once it is the one this build made. The edge keeps such a file for its
 * `max-age`, a minute, so the release before can still be served that long: 48 reads 2 s apart.
 */
export function servedBytes(read: () => Promise<Uint8Array>, sha256: string, options: DeploymentConvergenceOptions = {}): Promise<Uint8Array> {
  return deploymentConvergence(async () => {
    const bytes = await read();
    const served = createHash('sha256').update(bytes).digest('hex');
    if (served !== sha256) throw Error(`SHA-256 mismatch: expected ${sha256}, got ${served}`);
    return bytes;
  }, { attempts: 48, ...options });
}

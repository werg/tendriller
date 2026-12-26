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

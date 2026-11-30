// The agent program as its page's history frontier signer.
//
// Under a `signed-frontier` history schedule the host serves only releases the admitted
// `$publications` state names (docs/AUTHORITY_AND_PUBLICATIONS.md), so a release waits until the
// frontier signer closes history over it. When this agent's key is that signer (an agent-created
// page initialized with `--admission-schedule signed-frontier`), it closes history whenever a
// published release is newer than the closed frontier: the page then serves what was published,
// without an operator running `admission close` and `admission submit` by hand.

const activePolicy = (schedule, nowMs) => (Array.isArray(schedule) ? schedule : [])
  .filter(entry => Number(entry?.effectiveAfterMs ?? 0) <= nowMs).at(-1)?.policy ?? null;

/** The newest author time of any branch's current release. */
async function newestRelease(session) {
  const view = (await session.query('$publications', {}))?.value ?? null;
  let newest = null;
  for (const entry of Object.values(view?.branches ?? {})) {
    const at = entry?.current?.timestampMs;
    if (Number.isSafeInteger(at) && (newest === null || at > newest)) newest = at;
  }
  return newest;
}

/** Whether this session's key signs the page's active `signed-frontier` checkpoints. */
export function signsFrontier(session, nowMs = Date.now()) {
  const status = session?.admission?.status?.();
  const policy = activePolicy(status?.schedule, nowMs);
  const self = session?.identity?.publicKey ?? session?.device?.identity?.publicKey;
  return Boolean(policy && policy.kind === 'signed-frontier' && self && policy.signer === self);
}

/**
 * Close history over every published release while this session signs the frontier. Returns
 * `{ close(), closeNow() }`; `closeNow()` resolves `{ closedThroughMs }` or `null` when nothing
 * was waiting.
 */
export function attachFrontierCloser(session, { signal, now = () => Date.now(), report = () => {} } = {}) {
  if (typeof session?.admission?.createCheckpoint !== 'function' || typeof session.query !== 'function') {
    return Object.freeze({ closeNow: async () => null, close() {} });
  }
  let closed = false, running = null, again = false;
  const pass = async () => {
    if (!signsFrontier(session, now())) return null;
    const newest = await newestRelease(session);
    const frontier = session.admission.status().closedThroughMs;
    if (newest === null || (frontier !== null && BigInt(newest) <= frontier)) return null;
    const throughMs = BigInt(Math.max(now(), newest));
    const created = await session.admission.createCheckpoint({ throughMs });
    await session.admission.submitEvidence([created.evidence]);
    report({ frontier: 'closed', closedThroughMs: throughMs.toString() });
    return { closedThroughMs: throughMs };
  };
  const closeNow = () => {
    if (closed || signal?.aborted) return Promise.resolve(null);
    if (running) { again = true; return running; }
    running = pass().catch(error => { report({ frontier: 'close_failed', code: error?.code ?? error?.message ?? String(error) }); return null; })
      .finally(() => {
        running = null;
        if (again && !closed) { again = false; void closeNow(); }
      });
    return running;
  };
  const off = typeof session.onChange === 'function' ? session.onChange(change => {
    const changed = change?.changedTopics;
    if (!Array.isArray(changed) || changed.includes('$publications') || changed.includes('$admission')) void closeNow();
  }) : () => {};
  void closeNow();
  const close = () => { closed = true; off(); };
  signal?.addEventListener('abort', close, { once: true });
  return Object.freeze({ closeNow, close });
}

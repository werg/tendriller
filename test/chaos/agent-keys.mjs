// Diagnosis for a heal that did not converge: how the agent program sees each page's key
// delivery. A new device of the owner account gets the page key from an online member that may
// key it (the agent, while no owner browser is open); when it never does, this records what the
// agent knows: its last sync error and pending writes, whether it may key others, the members it
// could seal keys to, and whether each stuck device is in its member view at all.

const STATUS_FIELDS = ['phase', 'online', 'pendingOperations', 'lastSyncAtMs', 'syncError', 'canAuthor', 'awaitingKeys',
  'keyState', 'hostMissing', 'interruptedFolds'];
const short = key => (typeof key === 'string' ? key.slice(0, 16) : null);

/**
 * `status`: `tendril --page <slug> status`; `admission`: `tendril --page <slug> admission members`
 * (`{ members, self }`); `devices`: `{ [tab]: publicKey }` of the tabs on the page that did not get
 * ready. Either answer may be `{ error }`.
 */
export function summarizeAgentKeys({ status, admission, devices = {} }) {
  const out = {};
  out.status = status?.error ? { error: status.error } : Object.fromEntries(STATUS_FIELDS.filter(k => status?.[k] !== undefined).map(k => [k, status[k]]));
  if (admission?.error || !Array.isArray(admission?.members)) {
    out.members = { error: admission?.error ?? 'no member list' };
    return out;
  }
  const members = admission.members;
  const self = members.find(m => m.principalHex === admission.self) ?? null;
  const capabilities = self?.capabilities ?? [];
  out.agent = self ? { key: short(self.principalHex), role: self.role ?? null, accountId: self.accountId ?? null, capabilities, wrapKey: self.wrapKey === true }
    : { key: short(admission.self), inOwnView: false };
  out.mayKey = capabilities.includes('admit') || capabilities.includes('deliver_keys');
  out.memberCount = members.length;
  // Who Chronolog may seal page keys to: readers with a wrap key, other than the agent. Its own
  // gate also waits until each one's role and wrap key are settled (not visible from here).
  out.keyCandidates = members.filter(m => m.principalHex !== admission.self && m.wrapKey === true && m.capabilities?.includes('read'))
    .map(m => ({ key: short(m.principalHex), role: m.role ?? null, accountId: m.accountId ?? null }));
  out.devices = Object.fromEntries(Object.entries(devices).map(([tab, key]) => {
    if (typeof key !== 'string' || !key) return [tab, { key: null, error: 'device key unreadable' }];
    const member = members.find(m => m.principalHex === key);
    return [tab, member
      ? { key: short(key), inAgentView: true, role: member.role ?? null, accountId: member.accountId ?? null, capabilities: member.capabilities ?? [], wrapKey: member.wrapKey === true,
        keyCandidate: out.keyCandidates.some(c => c.key === short(key)) }
      : { key: short(key), inAgentView: false }];
  }));
  return out;
}

/** Ask the running agent program about `slug` and summarize (never throws). */
export async function diagnoseAgentKeys(world, slug, devices) {
  if (world.agentAlive === false) return { agent: 'not running' };
  const ask = args => world.tendril(['--page', slug, ...args], { timeoutMs: 30_000 })
    .catch(error => ({ error: String(error?.stderr || error?.message || error).slice(-400) }));
  const [status, admission] = await Promise.all([ask(['status']), ask(['admission', 'members'])]);
  return summarizeAgentKeys({ status, admission, devices });
}

/** The device key a notes tab shows (`#public-key`), or null. */
export function readDeviceKey(page) {
  return page.evaluate(() => document.getElementById('public-key')?.value
    || window.tendril?.application?.backend?.identity?.publicKey || null).catch(() => null);
}

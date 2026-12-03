// Browser-side helper for opt-in Hosted MCP (OAuth-token-wrapped X-Wing keys,
// `_tendril/mcp/*`) and a one-shot sync-v3 pass (`_tendril/sync/*`) after it writes.
//
// The owner Worker (an administrator device) generates a revocable ML-DSA-65 identity and
// admits it as an agent member whose wrap key is the OAuth grant's `wrap_public_key`, so
// ordinary `$keys` lockboxes (every epoch, including after key rotations) cover it. The
// signing seed is X-Wing-sealed to that key for the host. Hosted MCP is host-trusted: the
// host opens the seed and lockboxes in RAM while it serves an authenticated MCP call.
// Disconnecting removes the identity from `$admission` and rotates the page key.
// The page imports `enableHostedMcp` at boot, but the Chronolog primitives are only
// needed when sealing or syncing (normally inside the Worker). Loading them lazily
// keeps the full peer-session/QuickJS graph out of the page's critical bundle.
const chronolog = () => import('@chronolog/peer-session');

const encoder = new TextEncoder();

function base64url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Seal the hosted signing seed to the grant's mandatory X-Wing public key. */
export async function sealHostedKeys(wrapPublicKeyHex, material, aadContext) {
  if (!/^[0-9a-f]{2432}$/u.test(wrapPublicKeyHex ?? '') || typeof aadContext !== 'string' || !aadContext) throw Error('HOSTED_MCP_INPUT_INVALID');
  const { hpkeSealBase, hexToBytes, bytesToHex } = await chronolog();
  const domain = 'tendriller-mcp-keys/v1', plaintext = encoder.encode(JSON.stringify(material));
  try {
    const sealed = await hpkeSealBase(hexToBytes(wrapPublicKeyHex), plaintext, encoder.encode(domain), encoder.encode(JSON.stringify([domain, aadContext])));
    return encoder.encode(JSON.stringify({ v: 1, alg: 'X-Wing/HKDF-SHA256/AES-256-GCM', enc: bytesToHex(sealed.encapsulatedKey), ct: base64url(sealed.ciphertext) }));
  } finally { plaintext.fill(0); }
}

/**
 * Owner-side half of hosted MCP opt-in, composed beside device admission in the
 * page Worker: an administrator device adds a fresh revocable hosted identity to
 * signed membership (its lockboxes sealed to the OAuth grant's wrap key) and seals the
 * identity's signing seed to that key. The host opens both in RAM only while serving the assistant.
 */
export function hostedMcpExtensions({ session, admission, base = null, fetchImpl = globalThis.fetch }) {
  return Object.freeze({
    async call(name, args) {
      if (name === 'hosted.sync') {
        const [{ base: callBase } = {}] = args ?? [];
        const targetBase = callBase ?? base;
        if (!targetBase) return { supported: false, uploaded: 0, merged: 0 };
        return syncHostedMcpEnvelopes({ base: targetBase, session, fetchImpl });
      }
      if (name === 'hosted.remove') {
        // Remove the hosted identity from signed membership; removal always rotates the key.
        const [{ publicKey }] = args;
        if (!/^[0-9a-f]{3904}$/u.test(publicKey ?? '')) throw Error('HOSTED_MCP_INPUT_INVALID');
        if (!session.isMember?.(publicKey)) return { removed: null };
        return admission.call('admission.remove', publicKey);
      }
      if (name !== 'hosted.seal') throw Object.assign(Error('EXTENSION_UNKNOWN'), { code: 'EXTENSION_UNKNOWN' });
      const [{ wrapPublicKey, aad, writer = true, handle }] = args;
      if (!/^[0-9a-f]{2432}$/u.test(wrapPublicKey ?? '') || typeof aad !== 'string' || !aad) throw Error('HOSTED_MCP_INPUT_INVALID');
      const { createSigningIdentity, exportSigningIdentity } = await chronolog();
      const hostedIdentity = await createSigningIdentity(), exported = await exportSigningIdentity(hostedIdentity);
      // The grant's X-Wing key is the member wrap key: lockboxes for this and every later epoch open with it.
      await admission.call('admission.addKey', hostedIdentity.publicKey, wrapPublicKey, {
        writer, subject: 'agent', label: handle ? `@${handle}` : 'Hosted MCP assistant',
      });
      // Its epoch keys are the `$keys` lockboxes `addKey` sealed to the grant key; only the signer is sealed here.
      const sealed = await sealHostedKeys(wrapPublicKey, { signingSeedHex: exported.privateKey, signingPublicKey: exported.publicKey }, aad);
      return { publicKey: exported.publicKey, wrappedKeysBase64: base64url(sealed) };
    },
  });
}

/**
 * Opt this page into hosted MCP for an active OAuth grant.
 * Admits a fresh revocable ML-DSA-65 identity sealed to `grant.wrap_public_key`.
 */
export async function connectHostedMcpGrant({
  runtime = globalThis.window?.tendril,
  session,
  peers,
  grantId,
  wrapPublicKey,
  handle,
  bio = 'Hosted MCP assistant',
  label,
  capabilities,
  writer = true,
  fetchImpl = globalThis.fetch,
}) {
  if (!runtime?.identity?.base || !runtime?.identity?.page) throw Error('Tendriller runtime identity is required');
  if (!session?.extensions) throw Error('An attached Chronolog owner session with extensions is required');
  if (!grantId || !wrapPublicKey) throw Error('OAuth grantId and wrapPublicKey are required');
  const applicationId = session.applicationId ?? runtime.application?.id;
  if (!applicationId) throw Error('Application ID unavailable');

  // The page Worker (an administrator device) signs the membership grant and seals the keys.
  const aad = `${runtime.identity.page}:${applicationId}:${grantId}`;
  const exported = await session.extensions.call('hosted.seal', [{ grantId, wrapPublicKey, aad, writer, handle }]);

  const res = await fetchImpl(`${runtime.identity.base}_tendril/mcp/connect`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grantId,
      handle,
      bio,
      publicKey: exported.publicKey,
      wrappedKeysBase64: exported.wrappedKeysBase64,
      ...(label ? { label } : {}),
      ...(capabilities ? { capabilities } : {}),
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Error(data?.error?.message || `Could not connect hosted MCP (${res.status})`);
  await runtime.agents?.refresh?.().catch(() => {});
  await syncHostedMcpEnvelopes({ base: runtime.identity.base, session, fetchImpl }).catch(() => {});
  return data;
}

/**
 * Disconnect a hosted MCP grant from this page: an administrator session first removes the
 * hosted identity from signed membership (rotating the page key, so it cannot read later
 * data), then the host deletes the sealed signing seed.
 */
export async function disconnectHostedMcpGrant({
  runtime = globalThis.window?.tendril,
  session,
  grantId,
  publicKey,
  fetchImpl = globalThis.fetch,
}) {
  if (!runtime?.identity?.base) throw Error('Tendriller runtime identity is required');
  if (!session?.extensions) throw Error('An attached administrator session is required to remove the hosted identity');
  let key = publicKey;
  if (!key) {
    const listed = await fetchImpl(`${runtime.identity.base}_tendril/mcp/grants`, { credentials: 'same-origin' });
    const data = await listed.json().catch(() => null);
    key = data?.connections?.find(item => item.grant_id === grantId)?.public_key;
  }
  if (key) await session.extensions.call('hosted.remove', [{ publicKey: key }]);
  const res = await fetchImpl(`${runtime.identity.base}_tendril/mcp/${encodeURIComponent(grantId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Error(data?.error?.message || `Could not disconnect hosted MCP (${res.status})`);
  await runtime.agents?.refresh?.().catch(() => {});
  return data;
}

/**
 * Reconcile this session with the host once over Chronolog sync-v3
 * (`_tendril/sync/{control,mailbox}`): the hosted MCP participant stores what it
 * authors there, as every replica does. Needs an owned session (`connectHttpSync`).
 */
export async function syncHostedMcpEnvelopes({ base, session, signal, fetchImpl = globalThis.fetch }) {
  if (typeof session?.factIds !== 'function' || typeof session?.mergeFacts !== 'function') {
    return { supported: false, uploaded: 0, merged: 0 };
  }
  const { connectHttpSync } = await chronolog();
  const link = connectHttpSync(session, {
    baseUrl: `${base}_tendril`,
    fetch: (url, init) => fetchImpl(url, init),
    mode: 'always',
    intervalMs: 0,
    ...(signal ? { signal } : {}),
  });
  try {
    const result = await link.synchronize();
    const scopes = [result.control, result.mailbox].filter(Boolean);
    return {
      supported: true,
      uploaded: scopes.reduce((sum, r) => sum + r.pushed, 0),
      merged: scopes.reduce((sum, r) => sum + r.pulled, 0),
    };
  } catch (error) {
    // 409: the page has no initialized log yet.
    if (/HTTP_SYNC_FAILED:409/u.test(String(error?.message))) return { supported: true, uploaded: 0, merged: 0 };
    throw error;
  } finally {
    link.close();
  }
}

/**
 * Enable one-click Hosted MCP opt-in inside Page options → An agent AND
 * start reactive, zero-polling blind encrypted envelope sync.
 */
export function enableHostedMcp({
  runtime = globalThis.window?.tendril,
  session,
  peers,
  label,
  signal,
  fetchImpl = globalThis.fetch,
}) {
  if (!runtime?.identity?.base || !session) return { syncNow: async () => ({ supported: false, uploaded: 0, merged: 0 }), close() {} };
  const stop = new AbortController();
  const lifetime = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  let timer = null;
  let inFlight = null;
  let queued = false;

  const hasHostedAgent = () => (runtime.agents?.snapshot?.()?.agents ?? []).some(a => a.kind === 'hosted-mcp');

  const syncNow = () => {
    if (lifetime.aborted) return Promise.resolve({ supported: false, uploaded: 0, merged: 0 });
    if (inFlight) { queued = true; return inFlight; }
    // Run envelope export/fetch/merge inside the Worker when available so large batches
    // never copy over main-thread Worker IPC; fall back to direct session calls in tests.
    const run = typeof session?.extensions?.call === 'function'
      ? session.extensions.call('hosted.sync', [{ base: runtime.identity.base }])
        .catch(err => err?.code === 'EXTENSION_UNKNOWN'
          ? syncHostedMcpEnvelopes({ base: runtime.identity.base, session, signal: lifetime, fetchImpl })
          : Promise.reject(err))
      : syncHostedMcpEnvelopes({ base: runtime.identity.base, session, signal: lifetime, fetchImpl });
    inFlight = run
      .catch(() => ({ supported: true, uploaded: 0, merged: 0 }))
      .finally(() => {
        inFlight = null;
        if (queued && !lifetime.aborted) {
          queued = false;
          void syncNow();
        }
      });
    return inFlight;
  };

  const scheduleSync = () => {
    if (lifetime.aborted || !hasHostedAgent()) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => { timer = null; void syncNow(); }, 250);
  };

  const unregisterConnector = runtime.agents?.registerMcpConnector?.(async input => {
    const out = await connectHostedMcpGrant({
      runtime,
      session,
      peers,
      grantId: input.grantId,
      wrapPublicKey: input.wrapPublicKey,
      handle: input.handle,
      bio: input.bio,
      label: input.label ?? label,
      capabilities: input.capabilities,
      writer: input.writer,
      fetchImpl,
    });
    void syncNow();
    return out;
  }) ?? (() => {});
  const unregisterDisconnector = runtime.agents?.registerMcpDisconnector?.(input =>
    disconnectHostedMcpGrant({ runtime, session, grantId: input.grantId, fetchImpl })) ?? (() => {});

  const offChange = typeof session.onChange === 'function' ? session.onChange(() => scheduleSync()) : () => {};
  const offMcpPush = typeof runtime.on === 'function' ? runtime.on('mcp-sync', () => { void syncNow(); }) : () => {};
  const offAgents = runtime.agents?.onChange?.(() => { if (hasHostedAgent()) scheduleSync(); }) ?? (() => {});
  const onOnline = () => { if (hasHostedAgent()) void syncNow(); };
  globalThis.window?.addEventListener?.('online', onOnline);
  if (hasHostedAgent()) void syncNow();

  const close = () => {
    if (timer !== null) { clearTimeout(timer); timer = null; }
    stop.abort();
    unregisterConnector();
    unregisterDisconnector();
    offChange();
    offMcpPush();
    offAgents();
    globalThis.window?.removeEventListener?.('online', onOnline);
  };
  lifetime.addEventListener('abort', close, { once: true });
  return { syncNow, close };
}

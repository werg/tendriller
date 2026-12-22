// Browser-side helper for opt-in hosted MCP (`_tendril/mcp/*`) on the page log.
//
// Connecting makes a fresh revocable ML-DSA-65 identity in the tab and seals its signing seed
// to the OAuth grant's ML-KEM-768 key (`wrap_public_key`); the host keeps only that sealed seed.
// On an authenticated MCP call the Bearer token carries the unwrapping key, and the host opens a
// device of account `mcp:<grant>` on the page log in RAM: it joins with the host's attestation of
// that account, and the owner's devices give the account its role (writer, or reader for a
// read-only connection) and seal it the page key, as they do for agents. Hosted MCP is
// host-trusted: the host acts with these keys while it serves a call.
//
// Disconnecting deletes the sealed seed on the host and removes the account's devices from the
// log (which rotates the page key).
const encode = (/** @type {string} */ value) => new TextEncoder().encode(value);

/**
 * The page runtime (`window.tendril`), as far as hosted MCP uses it.
 * @typedef {Partial<Pick<Window['tendril'], 'identity' | 'application' | 'agents'>>} HostedMcpRuntime
 */
/** @typedef {Parameters<NonNullable<Window['tendril']['agents']>['connectMcp']>[0]} HostedMcpConnectInput */
/**
 * The page session, when the page has one.
 * @typedef {{ applicationId?: string, extensions?: { call: (method: string, args?: readonly unknown[]) => Promise<unknown> } | null }} HostedMcpSession
 */

/** @param {Uint8Array} bytes */
function base64url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Seal the hosted signing seed to the grant's mandatory ML-KEM-768 public key.
 * @param {string} wrapPublicKeyHex
 * @param {Record<string, unknown>} material
 * @param {string} aadContext
 * @returns {Promise<Uint8Array>}
 */
export async function sealHostedKeys(wrapPublicKeyHex, material, aadContext) {
  if (!/^[0-9a-f]{2368}$/u.test(wrapPublicKeyHex ?? '') || typeof aadContext !== 'string' || !aadContext) throw Error('HOSTED_MCP_INPUT_INVALID');
  const { sealKeyEnvelope } = await import('@tendriller/core/key-envelope');
  return encode(JSON.stringify(await sealKeyEnvelope(wrapPublicKeyHex, material, 'tendriller-mcp-keys/v1', aadContext)));
}

/**
 * A fresh hosted identity: its signing seed sealed to the grant key, and its public key.
 * @param {{ pageId: string, applicationId: string, grantId: string, wrapPublicKey: string }} options
 * @returns {Promise<{ publicKey: string, wrappedKeysBase64: string }>}
 */
export async function createHostedIdentity({ pageId, applicationId, grantId, wrapPublicKey }) {
  if (!pageId || !applicationId || !grantId) throw Error('HOSTED_MCP_INPUT_INVALID');
  // Loaded only when connecting: keeps the Chronolog graph out of the page's critical bundle
  const { createSigningIdentity, exportSigningIdentity, destroySigningPrivateKey } = await import('@chronolog/peer-session');
  const identity = await createSigningIdentity();
  try {
    const exported = await exportSigningIdentity(identity);
    const sealed = await sealHostedKeys(wrapPublicKey, { signingSeedHex: exported.privateKey, signingPublicKey: exported.publicKey }, `${pageId}:${applicationId}:${grantId}`);
    return { publicKey: exported.publicKey, wrappedKeysBase64: base64url(sealed) };
  } finally { destroySigningPrivateKey(identity.privateKey); }
}

/**
 * Opt this page into hosted MCP for an active OAuth grant (the page owner's tab).
 * @param {object} options
 * @param {HostedMcpRuntime | undefined} [options.runtime]
 * @param {HostedMcpSession | null} [options.session]
 * @param {string} options.grantId
 * @param {string} options.wrapPublicKey
 * @param {string} options.handle
 * @param {string} [options.bio]
 * @param {string} [options.label]
 * @param {HostedMcpConnectInput['capabilities']} [options.capabilities]
 * @param {boolean} [options.writer] False connects a reader.
 * @param {typeof fetch} [options.fetchImpl]
 * @returns {Promise<unknown>} The host's answer.
 */
export async function connectHostedMcpGrant({
  runtime = globalThis.window?.tendril,
  session = null,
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
  if (!grantId || !wrapPublicKey) throw Error('OAuth grantId and wrapPublicKey are required');
  const applicationId = session?.applicationId ?? runtime.application?.selection?.id;
  if (!applicationId) throw Error('Application ID unavailable');
  const exported = await createHostedIdentity({ pageId: runtime.identity.page, applicationId, grantId, wrapPublicKey });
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
      // A read-only connection is a reader on the log
      capabilities: { ...(capabilities ?? {}), ...(writer === false ? { write: false } : {}) },
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Error(data?.error?.message || `Could not connect hosted MCP (${res.status})`);
  await runtime.agents?.refresh?.().catch(() => {});
  return data;
}

/**
 * Disconnect a hosted MCP grant from this page: the host deletes the sealed signing seed (no
 * call can act as it after this), then the owner's session removes the account's devices from
 * the log, which rotates the page key so it cannot read later data.
 * @param {{ runtime?: HostedMcpRuntime, session?: HostedMcpSession | null, grantId: string, fetchImpl?: typeof fetch }} options
 * @returns {Promise<unknown>} The host's answer.
 */
export async function disconnectHostedMcpGrant({
  runtime = globalThis.window?.tendril,
  session = null,
  grantId,
  fetchImpl = globalThis.fetch,
}) {
  if (!runtime?.identity?.base) throw Error('Tendriller runtime identity is required');
  const res = await fetchImpl(`${runtime.identity.base}_tendril/mcp/${encodeURIComponent(grantId)}`, {
    method: 'DELETE',
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw Error(data?.error?.message || `Could not disconnect hosted MCP (${res.status})`);
  if (typeof session?.extensions?.call === 'function') {
    await session.extensions.call('admission.removeAccount', [`mcp:${grantId}`]).catch(() => {});
  }
  await runtime.agents?.refresh?.().catch(() => {});
  return data;
}

/**
 * Offer hosted MCP opt-in in Page options → An agent (the runtime's agents panel).
 * @param {{ runtime?: HostedMcpRuntime, session?: HostedMcpSession | null, label?: string, signal?: AbortSignal, fetchImpl?: typeof fetch }} options
 * @returns {{ close: () => void }}
 */
export function enableHostedMcp({
  runtime = globalThis.window?.tendril,
  session = null,
  label,
  signal,
  fetchImpl = globalThis.fetch,
}) {
  if (!runtime?.identity?.base) return { close() {} };
  const unregisterConnector = runtime.agents?.registerMcpConnector?.(input => connectHostedMcpGrant({
    runtime,
    session,
    grantId: input.grantId,
    wrapPublicKey: input.wrapPublicKey,
    handle: input.handle,
    bio: input.bio,
    label: input.label ?? label,
    capabilities: input.capabilities,
    writer: input.writer,
    fetchImpl,
  })) ?? (() => {});
  const unregisterDisconnector = runtime.agents?.registerMcpDisconnector?.(input =>
    disconnectHostedMcpGrant({ runtime, session, grantId: input.grantId, fetchImpl })) ?? (() => {});
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    unregisterConnector();
    unregisterDisconnector();
  };
  signal?.addEventListener('abort', close, { once: true });
  return { close };
}

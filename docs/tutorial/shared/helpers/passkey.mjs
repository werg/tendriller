// Passkey unlock for the owner's own devices (see docs/PASSKEY_UNLOCK.md).
//
// A passkey with the WebAuthn PRF extension yields a secret from which the page's admission
// controller derives a keyring member's keys (contract/keyring.mjs). This module only runs the
// ceremony in the page and hands the secret to the controller:
// - scope `account` (default): ONE passkey for all of the owner's pages, on the service origin.
//   The service's broker iframe (`/passkey/broker`) runs the ceremony and returns a secret derived
//   for this page's origin and log only;
// - scope `page`: a passkey whose RP ID is this page's origin, for owners who do not want to trust
//   the host-served broker. The secret is the PRF output.
// Browsers without PRF never see a passkey button: they keep the agent-admitted flow.

/**
 * The passkey setting of a page configuration: `account` (default), `page`, or `off`.
 * @param {{ readonly passkey?: unknown, readonly serviceOrigin?: unknown } | null | undefined} configuration
 * @returns {'account' | 'page' | 'off'}
 */
export function passkeyScope(configuration) {
  const value = configuration?.passkey;
  if (value === 'off' || value === 'page') return value;
  // Without the service origin there is no broker; a per-page passkey still works.
  return typeof configuration?.serviceOrigin === 'string' && configuration.serviceOrigin ? 'account' : 'page';
}

/** Whether this browser may evaluate PRF (never decided by user agent; a ceremony can still return none). */
export async function passkeySupported() {
  if (!globalThis.isSecureContext || typeof globalThis.PublicKeyCredential !== 'function' || !navigator.credentials) return false;
  try {
    const capabilities = await PublicKeyCredential.getClientCapabilities?.();
    if (capabilities && capabilities['extension:prf'] === false) return false;
  } catch {}
  return true;
}

const hex = (/** @type {ArrayBuffer | Uint8Array} */ bytes) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const TEXT = { setup: 'Set up a passkey', unlock: 'Open with passkey', create: 'Create a passkey' };

/** The PRF input of a page-scope passkey: SHA-256("tendriller/keyring/v1" ‖ logId) (docs/PASSKEY_UNLOCK.md). */
async function pageSalt(/** @type {string} */ logId) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`tendriller/keyring/v1${logId}`)));
}

/**
 * A page-scope ceremony button: the passkey's RP ID is this page's own host.
 * @param {PasskeyButtonOptions} options
 * @returns {PasskeyButton}
 */
function pagePasskeyButton({ mode, logId, label, onSecret, onError, onNeedCreate }) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'passkey-button';
  node.textContent = label ?? TEXT[mode];
  let step = 'get', busy = false;
  const first = (/** @type {PublicKeyCredential | null} */ credential) => /** @type {ArrayBuffer | null} */ (credential?.getClientExtensionResults?.().prf?.results?.first ?? null);
  const get = async () => first(/** @type {PublicKeyCredential | null} */ (await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)),
    rpId: location.hostname, userVerification: 'required', extensions: { prf: { eval: { first: await pageSalt(logId) } } } } })));
  const create = async () => {
    const credential = await navigator.credentials.create({ publicKey: {
      rp: { id: location.hostname, name: document.title || location.hostname },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: document.title || location.hostname, displayName: 'Opens this page on new devices' },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      extensions: { prf: { eval: { first: await pageSalt(logId) } } } } });
    const prf = /** @type {PublicKeyCredential | null} */ (credential)?.getClientExtensionResults?.().prf;
    if (prf?.results?.first) return /** @type {ArrayBuffer} */ (prf.results.first);
    return prf?.enabled === false ? null : get();
  };
  node.addEventListener('click', async () => {
    if (busy) return;
    busy = true; node.disabled = true;
    try {
      let prf;
      if (step === 'create') prf = await create();
      else {
        try { prf = await get(); }
        catch (error) {
          if (mode === 'setup' && /** @type {Partial<Error> | null} */ (error)?.name === 'NotAllowedError') { step = 'create'; node.textContent = TEXT.create; onNeedCreate?.(); return; }
          throw error;
        }
      }
      if (!prf) { onError?.('prf_unsupported'); return; }
      const secret = hex(prf); new Uint8Array(prf).fill(0);
      await onSecret(secret, 'page');
    } catch (error) { onError?.(/** @type {Partial<Error> | null} */ (error)?.name === 'NotAllowedError' ? 'cancelled' : 'failed', error); }
    finally { busy = false; node.disabled = false; }
  });
  return { element: node, close() {} };
}

/**
 * The options a passkey button takes: `mode` `setup` or `unlock`, the page's `logId`, the
 * `onSecret(secretHex, scope)` and `onError(code, error?)` callbacks, `onNeedCreate` (setup, no
 * passkey yet), and the broker's `onUnsupported` (account scope).
 * @typedef {{ mode: 'setup' | 'unlock', logId: string, label?: string, onSecret: (secretHex: string, scope: 'account' | 'page') => unknown, onError?: (code: string, error?: unknown) => void, onNeedCreate?: () => void, onUnsupported?: () => void, scope?: 'account' | 'page' | 'off', serviceOrigin?: string }} PasskeyButtonOptions
 */
/** A mounted passkey button (a button, or the broker's frame) and how to let it go. @typedef {{ element: HTMLElement, close(): void }} PasskeyButton */

/**
 * An account-scope ceremony: the service's broker iframe renders the button and runs the ceremony.
 * @param {PasskeyButtonOptions & { serviceOrigin: string }} options
 * @returns {PasskeyButton}
 */
function brokerPasskeyButton({ mode, serviceOrigin, logId, label, onSecret, onError, onUnsupported, onNeedCreate }) {
  const origin = new URL(serviceOrigin).origin;
  const frame = document.createElement('iframe');
  frame.className = 'passkey-broker';
  frame.title = label ?? TEXT[mode];
  frame.src = `${origin}/passkey/broker`;
  frame.setAttribute('allow', `publickey-credentials-get ${origin}; publickey-credentials-create ${origin}`);
  frame.style.cssText = 'display:block;border:0;width:100%;max-width:20rem;height:48px;background:transparent;color-scheme:normal';
  // The broker draws its button like this page's primary buttons (colors only).
  const colors = () => {
    const probe = document.createElement('button');
    probe.style.cssText = 'position:absolute;visibility:hidden';
    (frame.parentNode ?? document.body).append(probe);
    const style = getComputedStyle(probe), out = { background: style.backgroundColor, color: style.color };
    probe.remove();
    return out;
  };
  const init = () => frame.contentWindow?.postMessage({ source: 'tendriller-passkey', type: 'init', logId, mode, colors: colors(), ...(label ? { label } : {}) }, origin);
  const onMessage = (/** @type {MessageEvent<{ source?: unknown, type?: unknown, code?: unknown, secret?: string } | null>} */ event) => {
    if (event.origin !== origin || event.source !== frame.contentWindow || event.data?.source !== 'tendriller-passkey') return;
    const data = /** @type {NonNullable<typeof event.data>} */ (event.data);
    if (data.type === 'unsupported') { frame.hidden = true; onUnsupported?.(); }
    else if (data.type === 'need-create') onNeedCreate?.();
    else if (data.type === 'error') onError?.(String(data.code ?? 'failed'));
    else if (data.type === 'secret' && /^[0-9a-f]{64}$/u.test(data.secret ?? '')) void Promise.resolve(onSecret(/** @type {string} */ (data.secret), 'account')).catch(error => onError?.('failed', error));
  };
  addEventListener('message', onMessage);
  frame.addEventListener('load', init);
  return { element: frame, close() { removeEventListener('message', onMessage); frame.remove(); } };
}

/**
 * A passkey button for `mode` `setup` (an administrator device registers the keyring) or `unlock`
 * (a waiting device lets itself in). `onSecret(secretHex, scope)` receives the page's keyring
 * secret; pass it straight to `admission.keyring.enroll` / `admission.keyring.unlock` and keep no copy.
 * @param {PasskeyButtonOptions} options
 * @returns {PasskeyButton}
 */
export function passkeyButton({ scope = 'account', serviceOrigin, ...options }) {
  return scope === 'account' && serviceOrigin ? brokerPasskeyButton({ serviceOrigin, ...options }) : pagePasskeyButton(options);
}

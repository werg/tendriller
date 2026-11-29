// The account-wide passkey broker (`GET /passkey/broker` on the service origin).
//
// A page embeds this document in an iframe to use ONE passkey for all of the owner's pages: the
// passkey's RP ID is the service host, so one credential serves every page origin. The broker
// evaluates the passkey's WebAuthn PRF output and hands the embedding page only a secret derived
// for that page: HKDF(PRF output, info = origin ‖ log id), where the origin is the browser-checked
// `MessageEvent.origin` of the embedding page, never a value the page claims. A hostile page can
// therefore derive only a secret for its own origin, which unlocks nothing else.
//
// The document holds no account data and makes no requests. The button lives inside the iframe, so
// the click that starts the ceremony is the iframe's own user activation (Safari requires it).
// Framing is limited to page origins on PAGE_BASE_DOMAIN; custom domains use a per-page passkey.
import type { Env } from "./env";

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** The broker script. `PAGE_ORIGIN` is a RegExp source matching the embedding page origins allowed. */
const SCRIPT = String.raw`(() => {
  const PAGE_ORIGIN = new RegExp(document.currentScript.dataset.pageOrigin, 'u');
  const enc = new TextEncoder();
  const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  const button = document.getElementById('passkey');
  let page = null, busy = false, step = 'get';
  const post = message => { if (page) parent.postMessage({ source: 'tendriller-passkey', ...message }, page.origin); };
  const text = { setup: 'Set up a passkey', unlock: 'Open with passkey', create: 'Create a passkey' };
  async function prfSupported() {
    if (typeof PublicKeyCredential !== 'function' || !navigator.credentials) return false;
    try {
      const caps = await PublicKeyCredential.getClientCapabilities?.();
      if (caps && caps['extension:prf'] === false) return false;
    } catch {}
    return true;
  }
  // One account-wide PRF input; the page-specific part is the HKDF info.
  const salt = crypto.subtle.digest('SHA-256', enc.encode('tendriller/keyring/account/v1'));
  async function derive(prf) {
    const key = await crypto.subtle.importKey('raw', prf, 'HKDF', false, ['deriveBits']);
    const info = enc.encode('tendriller/keyring/account/v1\u0000' + page.origin + '\u0000' + page.logId);
    const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: enc.encode(page.origin), info }, key, 256));
    const secret = hex(bits); bits.fill(0); new Uint8Array(prf).fill(0);
    return secret;
  }
  const first = credential => credential?.getClientExtensionResults?.().prf?.results?.first ?? null;
  async function getPrf() {
    const credential = await navigator.credentials.get({ publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: location.hostname,
      userVerification: 'required', extensions: { prf: { eval: { first: await salt } } } } });
    return { credential, prf: first(credential) };
  }
  async function createPrf() {
    const credential = await navigator.credentials.create({ publicKey: {
      rp: { id: location.hostname, name: 'Your pages' },
      user: { id: crypto.getRandomValues(new Uint8Array(16)), name: 'Your pages', displayName: 'Opens your pages on new devices' },
      challenge: crypto.getRandomValues(new Uint8Array(32)),
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -8 }, { type: 'public-key', alg: -257 }],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      extensions: { prf: { eval: { first: await salt } } } } });
    const results = credential?.getClientExtensionResults?.().prf;
    if (results?.results?.first) return results.results.first;
    if (results?.enabled === false) return null;
    // Some authenticators enable PRF at creation but evaluate it only on use.
    return (await getPrf()).prf;
  }
  async function run() {
    if (busy || !page) return;
    busy = true; button.disabled = true;
    try {
      let prf = null;
      if (step === 'create') prf = await createPrf();
      else {
        try { ({ prf } = await getPrf()); }
        catch (error) {
          // No passkey yet (or the prompt was dismissed): setting up offers to create one.
          if (page.mode === 'setup' && error?.name === 'NotAllowedError') { step = 'create'; button.textContent = text.create; post({ type: 'need-create' }); return; }
          throw error;
        }
      }
      if (!prf) { post({ type: 'error', code: 'prf_unsupported' }); return; }
      post({ type: 'secret', secret: await derive(prf), scope: 'account' });
    } catch (error) {
      post({ type: 'error', code: error?.name === 'NotAllowedError' ? 'cancelled' : 'failed', message: String(error?.message ?? error).slice(0, 200) });
    } finally { busy = false; button.disabled = false; }
  }
  button.addEventListener('click', () => { void run(); });
  addEventListener('message', async event => {
    if (event.source !== parent || !PAGE_ORIGIN.test(event.origin)) return;
    const data = event.data;
    if (!data || data.source !== 'tendriller-passkey' || data.type !== 'init' || !/^[0-9a-f]{64}$/u.test(data.logId ?? '')) return;
    // The first page origin that initializes this frame is the only one it ever answers.
    if (page && page.origin !== event.origin) return;
    page = { origin: event.origin, logId: data.logId, mode: data.mode === 'setup' ? 'setup' : 'unlock' };
    step = 'get';
    if (!await prfSupported()) { post({ type: 'unsupported' }); return; }
    button.textContent = typeof data.label === 'string' && data.label.length <= 60 ? data.label : text[page.mode];
    // The page's own button colors, as plain CSS color values only.
    const color = value => typeof value === 'string' && /^(?:#[0-9a-f]{3,8}|rgba?\([0-9., ]{5,40}\))$/iu.test(value) ? value : null;
    const background = color(data.colors?.background), foreground = color(data.colors?.color);
    if (background && !/^rgba\([^)]*,\s*0\)$/u.test(background)) { button.style.background = background; button.style.borderColor = background; }
    if (foreground) button.style.color = foreground;
    button.hidden = false;
    post({ type: 'ready' });
  });
  if (parent !== window) parent.postMessage({ source: 'tendriller-passkey', type: 'loaded' }, '*');
})();`;

const STYLE = `:root{color-scheme:light dark}html,body{margin:0;padding:0;background:transparent;font:16px/1.3 system-ui,-apple-system,"Segoe UI",sans-serif}
button{box-sizing:border-box;width:100%;min-height:44px;padding:.55em 1em;border-radius:.5em;border:1px solid #2f5ec4;background:#2f5ec4;color:#fff;font:inherit;font-weight:600;cursor:pointer}
button:focus-visible{outline:3px solid #f0a020;outline-offset:2px}button:disabled{opacity:.6;cursor:progress}`;

/** Serve the broker document: no data, no requests, framed only by page origins. */
export function passkeyBroker(req: Request, env: Env): Response {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  const pageBase = (env.PAGE_BASE_DOMAIN || "").toLowerCase();
  if (!pageBase) return new Response("Passkey broker unavailable", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  // One page label under the page base domain (with any port on a loopback development host).
  const pageOrigin = `^https://[a-z0-9-]+\\.${escapeRegExp(pageBase)}(?::[0-9]{1,5})?$`;
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>Passkey</title><style nonce="${nonce}">${STYLE}</style></head>` +
    `<body><button id="passkey" type="button" hidden>Open with passkey</button>` +
    `<script nonce="${nonce}" data-page-origin="${pageOrigin.replace(/&/gu, "&amp;").replace(/"/gu, "&quot;")}">${SCRIPT}</script></body></html>`;
  return new Response(req.method === "HEAD" ? null : html, { headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains; preload",
    "X-Robots-Tag": "noindex, nofollow",
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors https://*.${pageBase}:*`,
  } });
}

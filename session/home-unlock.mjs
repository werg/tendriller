import { createEvidenceExchange, hydrateObservation } from './evidence-exchange.mjs';
import { requestHomeSharing } from './home-sharing.mjs';

// Home routing and explicit receive-bridge enrollment. No bearer credential travels
// through this transport: an admitted receiver verifies the pinned authority program and opens
// its exact encrypted capsule in the owner Worker.
export const HOME_UNLOCK_SOURCE = 'tendriller-home-unlock';
export const HOME_ADMIT_HASH_PREFIX = '#home-admit=';
export const HOME_ORIGIN_HASH_PREFIX = '#home-origin=';
export const HOME_ENROLL_HASH_PREFIX = '#home-enroll=';
const HOME_ORIGIN_SESSION_KEY = 'tendril:home-origin';
const HEX32 = /^[0-9a-f]{64}$/u;
const NONCE_RE = /^[0-9a-f]{32}$/u;
const groupId = value => value === 'default' || value === 'recovery' || HEX32.test(value ?? '');
const nonce = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

function normalizeHomeOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname);
    if (parsed.username || parsed.password || (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback))) return null;
    return parsed.origin;
  } catch { return null; }
}

/** Scrub enrollment metadata before waiting for a browser owner. Retired credential fragments are discarded. */
export function takeHomeUnlockFragment(targetWindow = globalThis) {
  const hash = targetWindow.location?.hash ?? '';
  if (!hash.startsWith(HOME_ENROLL_HASH_PREFIX) && !hash.startsWith('#home-unlock=')) return null;
  try { targetWindow.history.replaceState(null, '', targetWindow.location.pathname + targetWindow.location.search); } catch {}
  return hash.startsWith(HOME_ENROLL_HASH_PREFIX) ? hash : null;
}

export function peekHomeUnlockHint(targetWindow = globalThis) {
  const hash = targetWindow.location?.hash ?? '';
  return hash.startsWith(HOME_ORIGIN_HASH_PREFIX) || hash.startsWith(HOME_ENROLL_HASH_PREFIX) || Boolean(targetWindow.opener);
}

function resolveHomeOriginHint(targetWindow) {
  const hash = targetWindow.location?.hash ?? '';
  if (hash.startsWith(HOME_ORIGIN_HASH_PREFIX)) {
    let decoded;
    try { decoded = decodeURIComponent(hash.slice(HOME_ORIGIN_HASH_PREFIX.length)); } catch {}
    try { targetWindow.history?.replaceState?.(null, '', targetWindow.location.pathname + targetWindow.location.search); } catch {}
    const origin = normalizeHomeOrigin(decoded);
    if (origin) {
      try { targetWindow.sessionStorage?.setItem?.(HOME_ORIGIN_SESSION_KEY, origin); } catch {}
      return origin;
    }
  }
  try {
    const stored = normalizeHomeOrigin(targetWindow.sessionStorage?.getItem?.(HOME_ORIGIN_SESSION_KEY));
    if (stored) return stored;
  } catch {}
  return normalizeHomeOrigin(targetWindow.document?.referrer);
}

function encodePayload(value) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
    .replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}
function decodePayload(raw) {
  if (typeof raw !== 'string' || raw.length > 8192) return null;
  try {
    const encoded = raw.replace(/-/gu, '+').replace(/_/gu, '/') + '='.repeat((4 - raw.length % 4) % 4);
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0))));
  } catch { return null; }
}

/** Home opens child pages and asks their administrators to authorize an exact receive bridge. */
export function attachHomeUnlockResponder({ isAllowedOrigin, confirmOrigin, readNodes, targetWindow = globalThis } = {}) {
  let closed = false;
  const pending = new Set();
  function openPage(url) {
    if (closed) throw new Error('Home responder is closed.');
    const parsed = new URL(url);
    if (!normalizeHomeOrigin(parsed.href)) throw new Error('Expected a secure page origin.');
    const origin = normalizeHomeOrigin(targetWindow.location?.origin);
    if (origin && !parsed.hash) parsed.hash = HOME_ORIGIN_HASH_PREFIX + encodeURIComponent(origin);
    return targetWindow.open?.(parsed.href, '_blank');
  }
  async function handleBounceHash(hash = targetWindow.location?.hash ?? '') {
    if (!hash.startsWith(HOME_ADMIT_HASH_PREFIX)) return { handled: false };
    const request = decodePayload(hash.slice(HOME_ADMIT_HASH_PREFIX.length));
    if (!request || !HEX32.test(request.logId ?? '') || !NONCE_RE.test(request.nonce ?? '') || typeof request.returnUrl !== 'string') return { handled: true, reason: 'invalid_request' };
    let destination;
    try { destination = new URL(request.returnUrl); } catch { return { handled: true, reason: 'invalid_return_url' }; }
    if (!normalizeHomeOrigin(destination.href)) return { handled: true, reason: 'invalid_return_url' };
    const allowed = await isAllowedOrigin?.(destination.origin, request.logId) || await confirmOrigin?.({ origin: destination.origin, logId: request.logId, returnUrl: destination.href });
    if (!allowed) return { handled: true, reason: 'origin_denied' };
    const origin = normalizeHomeOrigin(targetWindow.location?.origin);
    if (!origin || closed) return { handled: true, reason: 'home_unavailable' };
    destination.hash = HOME_ORIGIN_HASH_PREFIX + encodeURIComponent(origin);
    return { handled: true, redirectUrl: destination.href };
  }
  async function enrollPage(url, options = {}) {
    if (closed) throw new Error('Home responder is closed.');
    if (Object.hasOwn(options, 'secret') || Object.hasOwn(options, 'custody')) throw new Error('Home bearer credentials are retired; prepare a receive bridge.');
    const { logId, id, source, sourceGroup, packet, timeoutMs = 25_000 } = options;
    if (![logId, id, source].every(value => HEX32.test(value ?? '')) || !groupId(sourceGroup) || packet?.certificate?.source !== source) throw new Error('An exact target, bridge ID, source group and verified source packet are required.');
    const parsed = new URL(url), homeOrigin = normalizeHomeOrigin(targetWindow.location?.origin);
    if (!normalizeHomeOrigin(parsed.href) || !homeOrigin) throw new Error('Expected secure Home and target origins.');
    const requestNonce = nonce();
    parsed.hash = HOME_ENROLL_HASH_PREFIX + encodePayload({ version: 2, logId, id, source, sourceGroup, nonce: requestNonce, homeOrigin });
    const child = options.child ?? targetWindow.open?.(parsed.href, '_blank');
    if (options.arrivalNonce && (!options.child || !NONCE_RE.test(options.arrivalNonce))) throw new Error('Invalid connection request.');
    if (options.child && !options.arrivalNonce) child.location.replace(parsed.href);
    if (!child) throw new Error('Allow pop-ups to enroll this page from your browser.');
    return new Promise((resolve, reject) => {
      const cas=createEvidenceExchange({post:payload=>child.postMessage({source:HOME_UNLOCK_SOURCE,logId,nonce:requestNonce,...payload},parsed.origin),readNodes});
      const cleanup = () => { cas.close(); clearTimeout(timer); pending.delete(cancel); targetWindow.removeEventListener?.('message', onMessage); };
      const cancel = () => { cleanup(); reject(new Error('Home enrollment cancelled.')); };
      const onMessage = event => {
        const data = event.data;
        if (closed || event.origin !== parsed.origin || event.source !== child || data?.source !== HOME_UNLOCK_SOURCE || data.logId !== logId || data.nonce !== requestNonce) return;
        if (cas.accept(data)) return;
        if (data.type === 'enroll-evidence-request') {
          child.postMessage({ source: HOME_UNLOCK_SOURCE, type: 'enroll-evidence', logId, nonce: requestNonce, bridge: { id, source, sourceGroup, packet } }, parsed.origin);
        } else if (data.type === 'enrolled' && data.bridgeId === id) {
          cleanup();
          resolve({ bridgeId: id, finish() {
            if (closed) throw new Error('Home responder is closed.');
            child.postMessage({ source: HOME_UNLOCK_SOURCE, type: 'enroll-ready', logId, nonce: requestNonce, bridgeId: id, homeSource: source }, parsed.origin);
          } });
        }
        else if (data.type === 'enroll-error') { cleanup(); reject(new Error(typeof data.reason === 'string' ? data.reason : 'Child page refused Home enrollment.')); }
      };
      const timer = setTimeout(() => { cleanup(); reject(new Error('Timed out waiting for the child page to confirm enrollment.')); }, timeoutMs);
      pending.add(cancel);
      targetWindow.addEventListener?.('message', onMessage);
      if (options.arrivalNonce) child.postMessage({source:HOME_UNLOCK_SOURCE, type:'enroll-start',
        arrivalNonce:options.arrivalNonce, fragment:parsed.hash, logId}, parsed.origin);
    });
  }
  return { openPage, enrollPage, handleBounceHash, close() { closed = true; for (const cancel of [...pending]) cancel(); } };
}

/** A routing hint only. The return still requires an authenticated bridge exchange. */
export function buildHomeBounceUrl({ homeUrl, logId, returnUrl }) {
  if (!HEX32.test(logId ?? '') || !normalizeHomeOrigin(homeUrl) || !normalizeHomeOrigin(returnUrl)) throw new Error('Home routing requires an exact log ID and secure origins.');
  const target = new URL(homeUrl);
  target.hash = HOME_ADMIT_HASH_PREFIX + encodePayload({ logId, nonce: nonce(), returnUrl: new URL(returnUrl).href });
  return target.href;
}

/** Enrollment prompts the target administrator. Opening an existing page only requests verified bridge data. */
export function attachChildHomeUnlock(session, targetWindow = globalThis, fragment = takeHomeUnlockFragment(targetWindow), {homeWindow = targetWindow.opener, expectedHomeOrigin, onConnected, onError} = {}) {
  if ((!fragment && !peekHomeUnlockHint(targetWindow)) || !session.extensions) return;
  let attempted = false, closed = false, unsubscribe, sharing, cancelEvidence, cancelReady, stopCas;
  const stop = () => { unsubscribe?.(); };
  const close = () => { closed = true; stop(); cancelEvidence?.(); cancelReady?.(); stopCas?.(); sharing?.close(); session.signal?.removeEventListener('abort', close); };
  const enrollment = fragment?.startsWith(HOME_ENROLL_HASH_PREFIX) ? decodePayload(fragment.slice(HOME_ENROLL_HASH_PREFIX.length)) : null;
  if (fragment?.startsWith(HOME_ENROLL_HASH_PREFIX) && !enrollment) return { close };
  const check = state => {
    if (attempted || closed || !state) return;
    if (enrollment && state.phase === 'admitted') {
      attempted = true; stop();
      const homeOrigin = normalizeHomeOrigin(enrollment.homeOrigin);
      const reply = (type, extra) => { try { homeWindow?.postMessage({ source: HOME_UNLOCK_SOURCE, type, logId: enrollment.logId, nonce: enrollment.nonce, ...extra }, homeOrigin); } catch {} };
      if (expectedHomeOrigin && homeOrigin !== expectedHomeOrigin) { onError?.(Error('The Home origin changed.')); return; }
      if (enrollment.version !== 2 || !homeOrigin || !homeWindow || ![enrollment.logId, enrollment.id, enrollment.source].every(value => HEX32.test(value ?? '')) ||
          !groupId(enrollment.sourceGroup) || !NONCE_RE.test(enrollment.nonce ?? '') || state.logId !== enrollment.logId || Object.hasOwn(enrollment, 'secret') || Object.hasOwn(enrollment, 'custody')) {
        reply('enroll-error', { reason: 'Invalid or retired Home enrollment request.' }); return;
      }
      if (!state.administrator) { reply('enroll-error', { reason: 'Administrator access on this browser is required to enroll a Home receive bridge.' }); return; }
      void (async () => {
        if (typeof targetWindow.confirm !== 'function' || !targetWindow.confirm(`Allow ${homeOrigin} to deliver this page’s keys to devices authorized by Home root ${enrollment.source}? Holders of Home’s selected access-group key can decrypt the shared keys; controller voting does not make decryption require a quorum. Continue only if this is your Home Tendril.`)) throw new Error('Home enrollment was not approved on this page.');
        // The target selects custody locally. The opener cannot request additional private groups.
        const groups = ['default'];
        for (const group of await session.extensions.call('groups.status', [])) {
          if (group.id === 'default' || !group.homeShareable) continue;
          if (targetWindow.confirm(`Also allow holders of the Home access key at ${homeOrigin} to read “${group.label}” and its shared history?`)) groups.push(group.id);
        }
        if (groups.length > 8) throw new Error('Choose up to seven additional groups per Home connection.');
        const cas=createEvidenceExchange({post:payload=>reply(payload.type,payload),readNodes:hashes=>session.extensions.call('admission.sharing.readNodes',[hashes])});
        const onCas=event=>{const data=event.data;if(!closed && event.source===homeWindow && event.origin===homeOrigin && data?.source===HOME_UNLOCK_SOURCE && data.logId===enrollment.logId && data.nonce===enrollment.nonce)cas.accept(data);};
        targetWindow.addEventListener('message',onCas);
        stopCas=()=>{targetWindow.removeEventListener('message',onCas);cas.close();stopCas=undefined;};
        const bridge = await new Promise((resolve, reject) => {
          const cleanup = () => { clearInterval(retry); clearTimeout(timer); cancelEvidence = undefined; targetWindow.removeEventListener('message', onEvidence); };
          const onEvidence = event => {
            const data = event.data;
            if (event.source !== homeWindow || event.origin !== homeOrigin || data?.source !== HOME_UNLOCK_SOURCE || data.type !== 'enroll-evidence' || data.logId !== enrollment.logId || data.nonce !== enrollment.nonce) return;
            const value = data.bridge;
            if (value?.id !== enrollment.id || value.source !== enrollment.source || value.sourceGroup !== enrollment.sourceGroup || value.packet?.certificate?.source !== enrollment.source) return;
            cleanup(); resolve({ id: enrollment.id, source: enrollment.source, sourceGroup: enrollment.sourceGroup, packet: value.packet });
          };
          const request = () => homeWindow.postMessage({ source: HOME_UNLOCK_SOURCE, type: 'enroll-evidence-request', logId: enrollment.logId, nonce: enrollment.nonce }, homeOrigin);
          const retry = setInterval(request, 1000), timer = setTimeout(() => { cleanup(); reject(new Error('Home bridge evidence timed out.')); }, 20_000);
          cancelEvidence = () => { cleanup(); reject(new Error('Home enrollment cancelled.')); };
          targetWindow.addEventListener('message', onEvidence); request();
        });
        if (closed) throw new Error('Home enrollment cancelled.');
        const result = await hydrateObservation(bridge.packet,{step:(packet,options)=>session.extensions.call('admission.sharing.verifyStep',[packet,options]),cancelVerification:token=>session.extensions.call('admission.sharing.cancelVerification',[token]),requestNodes:hashes=>cas.requestNodes(hashes),closed:()=>closed},()=>session.extensions.call('admission.sharing.enroll', [{ ...bridge, groups }]));
        stopCas?.();
        if (result?.bridgeId !== enrollment.id) throw new Error('Home bridge acknowledgement mismatch.');
        if (closed) return;
        // Home must durably activate its descriptor before this target asks for
        // native self-admission; otherwise the first bridge request would race it.
        const onReady = event => {
          const data = event.data;
          if (closed || event.source !== homeWindow || event.origin !== homeOrigin || data?.source !== HOME_UNLOCK_SOURCE ||
              data.type !== 'enroll-ready' || data.logId !== enrollment.logId || data.nonce !== enrollment.nonce ||
              data.bridgeId !== enrollment.id || data.homeSource !== enrollment.source) return;
          cancelReady?.();
          if (onConnected) { onConnected(); return; }
          sharing = requestHomeSharing(session, homeOrigin, { targetWindow, homeWindow: homeWindow });
          void sharing.ready.catch(error => { if (!closed) onError?.(error); });
        };
        cancelReady = () => { targetWindow.removeEventListener('message', onReady); cancelReady = undefined; };
        targetWindow.addEventListener('message', onReady);
        reply('enrolled', { bridgeId: result.bridgeId });
      })().catch(error => { stopCas?.(); if (!closed) { reply('enroll-error', { reason:error.message }); onError?.(error); } });
      return;
    }
    if (enrollment || !['waiting-admission', 'admitted', 'removed'].includes(state.phase)) return;
    const homeOrigin = resolveHomeOriginHint(targetWindow);
    if (!homeOrigin || !homeWindow) return;
    attempted = true; stop();
    sharing = requestHomeSharing(session, homeOrigin, { targetWindow, homeWindow: homeWindow });
    void sharing.ready.catch(error => { if (!closed) onError?.(error); });
  };
  unsubscribe = session.extensions.subscribe(message => { if (message.topic === 'admission') check(message.state); });
  session.signal?.addEventListener('abort', close, { once: true });
  void session.extensions.call('admission.state', []).then(check).catch(() => {});
  return { close };
}

// Browser page forks on the page log (session/log-forks.mjs). The source page's tab asks the host
// for a new page, opens it in a pop-up, and relays between the two pages' Workers: the target's
// Worker sends its device keys, the source's Worker seals what it can copy to them, and the
// target's Worker opens it and creates the copy's log with it. The tabs relay only public keys
// and the sealed copy.
import { bytesToHex } from '@chronolog/peer-session';
import { assertValid } from '../contract/index.mjs';
import { openForkSeed } from './log-forks.mjs';

const PROTOCOL = 'tendriller/page-fork/v2';
const HEX = /^[0-9a-f]{64}$/u;
const requestId = value => typeof value === 'string' && /^[A-Za-z0-9-]{8,96}$/u.test(value);
const failure = (code, message = code) => Object.assign(Error(message), { code });
const channelName = (applicationId, id) => `${PROTOCOL}:${applicationId}:${id}`;

function handoffOf(configuration) {
  const value = configuration?.forkHandoff;
  if (!value) return null;
  if (!requestId(value.requestId) || !HEX.test(value.parentLogId ?? '') || !['closed', 'open'].includes(value.mode) ||
      typeof value.label !== 'string' || value.label.length > 100 || !['clean', 'state', 'follow'].includes(value.starter) ||
      new URL(value.sourceOrigin).origin !== value.sourceOrigin) throw failure('PAGE_FORK_HANDOFF_INVALID');
  return value;
}

/** The target page's tab relays the copy between the source tab and its own Worker; called by openBrowserOwner. */
export function openForkHandoffReceiver(configuration) {
  const handoff = handoffOf(configuration);
  if (!handoff || !globalThis.window?.opener) return null;
  const source = window.opener, targetOrigin = window.location.origin;
  const channel = new BroadcastChannel(channelName(configuration.applicationId, handoff.requestId));
  const identity = { protocol: PROTOCOL, requestId: handoff.requestId, applicationId: configuration.applicationId };
  const receive = event => {
    if (event.source !== source || event.origin !== handoff.sourceOrigin || event.data?.protocol !== PROTOCOL ||
        event.data.requestId !== handoff.requestId || event.data.applicationId !== configuration.applicationId) return;
    if (event.data.type === 'package') channel.postMessage(event.data);
  };
  window.addEventListener('message', receive);
  channel.onmessage = ({ data }) => {
    if (data?.type === 'keys') source.postMessage({ ...data, ...identity, targetOrigin }, handoff.sourceOrigin);
  };
  return {
    complete({ logId }) { source.postMessage({ ...identity, type: 'ready', logId, parentLogId: handoff.parentLogId, page_url: configuration.page_url }, handoff.sourceOrigin); },
    close() { window.removeEventListener('message', receive); channel.close(); },
  };
}

/**
 * The target page's Worker: send this device's keys to the source page and open the copy it
 * seals to them (`openLogPage`'s `forkSeed`). `identity` is this device's log identity.
 */
export async function receiveForkSeed({ configuration, identity, signal, timeoutMs = 110_000 }) {
  const handoff = handoffOf(configuration);
  if (!handoff) throw failure('PAGE_FORK_HANDOFF_INVALID');
  if (configuration.forkReceiverPresent !== true) throw failure('PAGE_FORK_SOURCE_REQUIRED', 'Return to the source page’s Forks panel and retry this copy. Keep that page open until the copy is ready.');
  const channel = new BroadcastChannel(channelName(configuration.applicationId, handoff.requestId));
  const keys = { protocol: PROTOCOL, type: 'keys', requestId: handoff.requestId, applicationId: configuration.applicationId,
    publicKey: identity.publicKeyHex, wrapKey: bytesToHex(identity.wrapPublicKey), parentLogId: handoff.parentLogId };
  try {
    return await new Promise((resolve, reject) => {
      let opening = false, settled = false;
      const finish = (error, seed) => {
        if (settled) return; settled = true; clearTimeout(deadline); signal?.removeEventListener('abort', aborted);
        if (error) reject(error); else resolve(seed);
      };
      const aborted = () => finish(signal.reason ?? failure('PAGE_FORK_CANCELLED'));
      const deadline = setTimeout(() => finish(failure('PAGE_FORK_SOURCE_REQUIRED', 'The source page did not send the copy. Return there and retry this same copy.')), timeoutMs);
      channel.onmessage = async ({ data }) => {
        if (opening || data?.protocol !== PROTOCOL || data.type !== 'package' || data.requestId !== handoff.requestId || data.applicationId !== configuration.applicationId) return;
        opening = true;
        try {
          const seed = await openForkSeed(data.sealed, identity, `${handoff.requestId}/${identity.publicKeyHex}`);
          const expectedStarter = handoff.starter === 'follow' ? 'state' : handoff.starter;
          if (seed.parentLogId !== handoff.parentLogId || seed.starter !== expectedStarter) throw failure('PAGE_FORK_IDENTITY_MISMATCH', 'The copy does not match this page’s request.');
          finish(null, seed);
        } catch (error) { finish(error); }
      };
      signal?.addEventListener('abort', aborted, { once: true });
      // One send suffices: this tab's receiver (openForkHandoffReceiver) listens on the channel
      // before its Worker starts, and the source tab listens before it navigates the pop-up here.
      if (signal?.aborted) aborted(); else channel.postMessage(keys);
    });
  } finally { channel.close(); }
}

/** The source page's fork provider: the host allocates the new page, and the pop-up receives the sealed copy. */
export function createBrowserPageForkProvider({ session, configuration, fetch: fetcher = globalThis.fetch, openWindow = (...args) => window.open(...args) }) {
  const configured = new URL(configuration.page_url);
  const hostedPageId = window.tendril?.identity?.page ?? window.__TENDRIL__?.id ?? null;
  const authorizedOrigin = configured.origin === window.location.origin
    || Boolean(configuration?.pageId && hostedPageId === configuration.pageId);
  if (!authorizedOrigin) throw failure('PAGE_FORK_HOST_MISMATCH');
  const link = /^\/s\/([A-Za-z0-9_-]+)\//u.exec(window.location.pathname);
  const base = new URL(link ? `/s/${link[1]}/_tendril/` : '/_tendril/', window.location.origin);
  return async request => {
    assertValid('pageForkRequest', request);
    const popup = openWindow('about:blank', `tendriller-fork-${request.requestId}`);
    if (!popup) throw failure('PAGE_FORK_POPUP_BLOCKED', 'Allow this page to open the new copy in another tab, then retry.');
    let allocated;
    try {
      const { publicWrite: _publicWrite, ...allocateRequest } = request;
      const response = await fetcher(new URL('forks', base), { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(allocateRequest) });
      allocated = await response.json();
      if (!response.ok) throw failure(allocated.error?.code ?? 'PAGE_FORK_ALLOCATION_FAILED', allocated.error?.message ?? 'The host could not allocate the copy.');
      assertValid('pageForkAllocation', allocated);
      if (allocated.forkHandoff?.requestId !== request.requestId || !HEX.test(allocated.application?.id ?? '')) throw failure('PAGE_FORK_HANDOFF_INVALID');
    } catch (error) {
      popup.close();
      throw error;
    }
    const targetOrigin = new URL(allocated.page_url).origin;
    const expected = { protocol: PROTOCOL, requestId: request.requestId, applicationId: allocated.application.id };
    return new Promise((resolve, reject) => {
      let settled = false, preparing = null;
      const finish = (error, value) => {
        if (settled) return; settled = true; clearTimeout(deadline); window.removeEventListener('message', receive); error ? reject(error) : resolve(value);
      };
      const receive = async event => {
        const data = event.data;
        if (event.source !== popup || event.origin !== targetOrigin || data?.protocol !== PROTOCOL ||
            data.requestId !== request.requestId || data.applicationId !== allocated.application.id) return;
        try {
          if (data.type === 'keys') {
            if (data.parentLogId !== allocated.forkHandoff.parentLogId) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
            preparing ??= session.extensions.call('page.branch.prepare', [{ requestId: request.requestId, publicKey: data.publicKey,
              wrapKey: data.wrapKey, starter: request.starter, mode: request.mode, ...(request.publicWrite === true ? { publicWrite: true } : {}),
              ...(request.publicRead === true ? { publicRead: true } : {}),
              ...(request.transitory === true ? { cleanWindows: true } : {}),
              ...(request.transitory === true || request.style || request.description ? {
                desktopMeta: {
                  name: request.name,
                  ...(request.description ? { description: request.description } : {}),
                  ...(request.style ? { style: request.style } : {}),
                },
              } : {}) }], { timeoutMs: 120_000 });
            let prepared;
            try { prepared = await preparing; }
            catch (error) {
              // Nothing was sent: the panel may offer another kind of copy
              if (error && typeof error === 'object') error.canStartAnotherCopy = ['PAGE_FORK_RESOURCES_UNPORTED', 'PAGE_FORK_TOO_LARGE'].includes(error.code);
              throw error;
            }
            if (!settled) popup.postMessage({ ...expected, type: 'package', sealed: prepared.sealed }, targetOrigin);
          } else if (data.type === 'ready') {
            if (data.parentLogId !== allocated.forkHandoff.parentLogId || !HEX.test(data.logId ?? '')) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
            finish(null, {
              page_url: allocated.page_url,
              ...(allocated.bare_url ? { bare_url: allocated.bare_url } : {}),
              ...(allocated.invite_url ? { invite_url: allocated.invite_url } : {}),
              ...(allocated.visibility ? { visibility: allocated.visibility } : {}),
              logId: data.logId,
              notice: { status: 'not-requested' },
            });
          }
        } catch (error) { finish(error); }
      };
      const deadline = setTimeout(() => finish(failure('PAGE_FORK_TRANSFER_INCOMPLETE', 'Keep both pages open and retry this same copy. The new page was kept.')), 120_000);
      window.addEventListener('message', receive);
      popup.location.href = allocated.visibility === 'closed'
        ? allocated.page_url
        : (allocated.open_url ?? allocated.bare_url ?? allocated.page_url);
    });
  };
}

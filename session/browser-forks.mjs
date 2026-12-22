// Browser page forks on the page log (session/log-forks.mjs). The source page's tab asks the host
// for a new page, opens it in a pop-up, and relays between the two pages' Workers: the target's
// Worker sends its device keys, the source's Worker seals what it can copy to them, and the
// target's Worker opens it and creates the copy's log with it. The tabs relay only public keys
// and the sealed copy.
import { assertValid } from '../contract/index.mjs';

/** @typedef {import('../contract/index.mjs').WireContracts} WireContracts */
/**
 * What the forks panel asks for: the host's own request (`pageForkRequest`), and how this device copies.
 * @typedef {WireContracts['pageForkRequest'] & {
 *   readonly cleanWindows?: boolean,
 *   readonly carryPrivateState?: boolean,
 * }} BrowserForkRequest
 */
/**
 * What the page's `configuration.json` says about the page and, on a new copy, the handoff it waits for.
 * @typedef {object} BrowserForkConfiguration
 * @property {string} applicationId
 * @property {string} page_url
 * @property {string} [pageId]
 * @property {number | null} [expiresAt] An ephemeral page's deletion time (its current lifetime: GET `_tendril/lifecycle`).
 * @property {WireContracts['pageForkHandoff']} [forkHandoff]
 * @property {boolean} [forkReceiverPresent]
 */
/**
 * @typedef {object} BrowserForkResult
 * @property {string} page_url
 * @property {string} [bare_url]
 * @property {string} [invite_url]
 * @property {'open' | 'closed'} [visibility]
 * @property {string} logId
 * @property {{ readonly status: 'not-requested' }} notice
 */
/** @typedef {{ complete(info: { readonly logId: string }): void, close(): void }} ForkHandoffReceiver */

const PROTOCOL = 'tendriller/page-fork/v2';
const HEX = /^[0-9a-f]{64}$/u;
const requestId = (/** @type {unknown} */ value) => typeof value === 'string' && /^[A-Za-z0-9-]{8,96}$/u.test(value);
const failure = (/** @type {string} */ code, message = code) => Object.assign(Error(message), { code });
const channelName = (/** @type {string} */ applicationId, /** @type {string} */ id) => `${PROTOCOL}:${applicationId}:${id}`;

/** @param {Partial<BrowserForkConfiguration> | null | undefined} configuration */
function handoffOf(configuration) {
  const value = configuration?.forkHandoff;
  if (!value) return null;
  if (!requestId(value.requestId) || !HEX.test(value.parentLogId ?? '') || !['closed', 'open'].includes(value.mode) ||
      typeof value.label !== 'string' || value.label.length > 100 || !['clean', 'state', 'follow'].includes(value.starter) ||
      new URL(value.sourceOrigin).origin !== value.sourceOrigin) throw failure('PAGE_FORK_HANDOFF_INVALID');
  return value;
}

/**
 * The target page's tab relays the copy between the source tab and its own Worker; called by openBrowserOwner.
 * @param {Partial<BrowserForkConfiguration> | null} [configuration]
 * @returns {ForkHandoffReceiver | null}
 */
export function openForkHandoffReceiver(configuration) {
  const handoff = handoffOf(configuration);
  if (!configuration || !handoff || !globalThis.window?.opener) return null;
  const source = /** @type {Window} */ (window.opener), targetOrigin = window.location.origin;
  const channel = new BroadcastChannel(channelName(/** @type {string} */ (configuration.applicationId), handoff.requestId));
  const identity = { protocol: PROTOCOL, requestId: handoff.requestId, applicationId: configuration.applicationId };
  const receive = (/** @type {MessageEvent} */ event) => {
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
 * The source page's fork provider: the host allocates the new page, and the pop-up receives the sealed copy.
 * @param {{
 *   readonly session: Pick<import('./page-session.mjs').PageSession, 'extensions'>,
 *   readonly configuration: BrowserForkConfiguration,
 *   readonly fetch?: typeof fetch,
 *   readonly openWindow?: (url: string, target: string) => Window | null,
 * }} options
 * @returns {(request: BrowserForkRequest) => Promise<BrowserForkResult>}
 */
export function createBrowserPageForkProvider({ session, configuration, fetch: fetcher = globalThis.fetch, openWindow = (...args) => window.open(...args) }) {
  const configured = new URL(configuration.page_url);
  const hostedPageId = window.tendril?.identity?.page ?? window.__TENDRIL__?.id ?? null;
  const authorizedOrigin = configured.origin === window.location.origin
    || Boolean(configuration?.pageId && hostedPageId === configuration.pageId);
  if (!authorizedOrigin) throw failure('PAGE_FORK_HOST_MISMATCH');
  const link = /^\/s\/([A-Za-z0-9_-]+)\//u.exec(window.location.pathname);
  const base = new URL(link ? `/s/${link[1]}/_tendril/` : '/_tendril/', window.location.origin);
  return async request => {
    const { publicWrite: _publicWrite, carryPrivateState: _carryPrivateState, cleanWindows: _cleanWindows, ...allocateRequest } = request;
    assertValid('pageForkRequest', allocateRequest);
    const popup = openWindow('about:blank', `tendriller-fork-${request.requestId}`);
    if (!popup) throw failure('PAGE_FORK_POPUP_BLOCKED', 'Allow this page to open the new copy in another tab, then retry.');
    /** @type {WireContracts['pageForkAllocation']} */
    let allocated;
    /** @type {WireContracts['pageForkHandoff'] | undefined} */
    let handoff;
    try {
      const response = await fetcher(new URL('forks', base), { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(allocateRequest) });
      const answer = await response.json();
      if (!response.ok) throw failure(answer.error?.code ?? 'PAGE_FORK_ALLOCATION_FAILED', answer.error?.message ?? 'The host could not allocate the copy.');
      allocated = assertValid('pageForkAllocation', answer);
      handoff = allocated.forkHandoff;
      if (handoff?.requestId !== request.requestId || !HEX.test(allocated.application?.id ?? '')) throw failure('PAGE_FORK_HANDOFF_INVALID');
    } catch (error) {
      popup.close();
      throw error;
    }
    const targetOrigin = new URL(allocated.page_url).origin;
    const expected = { protocol: PROTOCOL, requestId: request.requestId, applicationId: allocated.application.id };
    return new Promise((resolve, reject) => {
      let settled = false, /** @type {Promise<{ readonly sealed: unknown }> | null} */ preparing = null;
      /** @param {unknown} error @param {BrowserForkResult} [value] */
      const finish = (error, value) => {
        if (settled) return; settled = true; clearTimeout(deadline); window.removeEventListener('message', receive); error ? reject(error) : resolve(/** @type {BrowserForkResult} */ (value));
      };
      const receive = async (/** @type {MessageEvent} */ event) => {
        const data = event.data;
        if (event.source !== popup || event.origin !== targetOrigin || data?.protocol !== PROTOCOL ||
            data.requestId !== request.requestId || data.applicationId !== allocated.application.id) return;
        try {
          if (data.type === 'keys') {
            if (data.parentLogId !== handoff?.parentLogId) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
            preparing ??= /** @type {Promise<{ readonly sealed: unknown }>} */ (session.extensions.call('page.branch.prepare', [{ requestId: request.requestId, publicKey: data.publicKey,
              wrapKey: data.wrapKey, starter: request.starter, mode: request.mode, ...(request.publicWrite === true ? { publicWrite: true } : {}),
              ...(request.publicRead === true ? { publicRead: true } : {}),
              ...(request.transitory === true || request.cleanWindows === true ? { cleanWindows: true } : {}),
              ...(request.carryPrivateState === true ? { carryPrivateState: true } : {}),
              ...(request.transitory === true || request.style || request.description ? {
                desktopMeta: {
                  name: request.name,
                  ...(request.description ? { description: request.description } : {}),
                  ...(request.style ? { style: request.style } : {}),
                },
              } : {}) }]));
            let prepared;
            try { prepared = await preparing; }
            catch (error) {
              // Nothing was sent: the panel may offer another kind of copy
              if (error && typeof error === 'object') Object.assign(error, { canStartAnotherCopy: ['PAGE_FORK_RESOURCES_UNPORTED', 'PAGE_FORK_TOO_LARGE'].includes(String(/** @type {{ readonly code?: unknown }} */ (error).code)) });
              throw error;
            }
            if (!settled) popup.postMessage({ ...expected, type: 'package', sealed: prepared.sealed }, targetOrigin);
          } else if (data.type === 'ready') {
            if (data.parentLogId !== handoff?.parentLogId || !HEX.test(data.logId ?? '')) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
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

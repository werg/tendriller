// Browser page forks on the page log (session/log-forks.ts). The source page's tab asks the host
// for a new page, opens it in a pop-up, and relays between the two pages' Workers: the target's
// Worker sends its device keys, the source's Worker seals what it can copy to them, and the
// target's Worker opens it and creates the copy's log with it. The tabs relay only public keys
// and the sealed copy.
import { assertValid } from '../contract/index.ts';
import type { WireContracts } from '../contract/wire.d.mts';
import type { PageSession } from './page-session.ts';

export type { WireContracts };

/** What the forks panel asks for: the host's own request (`pageForkRequest`), and how this device copies. */
export type BrowserForkRequest = WireContracts['pageForkRequest'] & {
  readonly cleanWindows?: boolean;
  readonly carryPrivateState?: boolean;
};

/** What the page's `configuration.json` says about the page and, on a new copy, the handoff it waits for. */
export interface BrowserForkConfiguration {
  applicationId: string;
  page_url: string;
  pageId?: string;
  /** An ephemeral page's deletion time (its current lifetime: GET `_tendril/lifecycle`). */
  expiresAt?: number | null;
  forkHandoff?: WireContracts['pageForkHandoff'];
  forkReceiverPresent?: boolean;
}

export interface BrowserForkResult {
  page_url: string;
  bare_url?: string;
  invite_url?: string;
  visibility?: 'open' | 'closed';
  logId: string;
  notice: { readonly status: 'not-requested' };
}

export interface ForkHandoffReceiver {
  complete(info: { readonly logId: string }): void;
  /** This page could not be opened: the source page stops waiting and says why. */
  fail(error: unknown): void;
  close(): void;
}

interface ForkProviderOptions {
  readonly session: Pick<PageSession, 'extensions'>;
  readonly configuration: BrowserForkConfiguration;
  readonly fetch?: typeof fetch;
  readonly openWindow?: (url: string, target: string) => Window | null;
}

type HostedWindow = Window & {
  readonly __TENDRIL__?: { readonly id?: string | null };
  readonly tendril?: { readonly identity?: { readonly page?: string | null } };
};

const PROTOCOL = 'tendriller/page-fork/v2';
const HEX = /^[0-9a-f]{64}$/u;
const requestId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9-]{8,96}$/u.test(value);
const failure = (code: string, message = code): Error & { code: string } => Object.assign(Error(message), { code });
/** What the other tab is told about an error, which it cannot receive itself. */
const errorNotice = (error: unknown, code: string, message: string): { type: 'error'; code: string; message: string } => {
  const given = error as { code?: unknown; message?: unknown } | null | undefined;
  return {
    type: 'error',
    code: typeof given?.code === 'string' && given.code ? given.code : code,
    message: typeof given?.message === 'string' && given.message ? given.message : message,
  };
};
const channelName = (applicationId: string, id: string): string => `${PROTOCOL}:${applicationId}:${id}`;

function handoffOf(configuration: Partial<BrowserForkConfiguration> | null | undefined): WireContracts['pageForkHandoff'] | null {
  const value = configuration?.forkHandoff;
  if (!value) return null;
  if (
    !requestId(value.requestId) ||
    !HEX.test(value.parentLogId ?? '') ||
    !['closed', 'open'].includes(value.mode) ||
    typeof value.label !== 'string' ||
    value.label.length > 100 ||
    !['clean', 'state', 'follow'].includes(value.starter) ||
    new URL(value.sourceOrigin).origin !== value.sourceOrigin
  ) {
    throw failure('PAGE_FORK_HANDOFF_INVALID');
  }
  return value;
}

/**
 * The target page's tab relays the copy between the source tab and its own Worker; called by openBrowserOwner.
 */
export function openForkHandoffReceiver(configuration?: Partial<BrowserForkConfiguration> | null): ForkHandoffReceiver | null {
  const handoff = handoffOf(configuration);
  if (!configuration || !handoff || !globalThis.window?.opener) return null;
  const source = window.opener as Window;
  const targetOrigin = window.location.origin;
  const channel = new BroadcastChannel(channelName(configuration.applicationId as string, handoff.requestId));
  const identity = { protocol: PROTOCOL, requestId: handoff.requestId, applicationId: configuration.applicationId };
  const receive = (event: MessageEvent): void => {
    if (
      event.source !== source ||
      event.origin !== handoff.sourceOrigin ||
      event.data?.protocol !== PROTOCOL ||
      event.data.requestId !== handoff.requestId ||
      event.data.applicationId !== configuration.applicationId
    ) {
      return;
    }
    if (event.data.type === 'package' || event.data.type === 'error') channel.postMessage(event.data);
  };
  window.addEventListener('message', receive);
  channel.onmessage = ({ data }) => {
    if (data?.type === 'keys') source.postMessage({ ...data, ...identity, targetOrigin }, handoff.sourceOrigin);
  };
  return {
    complete({ logId }) {
      source.postMessage(
        { ...identity, type: 'ready', logId, parentLogId: handoff.parentLogId, page_url: configuration.page_url },
        handoff.sourceOrigin,
      );
    },
    fail(error) {
      source.postMessage({ ...errorNotice(error, 'PAGE_FORK_OPEN_FAILED', 'The new page could not open the copy.'), ...identity }, handoff.sourceOrigin);
    },
    close() {
      window.removeEventListener('message', receive);
      channel.close();
    },
  };
}

/**
 * The source page's fork provider: the host allocates the new page, and the pop-up receives the sealed copy.
 */
export function createBrowserPageForkProvider({
  session,
  configuration,
  fetch: fetcher = globalThis.fetch,
  openWindow = (...args) => window.open(...args),
}: ForkProviderOptions): (request: BrowserForkRequest) => Promise<BrowserForkResult> {
  const configured = new URL(configuration.page_url);
  const hostedWindow = window as HostedWindow;
  const hostedPageId = hostedWindow.tendril?.identity?.page ?? hostedWindow.__TENDRIL__?.id ?? null;
  const authorizedOrigin = configured.origin === window.location.origin
    || Boolean(configuration?.pageId && hostedPageId === configuration.pageId);
  if (!authorizedOrigin) throw failure('PAGE_FORK_HOST_MISMATCH');
  const link = /^\/s\/([A-Za-z0-9_-]+)\//u.exec(window.location.pathname);
  const base = new URL(link ? `/s/${link[1]}/_tendril/` : '/_tendril/', window.location.origin);
  return async (request: BrowserForkRequest): Promise<BrowserForkResult> => {
    const { publicWrite: _publicWrite, carryPrivateState: _carryPrivateState, cleanWindows: _cleanWindows, ...allocateRequest } = request;
    assertValid('pageForkRequest', allocateRequest);
    const popup = openWindow('about:blank', `tendriller-fork-${request.requestId}`);
    if (!popup) throw failure('PAGE_FORK_POPUP_BLOCKED', 'Allow this page to open the new copy in another tab, then retry.');
    let allocated: WireContracts['pageForkAllocation'];
    let handoff: WireContracts['pageForkHandoff'] | undefined;
    try {
      const response = await fetcher(new URL('forks', base), {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(allocateRequest),
      });
      const answer = (await response.json()) as { readonly error?: { readonly code?: string; readonly message?: string } };
      if (!response.ok) {
        throw failure(answer.error?.code ?? 'PAGE_FORK_ALLOCATION_FAILED', answer.error?.message ?? 'The host could not allocate the copy.');
      }
      allocated = assertValid('pageForkAllocation', answer) as WireContracts['pageForkAllocation'];
      handoff = allocated.forkHandoff;
      if (handoff?.requestId !== request.requestId || !HEX.test(allocated.application?.id ?? '')) {
        throw failure('PAGE_FORK_HANDOFF_INVALID');
      }
    } catch (error) {
      popup.close();
      throw error;
    }
    const targetOrigin = new URL(allocated.page_url).origin;
    const roomUrl = allocated.visibility === 'closed'
      ? (allocated.invite_url ?? allocated.page_url)
      : (allocated.bare_url ?? allocated.page_url);
    const expected = { protocol: PROTOCOL, requestId: request.requestId, applicationId: allocated.application.id };
    const attachRoomUrl = (error: unknown): unknown => {
      if (error && typeof error === 'object') Object.assign(error, { roomUrl });
      return error;
    };
    return new Promise<BrowserForkResult>((resolve, reject) => {
      let settled = false;
      let preparing: Promise<{ readonly sealed: unknown }> | null = null;
      const closedCheck = setInterval(() => {
        try {
          if (popup.closed) {
            finish(failure('PAGE_FORK_TAB_CLOSED', 'The new Shared VM tab closed before setup finished. Keep it open and retry.'));
          }
        } catch { /* cross-origin probe failed; ignore */ }
      }, 1_000);
      const finish = (error: unknown, value?: BrowserForkResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        clearInterval(closedCheck);
        window.removeEventListener('message', receive);
        if (error) reject(attachRoomUrl(error));
        else resolve(value as BrowserForkResult);
      };
      const notifyPopupError = (error: unknown): void => {
        const notice = errorNotice(error, 'PAGE_FORK_PREPARE_FAILED', 'The source page could not prepare the copy.');
        try { popup.postMessage({ ...expected, ...notice }, targetOrigin); } catch { /* popup gone */ }
      };
      const receive = async (event: MessageEvent): Promise<void> => {
        const data = event.data;
        if (
          event.source !== popup ||
          event.origin !== targetOrigin ||
          data?.protocol !== PROTOCOL ||
          data.requestId !== request.requestId ||
          data.applicationId !== allocated.application.id
        ) {
          return;
        }
        if (data.type === 'error') {
          const { code, message } = errorNotice(data, 'PAGE_FORK_OPEN_FAILED', 'The new page could not open the copy.');
          finish(failure(code, message));
          return;
        }
        try {
          if (data.type === 'keys') {
            if (data.parentLogId !== handoff?.parentLogId) throw failure('PAGE_FORK_IDENTITY_MISMATCH');
            preparing ??= session.extensions.call('page.branch.prepare', [{
              requestId: request.requestId,
              publicKey: data.publicKey,
              wrapKey: data.wrapKey,
              starter: request.starter,
              mode: request.mode,
              ...(request.publicWrite === true ? { publicWrite: true } : {}),
              ...(request.publicRead === true ? { publicRead: true } : {}),
              ...(request.transitory === true || request.cleanWindows === true ? { cleanWindows: true } : {}),
              ...(request.carryPrivateState === true ? { carryPrivateState: true } : {}),
              ...(request.transitory === true || request.style || request.description ? {
                desktopMeta: {
                  name: request.name,
                  ...(request.description ? { description: request.description } : {}),
                  ...(request.style ? { style: request.style } : {}),
                },
              } : {}),
            }]) as Promise<{ readonly sealed: unknown }>;
            let prepared: { readonly sealed: unknown };
            try {
              prepared = await preparing;
            } catch (error) {
              // Nothing was sent: the panel may offer another kind of copy
              if (error && typeof error === 'object') {
                Object.assign(error, {
                  canStartAnotherCopy: ['PAGE_FORK_RESOURCES_UNPORTED', 'PAGE_FORK_TOO_LARGE'].includes(
                    String((error as { readonly code?: unknown }).code),
                  ),
                });
              }
              throw error;
            }
            if (!settled) popup.postMessage({ ...expected, type: 'package', sealed: prepared.sealed }, targetOrigin);
          } else if (data.type === 'ready') {
            if (data.parentLogId !== handoff?.parentLogId || !HEX.test(data.logId ?? '')) {
              throw failure('PAGE_FORK_IDENTITY_MISMATCH');
            }
            finish(null, {
              page_url: allocated.page_url,
              ...(allocated.bare_url ? { bare_url: allocated.bare_url } : {}),
              ...(allocated.invite_url ? { invite_url: allocated.invite_url } : {}),
              ...(allocated.visibility ? { visibility: allocated.visibility } : {}),
              logId: data.logId,
              notice: { status: 'not-requested' },
            });
          }
        } catch (error) {
          notifyPopupError(error);
          finish(error);
        }
      };
      const deadline = setTimeout(
        () => finish(failure('PAGE_FORK_TRANSFER_INCOMPLETE', 'Keep both pages open and retry this same copy. The new page was kept.')),
        120_000,
      );
      window.addEventListener('message', receive);
      popup.location.href = allocated.visibility === 'closed'
        ? allocated.page_url
        : (allocated.open_url ?? allocated.bare_url ?? allocated.page_url);
    });
  };
}

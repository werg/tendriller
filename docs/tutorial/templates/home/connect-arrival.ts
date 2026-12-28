import { branded } from '@tendriller/kit/helpers/brand';
import { answerHomeLink, type HomeLinkRequest } from '@tendriller/core/home-link';
import type { AdmissionState } from '@tendriller/core/log-admission';
import { adoptDesign, el } from '@tendriller/kit/ui/design';
import { observeAdmission, waitingApprovalWords } from '@tendriller/kit/connection';
import { accountGet } from './account-api.ts';
import { openHome, type HomeSession, type OpenHome } from './home-session.ts';

interface AccessTargetItem {
  title: string;
  url: string;
  logId: string;
}

function errorMessageOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const msg = (error as { message?: unknown }).message;
  return typeof msg === 'string' ? msg : undefined;
}

/** Home's admission on this device once it is known (the first state past opening). */
function admission(session: HomeSession): Promise<AdmissionState> {
  return new Promise((resolve, reject) => {
    let stop: (() => void) | undefined;
    stop = observeAdmission(session, state => {
      if (!state?.phase) return;
      queueMicrotask(() => stop?.());
      resolve(state);
    }, reject);
  });
}

/**
 * Open Home itself on this device if it is new here: with the account's recovery copy at once,
 * else with the owner's passkey or recovery code. Returns when this device holds Home's keys.
 */
async function holdHome(
  session: HomeSession,
  configuration: OpenHome['configuration'],
  status: HTMLElement,
): Promise<void> {
  let state = await admission(session);
  if (state.phase === 'waiting-approval') {
    const { title, detail } = waitingApprovalWords(state.approval);
    throw Error(`${title}. ${detail}`);
  }
  if (state.phase === 'admitted' && !state.waitingForKeys) return;
  status.textContent = 'Opening your Home on this device…';
  try {
    // Fast path for hosted Home recovery: skip both `GET /recovery-backup` and dynamically loading
    // `kit-home-recovery.mjs` (passkey/code dialog UI). Falls back to the full dialog whenever
    // hosted backup is absent or unavailable.
    await session.extensions?.call('homeRecovery.openHosted', [true]);
    state = (await session.extensions?.call('admission.state', [])) as AdmissionState;
    if (!state.waitingForKeys) return;
  } catch { /* Fall through to the full Home recovery dialog. */ }
  const { openHomeRecoveryDialog } = await import('@tendriller/kit/helpers/home-recovery');
  const opened = await openHomeRecoveryDialog({ mode: 'inbox', configuration, session, logId: state.logId });
  if (opened === false) throw Error('Open your Home on this device to continue.');
  state = (await session.extensions?.call('admission.state', [])) as AdmissionState;
  if (state.waitingForKeys) throw Error('Home is still opening on this device. Try again in a moment.');
}

/**
 * Keep the connected page in Home's list, and say "You can close this window" only once the host
 * holds it: a write still waiting on this device would stay behind with the closed window until
 * Home opens here again.
 */
export async function saveHomeConnection(
  session: HomeSession,
  request: HomeLinkRequest,
  item: AccessTargetItem,
  status: HTMLElement,
): Promise<void> {
  status.textContent = 'Saving the connection in your Home…';
  const bookmark = await session.command('connectLink', {
    id: request.pageId,
    title: item.title,
    url: item.url,
    origin: request.origin,
    logId: item.logId,
  });
  const result = await bookmark.materialized();
  if (result?.outcome && result.outcome !== 'accepted') {
    throw Error(result.rejectionCode || 'Home could not save the connected page.');
  }
  // Hand it to the host now; it becomes final once Home's devices anchor it, window closed or not
  await session.sync?.();
  status.textContent = 'Connected to Home. You can close this window.';
}

/**
 * A page opened Home in a pop-up to connect itself to Home (`connect`) or to open itself on this
 * device (`unlock`). Home answers only the page origin it confirmed for that page log.
 */
export async function connectArrival(request: HomeLinkRequest): Promise<void> {
  adoptDesign(document);
  const connect = request.purpose === 'connect';
  const title = el('h1', connect ? 'Connect to Home' : 'Open with Home');
  const status = el('p.ds-muted', { role: 'status' }, 'Opening your request…');
  document.getElementById('boot')?.replaceWith(el(
    'main.ds-card.home-first-run',
    title,
    status,
    el('button.ds-btn.secondary', { type: 'button', onclick: () => window.close() }, 'Close'),
  ));
  try {
    // Prefetch the host's target confirmation (and for unlock, the page's Home seal) in parallel
    // with opening Home's Worker, so `homeLink.secret` never stalls on 2 serial RTTs after unlock.
    const targetPromise = accountGet<AccessTargetItem>(
      './_tendril/account/access/target?' + new URLSearchParams({ id: request.pageId, origin: request.origin }),
    ).catch(() => null);
    const sealPromise = connect
      ? null
      : targetPromise.then(async item => {
          if (!item || item.logId !== request.logId || new URL(item.url).origin !== request.origin) return null;
          const response = await fetch(new URL('_tendril/log/home-seal', item.url), { credentials: 'omit', cache: 'no-store' }).catch(() => null);
          return response?.ok ? ((await response.json()) as { seal?: unknown }).seal ?? null : null;
        }).catch(() => null);
    const { session, configuration } = await openHome();
    await holdHome(session, configuration, status);
    const call = (name: string, ...args: unknown[]) => {
      if (!session.extensions) throw Error('Home could not open on this device.');
      return session.extensions.call(name, args);
    };
    if (connect) {
      // The host confirms the page is this account's, at this origin, with this log
      const item = await targetPromise;
      if (!item || item.logId !== request.logId || new URL(item.url).origin !== request.origin) {
        throw Error(branded('This Tendril could not be confirmed. Start again from the page.'));
      }
      title.textContent = 'Connect ' + item.title;
      status.textContent = branded('Confirm the connection in your Tendril.');
      await answerHomeLink(
        window,
        request,
        () => call('homeLink.prepare', { logId: item.logId, origin: request.origin, pageId: request.pageId }) as Promise<{ secret: string }>,
      );
      await call('homeRecovery.settled');
      await saveHomeConnection(session, request, item, status);
    } else {
      status.textContent = 'Opening the page on this device…';
      await answerHomeLink(window, request, async (): Promise<{ secret: string }> => {
        try {
          return (await call('homeLink.secret', { logId: request.logId, origin: request.origin })) as { secret: string };
        } catch (unlinked) {
          // Linked while Home was closed: the page keeps its secret sealed to Home's inbox key.
          // The host confirms the page is this account's, at this origin, with this log.
          const seal = await sealPromise;
          if (!seal) throw unlinked;
          return (await call('homeLink.secret', { logId: request.logId, origin: request.origin, pageId: request.pageId, seal })) as { secret: string };
        }
      });
      // The page has its secret; closing this window must not cut off what Home's unlock still writes
      await call('homeRecovery.settled');
      status.textContent = 'Opened. You can close this window.';
    }
    window.opener?.focus?.();
  } catch (error) {
    status.textContent = errorMessageOf(error) || branded('This Tendril could not be connected.');
  }
}

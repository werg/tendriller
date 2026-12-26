// Optional presentation controller for local owner opening, not a peer authoring gate.
import { waitingApprovalWords } from './helpers/approval-words.mjs';
export { waitingApprovalWords };
// Loaded when first needed: the connection view stays importable without the runtime (Node tests)
const homeLink = () => import('@tendriller/core/home-link');
/** @typedef {import('@tendriller/core/log-admission').AdmissionState} AdmissionState */
/**
 * The parts of a session status the connection copy reads.
 * @typedef {object} ConnectionStatus
 * @property {{ readonly history?: unknown } | null} [extensions]
 * @property {readonly { readonly reason?: unknown }[]} [interruptedFolds]
 * @property {readonly unknown[]} [authorityCheckpointWarnings]
 * @property {number} [connectedPeers]
 * @property {string} [keyState]
 * @property {boolean} [canAuthor]
 * @property {boolean} [canAuthorData]
 */
/**
 * The parts of the admission state the connection copy reads.
 * @typedef {object} ConnectionAdmission
 * @property {string | null} [phase]
 * @property {unknown} [error]
 * @property {import('@tendriller/core/log-admission').ApprovalNeeded | null} [approval]
 * @property {unknown} [homeSharing]
 * @property {unknown} [passkeyUnlock]
 * @property {unknown} [homeUnlock]
 * @property {boolean} [homeRecoveryEnabled] A recovery code of this person's lets the device in.
 * @property {string} [access] Who reads and writes without an invitation: `private`, `read`, `write` or `write-anonymous`.
 * @property {boolean} [keysLate]
 * @property {boolean} [keysNeedMember]
 * @property {number} [savedWrites]
 * @property {readonly { readonly self?: boolean, readonly writer?: boolean }[]} [members]
 */
/**
 * What the connection view shows.
 * @typedef {object} ConnectionDescription
 * @property {'opening' | 'key-required' | 'connected' | 'preview' | 'failed'} phase
 * @property {string} title
 * @property {string} [detail]
 * @property {string | null} [admissionPhase]
 * @property {boolean} [readOnly]
 * @property {boolean} [homeUnlock]
 * @property {boolean} [keysNeedMember]
 * @property {number} [savedWrites]
 * @property {string} [history]
 * @property {boolean} [syncing]
 * @property {boolean} [waitingForOlderKey]
 * @property {boolean} [membershipEnded] The host serves this account nothing until it confirms its membership again.
 * @property {string} [notice]
 */
/** A description, with the one thing the person can do about it. @typedef {ConnectionDescription & { technical?: string, retry?: boolean, checkpointReplaced?: boolean, notice?: string, action?: { label: string, run(): unknown } }} ConnectionState */
/** @typedef {Parameters<typeof import('@tendriller/core/home-link').requestHomeUnlock>[0] & Parameters<typeof observeAdmission>[0] & { readonly status?: ConnectionStatus, onStatus?(listener: (status: ConnectionStatus) => void): () => void }} ConnectionSession */

const pageHome = async (/** @type {Parameters<typeof import('@tendriller/core/home-link').pageHome>[0]} */ configuration) => (await homeLink()).pageHome(configuration);
const codeOf = (/** @type {unknown} */ error) => {
  const thrown = /** @type {{ code?: unknown, message?: unknown, name?: unknown } | null | undefined} */ (error);
  return String(thrown?.code ?? thrown?.message ?? thrown?.name ?? 'OPEN_FAILED');
};

/** The host serves this account nothing more here until its membership is confirmed (`PRINCIPAL_SUSPENDED`). */
const MEMBERSHIP_ENDED = Object.freeze({ title: 'Sign in again to confirm your access', detail: 'You came to this page as a member of an organization, and the host can no longer confirm that you are one. Sign in again if you still are, or ask an administrator of the page. Your work stays saved on this device.' });

/**
 * @param {unknown} error
 * @param {{ appName?: string }} [options]
 * @returns {{ title: string, detail: string, technical: string, retry?: boolean, action?: 'sign-in' | 'reload' }}
 */
export function describeConnectionError(error, { appName = 'this app' } = {}) {
  const thrown = /** @type {{ status?: unknown, message?: string } | null | undefined} */ (error);
  const code = codeOf(error), technical = code;
  if (code === 'session_expired')
    return { title: 'Sign in to sync', detail: `Your sign-in expired. Sign in again to open and sync ${appName} on this device.`, action: 'sign-in', technical };
  if (['host_unreachable', 'host_timeout', 'host_unavailable', 'rate_limited', 'read_budget_exhausted', 'page_rate_limited', 'account_rate_limited'].includes(code) || thrown?.status === 429)
    return { title: 'Waiting for the host', detail: 'The host could not be reached. Opening retries by itself; your local work stays on this device.', retry: true, technical };
  if (code === 'PAGE_LOG_MISSING')
    return { title: 'Waiting for the page owner', detail: `The owner of ${appName} needs to open this page once to set up its encrypted log and keys.`, retry: true, technical };
  if (['browser_account_required', 'owner_required', 'unauthorized', 'AUTH_REQUIRED'].includes(code) || thrown?.status === 401)
    return { title: 'Sign in to initialize this device', detail: `Open the signed ${appName} page with its actual owner/account session.`, action: 'reload', technical };
  if (code.includes('PRINCIPAL_SUSPENDED')) return { ...MEMBERSHIP_ENDED, action: 'sign-in', technical };
  if (['AUTHORITY_CACHE_MISSING', 'BOOTSTRAP_KEY_MISSING', 'APPLICATION_DEVICE_KEYS_MISSING'].includes(code))
    return { title: 'Restore this device’s retained setup', detail: 'Keep its private identity, bootstrap intent and original data keys. Never initialize replacement keys for an existing epoch.', technical };
  if (code === 'WORKER_LOAD_FAILED')
    return { title: 'Could not load the local session worker', detail: 'Check your connection or reload to fetch the latest page worker.', action: 'reload', technical };
  if (['BOOT_TIMEOUT', 'CONNECT_TIMEOUT'].includes(code))
    return { title: 'Local session startup timed out', detail: 'Local storage or worker startup took too long. Retry without clearing your profile.', retry: true, technical };
  if (['OWNER_BUSY', 'OWNER_UNREACHABLE', 'ENDPOINT_STALE'].includes(code))
    return { title: 'The local owner could not answer', detail: 'Retry attaching this profile. Original signed operations remain retained locally.', retry: true, technical };
  if (['OWNER_CAPABILITY_UNAVAILABLE', 'OWNER_STORAGE_UNSUPPORTED', 'QuotaExceededError'].includes(code))
    return { title: 'Local browser storage needs attention', detail: 'Use the supported Worker/IndexedDB storage without clearing this retained profile. Copy unsent drafts if storage is full.', technical };
  return { title: 'This local session could not open', detail: thrown?.message ?? String(error), retry: true, technical };
}

/**
 * Connection copy from the owner's session status and admission state. `history` is the
 * session's initial catch-up state (`status.extensions.history`: `awaiting-admission`, `catching-up`,
 * `current` or `unknown`); a connected device that is still catching up says so, so a view with
 * zero records is never mistaken for an empty page. Local Save is never gated by it. A connected
 * device whose fold waits for an older key another member still has to share (Chronolog's
 * `key-missing` interruption, `status.interruptedFolds`) says so as a wait (`waitingForOlderKey`).
 * A connected device that dropped a members checkpoint not matching the page's history
 * (`status.authorityCheckpointWarnings`) keeps its title and adds a `notice` (`checkpointReplaced`).
 */
/**
 * @param {ConnectionStatus | null | undefined} status
 * @param {ConnectionAdmission | null} [admission]
 * @returns {ConnectionDescription & { checkpointReplaced?: boolean, notice?: string }}
 */
export function describeAdmissionStatus(status, admission = null) {
  const described = describeConnected(status, admission);
  // Non-blocking: a checkpoint of the page's members this device started from did not match the
  // page's history (Chronolog's `status.authorityCheckpointWarnings`), so it read the history itself
  const replaced = described.phase === 'connected' && Array.isArray(status?.authorityCheckpointWarnings) && status.authorityCheckpointWarnings.length > 0;
  return replaced ? { ...described, checkpointReplaced: true, notice: CHECKPOINT_REPLACED_NOTICE } : described;
}

/** What `describeAdmissionStatus` says beside a connected status when a checkpoint was dropped. */
export const CHECKPOINT_REPLACED_NOTICE = 'A shortcut this device took to load the page’s members did not match the page’s history, so it read the history itself. Everything shown is checked; nothing was lost. Let the page’s admins know.';

/**
 * @param {ConnectionStatus | null | undefined} status
 * @param {ConnectionAdmission | null} admission
 * @returns {ConnectionDescription}
 */
function describeConnected(status, admission) {
  const described = describeAccess(status, admission);
  if (described.membershipEnded) return described;
  const history = typeof status?.extensions?.history === 'string' ? status.extensions.history : null;
  if (described.phase === 'connected' && !described.readOnly && history === 'catching-up') {
    return { ...described, history, syncing: true, title: 'Syncing existing records…', detail: 'This device is fetching the page’s existing records. You can add new ones now; they are saved on this device.' };
  }
  if (described.phase === 'connected' && Array.isArray(status?.interruptedFolds) && status.interruptedFolds.some(fold => fold?.reason === 'key-missing')) {
    return { ...described, ...(history ? { history } : {}), waitingForOlderKey: true, title: 'Waiting for access to older content from another member…',
      detail: 'Some older content of this page is locked with a key another member still has to share. It appears by itself once a member who has it is online; new changes are saved on this device meanwhile.' };
  }
  return history ? { ...described, history } : described;
}

/** A member waiting for keys only a member can share: where its writes are, in plain words. */
function savedWritesText(/** @type {number} */ count) {
  const saved = count === 1 ? 'Your change is saved on this device. It is sent' : count > 1 ? `Your ${count} changes are saved on this device. They are sent` : 'What you add is saved on this device. It is sent';
  return `${saved} when someone with access to this page opens it, and you see the rest of the page then.`;
}

function waitingProgress(/** @type {ConnectionStatus | null | undefined} */ status, /** @type {ConnectionAdmission | null} */ admission) {
  if (admission?.error) return ' The latest access check could not finish. Keep this page open while it tries again.';
  if (status?.connectedPeers === 0) return ' No page device or agent is connected to this browser yet.';
  return '';
}

/**
 * Somebody who opened a page that anyone may read, and is no member of it: they wait for nobody.
 * @param {{ readonly phase?: string | null, readonly access?: string } | null | undefined} admission
 */
export const visitsPage = admission => admission?.phase === 'waiting-admission' && admission.access !== undefined && admission.access !== 'private';

/**
 * @param {ConnectionStatus | null | undefined} status
 * @param {ConnectionAdmission | null} admission
 * @returns {ConnectionDescription}
 */
function describeAccess(status, admission) {
  const phase = admission?.phase ?? null;
  // A member keeps its page and goes on writing locally; only the host stopped serving it
  if (phase !== 'removed' && String(admission?.error ?? '').includes('PRINCIPAL_SUSPENDED'))
    return { phase: phase === 'admitted' ? 'connected' : 'key-required', ...(phase ? { admissionPhase: phase } : {}), membershipEnded: true, notice: MEMBERSHIP_ENDED.detail, ...MEMBERSHIP_ENDED };
  if (visitsPage(admission)) {
    return status?.canAuthor ? { phase: 'connected', admissionPhase: 'visiting', title: 'Open to everyone', detail: 'Anyone can read this page and add to it.' }
      : { phase: 'connected', admissionPhase: 'visiting', readOnly: true, title: 'Read-only access',
        detail: admission?.access === 'read' ? 'Anyone can read this page. Only its members can change it.' : 'Anyone can read this page. Sign in to add to it.' };
  }
  if (admission && phase === 'waiting-admission') {
    const detail = admission.homeSharing ? 'Open Devices and access to unlock this Tendril with your Home.'
      : admission.passkeyUnlock ? 'Open Devices and access to use your passkey on this browser.'
      : 'Keep an admitted device or the page’s agent online to approve this browser and share the page key. The page opens automatically when access arrives.';
    return {phase:'key-required', admissionPhase:phase, title:'Waiting for device access', detail: detail + waitingProgress(status, admission)};
  }
  if (phase === 'waiting-approval') {
    const { title, detail } = waitingApprovalWords(admission?.approval, { code: admission?.homeRecoveryEnabled });
    return { phase: 'key-required', admissionPhase: phase, title, detail: detail + waitingProgress(status, admission) };
  }
  if (phase === 'removed') return { phase: 'key-required', admissionPhase: phase, title: 'This browser was removed', detail: 'This browser was removed from the page. Once the removal is confirmed on the page log, this page deletes its local copy and keys from this device.' };
  if ((!phase || phase === 'admitted') && (admission ? admission.keysLate === true : status?.keyState === 'missing-keys')) {
    if (admission?.homeUnlock) return { phase: 'key-required', admissionPhase: 'waiting-keys', homeUnlock: true, title: 'Open this page with your Home', detail: 'This browser is signed in to your account. Your Home holds this page’s key and opens it here, even when no other device is online.' };
    // No key can come without a member: say what happens to this person's work, plainly
    if (admission?.keysNeedMember) return { phase: 'key-required', admissionPhase: 'waiting-keys', keysNeedMember: true, savedWrites: admission.savedWrites ?? 0,
      title: 'Waiting for someone with access', detail: savedWritesText(admission.savedWrites ?? 0) };
    return { phase: 'key-required', admissionPhase: 'waiting-keys', title: 'Waiting for page keys', detail: (admission?.passkeyUnlock
      ? 'This browser is admitted. Open Devices and access to open the page with your passkey now, or keep an admitted device or agent online.'
      : 'This browser is admitted. Keep an admitted device or agent that holds the latest page key online.') + waitingProgress(status, admission) };
  }
  const self = admission?.members?.find(member => member.self);
  if (phase === 'admitted' && ((self && self.writer === false) || status?.canAuthorData === false)) {
    return { phase: 'connected', admissionPhase: phase, readOnly: true, title: 'Read-only access', detail: 'This browser is admitted with read-only access. It can read and sync locally, but cannot save new edits.' };
  }
  if (!phase && status?.canAuthor === false && status?.keyState !== 'ready') {
    return { phase: 'key-required', title: 'Device attached; waiting for admission', detail: 'An online admitted device or agent that holds the page keys admits this device automatically (or an administrator device approves it in paranoid mode). Other admitted devices can keep writing; account access alone cannot decrypt data.' };
  }
  return { phase: 'connected', ...(phase ? { admissionPhase: phase } : {}), title: 'Local session ready', detail: 'Save can store signed work with zero peers. Network delivery is separate.' };
}

/**
 * Subscribe before reading the initial snapshot so a delayed reply cannot undo a live change.
 * @param {{ readonly extensions?: { subscribe?(listener: (message: unknown) => void): (() => unknown) | void, call?(method: string, args: unknown[]): Promise<unknown> } }} session
 * @param {(state: AdmissionState) => unknown} listener
 * @param {(error: unknown) => unknown} [onError]
 * @returns {() => void}
 */
export function observeAdmission(session, listener, onError = () => {}) {
  let live = false, closed = false;
  const stop = session.extensions?.subscribe?.(value => {
    const message = /** @type {{ topic?: string, state?: AdmissionState } | null | undefined} */ (value);
    if (!closed && message?.topic === 'admission' && message.state) {
      live = true;
      listener(message.state);
    }
  });
  if (!live) void session.extensions?.call?.('admission.state', []).then(snapshot => {
    if (!live && !closed) listener(/** @type {AdmissionState} */ (snapshot));
  }).catch(error => { if (!live && !closed) onError(error); });
  return () => { closed = true; /** @type {(() => unknown) | undefined} */ (stop)?.(); };
}

/**
 * @template {object} C What `connect` attaches: a session, or `{ session }`.
 * @param {{
 *   configuration: { readonly page_url?: string, readonly pageId?: string },
 *   connect: (options: { signal: AbortSignal, onRetry: (retry: { delayMs: number, error: unknown }) => void, onProgress: (progress: { elapsedMs: number, stage?: string }) => void }) => C | Promise<C>,
 *   onState?: (state: Readonly<ConnectionState>) => unknown,
 *   appName?: string,
 * }} options
 */
export function createOwnerConnection({ configuration, connect, onState = () => {}, appName = 'this app' }) {
  if (typeof connect !== 'function') throw TypeError('Supply the real retained owner attachment function');
  const lifetime = new AbortController();
  /** @type {Promise<C | void> | undefined} */ let opening;
  let closed = false;
  /** @type {() => unknown} */ let stopStatus = () => {};
  /** @type {() => unknown} */ let stopAdmission = () => {};
  /** @type {Readonly<ConnectionState>} */ let state = { phase: 'opening', title: 'Opening this device…', detail: 'Retained local identity and storage open before background discovery.' };
  const emit = (/** @type {ConnectionState} */ value) => { if (closed) return; state = Object.freeze(value); try { onState(state); } catch {} };
  /** @returns {Promise<C | void>} */
  function start() {
    if (closed) return Promise.reject(lifetime.signal.reason);
    if (opening) return opening;
    const page = /** @type {Partial<Window>} */ (/** @type {unknown} */ (globalThis));
    const hostedPageId = page.tendril?.identity?.page ?? page.__TENDRIL__?.id ?? null;
    const authorizedOrigin = globalThis.location?.origin === new URL(/** @type {string} */ (configuration.page_url)).origin
      || Boolean(configuration?.pageId && hostedPageId === configuration.pageId);
    if (!authorizedOrigin) { emit({ phase: 'preview', title: 'Layout preview only', detail: 'Open the signed page at its authorized origin for actual local storage and enrollment.' }); return Promise.resolve(); }
    const signIn = { label: 'Sign in', run: () => location.assign(page.tendril?.local?.signInUrl ?? location.href) };
    emit({ phase: 'opening', title: 'Opening this device…', detail: 'A native participant or peer is not a prerequisite.' });
    opening = (async () => {
      try {
        // Pass `onRetry` to `openBrowserOwner`: transient failures retry by themselves.
        const onRetry = (/** @type {{ delayMs: number, error: unknown }} */ { delayMs, error }) => emit({ phase: 'opening', title: 'Waiting for the host',
          detail: `Opening retries in ${Math.ceil(delayMs / 1000)} s. Your local work stays on this device.`, technical: codeOf(error) });
        // Surface first-open encrypted log creation immediately, and long opens (large history folds) after 10 s
        const onProgress = (/** @type {{ elapsedMs: number, stage?: string }} */ { elapsedMs, stage }) => {
          if (stage === 'creating-log') {
            emit({ phase: 'opening', title: 'Setting up your encrypted page…',
              detail: 'Creating your private page log and keys on this device. This only happens once.' });
            return;
          }
          if (elapsedMs >= 10_000) emit({ phase: 'opening', title: 'Opening this device…',
            detail: `Loading this page’s history on this device (${Math.round(elapsedMs / 1000)} s). It continues by itself.` });
        };
        const connected = await connect({ signal: lifetime.signal, onRetry, onProgress }); lifetime.signal.throwIfAborted();
        const session = /** @type {ConnectionSession} */ (/** @type {{ session?: unknown } | null | undefined} */ (connected)?.session ?? connected);
        let lastStatus = session?.status;
        /** @type {AdmissionState | null} */ let admission = null;
        let awaitingAdmission = typeof session?.extensions?.call === 'function';
        // A page linked to the owner's Home: one click opens it through Home (a pop-up, so on a click)
        /** @type {Awaited<ReturnType<typeof pageHome>> | undefined} */ let home;
        /** @type {ReturnType<typeof import('@tendriller/core/home-link').requestHomeUnlock> | null | undefined} */ let homeAsk;
        /** @type {string | null} */ let homeError = null;
        const openWithHome = async () => {
          home ??= await pageHome(configuration).catch(() => null);
          if (!home) { homeError = 'Open your Home on this device first, then try again.'; render(); return; }
          const { requestHomeUnlock } = await homeLink();
          homeAsk?.close();
          homeAsk = requestHomeUnlock(session, home.homeUrl, { pageId: home.pageId, onState: phase => {
            homeError = null;
            emit({ ...describeAdmissionStatus(lastStatus, admission), detail: { opening: 'Opening your Home…', 'waiting-approval': 'Confirm in the Home window.', checking: 'Opening the page keys…' }[/** @type {'opening' | 'waiting-approval' | 'checking'} */ (phase)] ?? state.detail });
          } });
          try { await homeAsk.ready; homeError = null; } catch (error) { homeError = /** @type {Error | null | undefined} */ (error)?.message || 'Home could not open this page.'; render(); } finally { homeAsk = null; }
        };
        const render = () => {
          if (awaitingAdmission) return;
          const described = describeAdmissionStatus(lastStatus, admission);
          if (described.membershipEnded) return emit({ ...described, action: signIn });
          if (!described.homeUnlock) return emit(described);
          if (home === undefined) void pageHome(configuration).then(value => { home = value; }, () => {});
          emit({ ...described, ...(homeError ? { detail: homeError } : {}), action: { label: 'Open with Home', run: openWithHome } });
        };
        stopStatus(); stopAdmission();
        stopStatus = session?.onStatus?.(status => { lastStatus = status; render(); }) ?? (() => {});
        stopAdmission = observeAdmission(session, next => {
          admission = next;
          awaitingAdmission = false;
          render();
        }, () => { awaitingAdmission = false; render(); });
        if (closed) { stopStatus(); stopAdmission(); }
        else render();
        return connected;
      } catch (error) {
        if (!closed) {
          const copy = describeConnectionError(error, { appName });
          emit({
            ...copy,
            phase: 'failed',
            ...(copy.retry ? { action: { label: 'Retry this local attachment', run: start } }
              : copy.action === 'sign-in' ? { action: signIn }
              : copy.action === 'reload' ? { action: { label: 'Reload and sign in', run: () => location.reload() } }
                : { action: undefined }),
          });
        }
        throw error;
      }
      finally { opening = undefined; }
    })(); return opening;
  }
  return Object.freeze({ start, retry: start, get state() { return state; }, close() { if (closed) return; closed = true; stopStatus(); stopAdmission(); lifetime.abort(Error('Local opening view closed')); } });
}

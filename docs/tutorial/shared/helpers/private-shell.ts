// Generic public boot shell for Tendriller encrypted private pages.
// Pre-bundled at `/_tendril/sdk/kit-private-shell.mjs` so every encrypted page's public release
// ships a 2-line `shell.mjs` with zero app code, zero domain schemas, and zero private params.
import { openBrowserOwner } from '@tendriller/core/browser-owner';
import type { AdmissionState } from '@tendriller/core/log-admission';
import { browserProfileId } from './browser-profile.ts';
import { loadPublicConfiguration } from './boot-fetch.ts';
import { bootPrivateApp, waitForEncryptedPublication } from './private-app-loader.ts';
import { observeAdmission } from '../connection.ts';
import { waitingApprovalWords } from './approval-words.ts';
import { formatOpeningStage } from './workspace-mode.ts';
import { createOpeningWatch } from './opening-watch.ts';
import type { OpeningCard } from './opening-watch.ts';

export interface BootPrivateShellOptions {
  baseUrl?: string | URL;
  configUrl?: string | URL;
  workerUrl?: string | URL;
}

/** The card of the boot frame (`contract/sandbox-package.ts`), made again where the document has none. */
function shellCard(make: boolean): HTMLElement | null {
  const root = document.getElementById('app') || document.body;
  if (!root) return null;
  const card = root.querySelector<HTMLElement>('.tendril-shell-card');
  if (card || !make) return card;
  root.innerHTML = '<div id="tendril-private-shell"><div class="tendril-shell-card"><strong></strong><p></p></div></div>';
  return root.querySelector<HTMLElement>('.tendril-shell-card');
}

/** `make`: false once the app's own markup may be in the document, which the card must not replace. */
function showCard({ heading, detail, trouble, action }: OpeningCard, make: boolean): void {
  const card = shellCard(make);
  if (!card) return;
  const text = (selector: string, value: string): void => {
    const node = card.querySelector(selector);
    if (node && node.textContent !== value) node.textContent = value;
  };
  text('strong', heading);
  text('p', detail);
  let more = card.querySelector<HTMLElement>('.tendril-shell-more');
  if (!trouble && !action) { more?.remove(); return; }
  if (!more) {
    more = document.createElement('div');
    more.className = 'tendril-shell-more';
    more.setAttribute('role', 'status');
    more.style.cssText = 'margin-top:14px;font-size:14px;line-height:1.45';
    const words = document.createElement('span'), button = document.createElement('button');
    words.style.cssText = 'display:block';
    button.type = 'button';
    button.style.cssText = 'margin-top:12px;padding:10px 18px;border:0;border-radius:10px;font:600 14px system-ui,sans-serif;background:#e6e8ef;color:#0f1117;cursor:pointer';
    more.append(words, button);
    card.append(more);
  }
  const words = more.querySelector('span') as HTMLElement, button = more.querySelector('button') as HTMLButtonElement;
  if (words.textContent !== (trouble ?? '')) words.textContent = trouble ?? '';
  button.hidden = !action;
  if (action) { button.textContent = action.label; button.onclick = () => action.run(); }
}

/** With the page's errors: they go to the page's agent once this browser has a session (runtime/src/errors.ts). */
function keepError(error: Error, context: string): void {
  const errors = (globalThis as unknown as Partial<Window>).tendril?.errors;
  if (errors) errors.report(error, context);
  else console.error(`[${context}]`, error.message);
}

const thrownText = (error: unknown): string => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return String(code ?? message ?? error) + ' ' + String(message ?? '');
};

/**
 * Load what the page's app will most likely import while this device is let in: the app itself is
 * readable only after that, and its imports would then come one after the other. By the addresses
 * that its import map gives them, and that those files give their own imports.
 */
function loadAppImports(): void {
  const { shared } = (globalThis as { __TENDRIL__?: { boot?: { shared?: { base: string; app: string[] } } } }).__TENDRIL__?.boot ?? {};
  for (const file of shared?.app ?? []) {
    const link = document.createElement('link');
    link.rel = 'modulepreload';
    link.href = (file.startsWith('chunks/') ? shared?.base : '/_tendril/sdk/') + file;
    document.head.append(link);
  }
}

/** Boot a private page's public shell: open the Worker, wait for the encrypted release, run it. */
export async function bootPrivateShell({
  baseUrl = typeof location !== 'undefined' ? location.href : undefined,
  configUrl,
  workerUrl,
}: BootPrivateShellOptions = {}): Promise<void> {
  const resolvedConfigUrl = configUrl ?? new URL('./configuration.json', baseUrl);
  const resolvedWorkerUrl = workerUrl ?? new URL('./worker.mjs', baseUrl);
  let at = 'configuration', mounting = false;
  const watch = createOpeningWatch({ show: card => showCard(card, !mounting || card.final === true), report: keepError });
  const setShellStatus = (heading: string, detail: string, waits = false): void => watch.step(waits ? `${at}:waits` : at, heading, detail, { waits });
  try {
    // Capture and strip any #invite=<64-hex> fragment before the app mounts so an
    // invited guest is auto-admitted and receives their group key to unlock the encrypted UI.
    const inviteFragment = typeof location !== 'undefined' && /^invite=[0-9a-f]{64}$/u.test(location.hash.slice(1))
      ? location.hash.slice(1)
      : null;
    if (inviteFragment && typeof history !== 'undefined') {
      history.replaceState(history.state, '', location.pathname + location.search);
    }
    const phase = (name: string, detail: string): void => {
      globalThis.performance?.mark?.('tendriller.private.' + name);
      at = name;
      setShellStatus('Unlocking encrypted page…', detail);
    };
    loadAppImports();
    phase('configuration', 'Reading page settings…');
    const configuration = await loadPublicConfiguration({ url: resolvedConfigUrl });
    phase('owner', 'Opening your device’s local copy…');
    const profileId = browserProfileId(configuration.applicationId);
    const attachment = await openBrowserOwner({
      workerUrl: resolvedWorkerUrl,
      profileId,
      applicationId: configuration.applicationId,
      configuration,
      timeoutMs: 30_000,
      onProgress: ({ elapsedMs, stage }) => {
        if (stage === 'creating-log') {
          setShellStatus('Setting up your encrypted page…', 'Creating your private page log and keys on this device…');
          return;
        }
        if (stage === 'waiting-for-source' || stage === 'receiving-seed' || stage === 'opening-seed') {
          const text = formatOpeningStage(stage, elapsedMs, true);
          setShellStatus('Opening encrypted page…', text[0]!.toUpperCase() + text.slice(1) + '…');
          return;
        }
        setShellStatus('Opening encrypted page…', 'Preparing your device session · ' + Math.floor(elapsedMs / 1000) + ' s');
      },
      onRetry: ({ delayMs, error }) => {
        setShellStatus('Reconnecting…', `Trying again in ${Math.ceil(delayMs / 1000)} s…`);
        watch.restarted(error);
      },
      onService: wait => watch.service(wait),
    });

    phase('access', 'Checking access to the encrypted release…');
    if (inviteFragment) {
      setShellStatus('Accepting invite…', 'Verifying invite link and unlocking encrypted page.');
      void attachment.session.extensions?.call?.('admission.redeem', [inviteFragment]).catch(error => watch.trouble(error));
    }
    const root = document.getElementById('app') || document.body;
    let unlockDevicesHandle: { close?: () => void } | null = null;
    let unlockDevicesHost: HTMLElement | null = null;
    let unlockRequested = false;
    let unlockDevicesLoading: Promise<void> | null = null;
    const cleanupUnlockDevices = (): void => {
      unlockRequested = false;
      try { unlockDevicesHandle?.close?.(); } catch {}
      unlockDevicesHandle = null;
      unlockDevicesHost?.remove?.();
      unlockDevicesHost = null;
    };
    const maybeMountUnlockDevices = (st: AdmissionState): void => {
      if (mounting) return;
      const needsUnlock = st && (st.phase === 'waiting-admission' || st.phase === 'waiting-approval' || st.phase === 'removed' ||
        (st.phase === 'admitted' && (st.keysLate === true || (st.holdsNoKey === true && !st.centralAccess && st.homeSharing === true))));
      if (!needsUnlock) {
        cleanupUnlockDevices();
        return;
      }
      if (st.phase === 'waiting-approval') {
        const { title, detail } = waitingApprovalWords(st.approval);
        setShellStatus(title, detail, true);
      } else if (st.phase === 'admitted') {
        setShellStatus('Waiting for page keys…', 'This browser is admitted and waiting for the encrypted page keys.', true);
      } else if (st.phase === 'removed') setShellStatus('Device removed', 'This browser no longer has access to this page.', true);
      else setShellStatus('Waiting for access…', 'This browser is waiting to be let in to this encrypted page.', true);
      unlockRequested = true;
      if (unlockDevicesHandle || unlockDevicesLoading) return;
      const prefetchedHome = st.homeSharing === true && configuration?.page_url && !configuration?.homeUrl
        ? (() => {
            try {
              const pageBase = ((globalThis as { tendril?: { identity?: { base?: string } } }).tendril?.identity?.base) || new URL(configuration.page_url, location.href).pathname;
              const endpoint = new URL('_tendril/home-connection', new URL(pageBase.replace(/\/?$/u, '/'), location.origin));
              if (endpoint.origin !== location.origin) return undefined;
              return fetch(endpoint, { credentials: 'same-origin', cache: 'no-store' })
                .then(r => (r.ok ? r.json() : null))
                .then(h => (h && typeof h === 'object' && typeof (h as { homeUrl?: unknown }).homeUrl === 'string' ? h : null))
                .catch(() => null);
            } catch { return undefined; }
          })()
        : undefined;
      unlockDevicesLoading = Promise.all([import('./devices-view.ts'), import('./page-api.ts')]).then(([{ mountDevices }, { pageApiBase }]) => {
        if (!unlockRequested || mounting || attachment.session.signal?.aborted) return;
        const shell = root.querySelector('#tendril-private-shell') || root;
        unlockDevicesHost = document.createElement('div');
        unlockDevicesHost.style.cssText = 'width:min(100%,34rem);margin:1rem auto 0;padding:1.15rem;border-radius:16px;text-align:left;background:var(--ds-paper,#101113);border:1px solid var(--ds-line,rgba(255,255,255,.12));color:var(--ds-ink,#f1f1ef)';
        shell.append(unlockDevicesHost);
        unlockDevicesHandle = mountDevices({ root: unlockDevicesHost, session: attachment.session, pageUrl: configuration?.page_url ? pageApiBase(configuration) : location.href, configuration, ...(prefetchedHome ? { prefetchedHome } : {}) });
      }).catch(error => {
        if (!unlockRequested) return;
        setShellStatus('Access controls could not load', 'Your saved page data stays on this device.', true);
        watch.trouble(error);
      }).finally(() => { unlockDevicesLoading = null; });
    };
    const unsubUnlock = observeAdmission(attachment.session, maybeMountUnlockDevices);
    try {
      while (!attachment.session.signal?.aborted) {
        const publicationsByGroup = await waitForEncryptedPublication(attachment.session, {
          timeoutMs: 90_000,
          onStatus: (detail, waits) => setShellStatus('Unlocking encrypted page…', detail, waits),
          onTrouble: error => watch.trouble(error),
        });
        if (!publicationsByGroup) {
          setShellStatus('Unlocking encrypted page…', 'The app has not arrived on this device yet. The page opens by itself when it does.');
          continue;
        }
        try {
          cleanupUnlockDevices();
          phase('release', 'Opening encrypted files and starting the app…');
          // Prevent late admission events from calling setShellStatus() and overwriting
          // document.body.innerHTML while bootPrivateApp hydrates and imports the app.
          mounting = true;
          if (await bootPrivateApp({ session: attachment.session, attachment, configuration, root, publicationsByGroup })) {
            globalThis.performance?.mark?.('tendriller.private.mounted');
            watch.done();
            return;
          }
          mounting = false;
        } catch (error) {
          mounting = false;
          // What may still arrive is tried again, and said; anything else ends the way in
          if (!/CONTENT_KEY_MISSING|private_content_missing|is not available yet|^host_|^LOG_SERVICE_(?:TIMEOUT|UNREACHABLE)/u.test(thrownText(error))) throw error;
          setShellStatus('Unlocking encrypted page…', 'Getting the keys and files of this version…');
          watch.trouble(error);
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      // The session closed under a page that never opened. One that the person leaves does not get past this wait
      watch.step('closed', 'Unlocking encrypted page…', 'Waiting for this page’s saved data…', { waits: true });
      await new Promise(resolve => setTimeout(resolve, 1000));
      watch.failed({ code: 'session_closed' });
    } finally { unsubUnlock(); cleanupUnlockDevices(); }
  } catch (err) {
    watch.failed(err);
  }
}

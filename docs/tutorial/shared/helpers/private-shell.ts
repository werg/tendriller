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

export interface BootPrivateShellOptions {
  baseUrl?: string | URL;
  configUrl?: string | URL;
  workerUrl?: string | URL;
}

function setShellStatus(heading: string, detail: string): void {
  const root = document.getElementById('app') || document.body;
  if (!root) return;
  const card = root.querySelector('.tendril-shell-card');
  if (card) {
    const strong = card.querySelector('strong');
    const p = card.querySelector('p');
    if (strong) strong.textContent = heading;
    if (p) p.textContent = detail;
    return;
  }
  root.innerHTML = '<div id="tendril-private-shell"><div class="tendril-shell-card"><strong></strong><p></p></div></div>';
  const strong = root.querySelector('strong');
  const p = root.querySelector('p');
  if (strong) strong.textContent = heading;
  if (p) p.textContent = detail;
}

/** Boot a private page's public shell: open the Worker, wait for the encrypted release, run it. */
export async function bootPrivateShell({
  baseUrl = typeof location !== 'undefined' ? location.href : undefined,
  configUrl,
  workerUrl,
}: BootPrivateShellOptions = {}): Promise<void> {
  const resolvedConfigUrl = configUrl ?? new URL('./configuration.json', baseUrl);
  const resolvedWorkerUrl = workerUrl ?? new URL('./worker.mjs', baseUrl);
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
      setShellStatus('Unlocking encrypted page…', detail);
    };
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
      onRetry: ({ delayMs }) => setShellStatus('Reconnecting…', `Retrying in ${Math.ceil(delayMs / 1000)} s…`),
    });
    phase('access', 'Checking access to the encrypted release…');
    if (inviteFragment) {
      setShellStatus('Accepting invite…', 'Verifying invite link and unlocking encrypted page.');
      void attachment.session.extensions?.call?.('admission.redeem', [inviteFragment]).catch(() => {});
    }
    const root = document.getElementById('app') || document.body;
    let unlockDevicesHandle: { close?: () => void } | null = null;
    let unlockDevicesHost: HTMLElement | null = null;
    let unlockRequested = false;
    let unlockDevicesLoading: Promise<void> | null = null;
    let mountingApp = false;
    const cleanupUnlockDevices = (): void => {
      unlockRequested = false;
      try { unlockDevicesHandle?.close?.(); } catch {}
      unlockDevicesHandle = null;
      unlockDevicesHost?.remove?.();
      unlockDevicesHost = null;
    };
    const maybeMountUnlockDevices = (st: AdmissionState): void => {
      if (mountingApp) return;
      const needsUnlock = st && (st.phase === 'waiting-admission' || st.phase === 'waiting-approval' || st.phase === 'removed' ||
        (st.phase === 'admitted' && (st.keysLate === true || (st.holdsNoKey === true && !st.centralAccess && st.homeSharing === true))));
      if (!needsUnlock) {
        cleanupUnlockDevices();
        return;
      }
      if (st.phase === 'waiting-approval') {
        const { title, detail } = waitingApprovalWords(st.approval);
        setShellStatus(title, detail);
      } else if (st.phase === 'admitted') {
        setShellStatus('Waiting for page keys…', 'This browser is admitted and waiting for the encrypted page keys.');
      } else if (st.phase === 'removed') setShellStatus('Device removed', 'This browser no longer has access to this page.');
      else setShellStatus('Waiting for access…', 'This browser is waiting to be let in to this encrypted page.');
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
        if (!unlockRequested || mountingApp || attachment.session.signal?.aborted) return;
        const shell = root.querySelector('#tendril-private-shell') || root;
        unlockDevicesHost = document.createElement('div');
        unlockDevicesHost.style.cssText = 'width:min(100%,34rem);margin:1rem auto 0;padding:1.15rem;border-radius:16px;text-align:left;background:var(--ds-paper,#101113);border:1px solid var(--ds-line,rgba(255,255,255,.12));color:var(--ds-ink,#f1f1ef)';
        shell.append(unlockDevicesHost);
        unlockDevicesHandle = mountDevices({ root: unlockDevicesHost, session: attachment.session, pageUrl: configuration?.page_url ? pageApiBase(configuration) : location.href, configuration, ...(prefetchedHome ? { prefetchedHome } : {}) });
      }).catch(() => {
        if (!unlockRequested) return;
        setShellStatus('Access controls could not load', 'Reload to try again. Your saved page data stays on this device.');
        const retry = document.createElement('button');
        retry.textContent = 'Reload'; retry.type = 'button'; retry.onclick = () => location.reload();
        (root.querySelector('.tendril-shell-card') || root).append(retry);
      }).finally(() => { unlockDevicesLoading = null; });
    };
    const unsubUnlock = observeAdmission(attachment.session, maybeMountUnlockDevices);
    try {
      while (!attachment.session.signal?.aborted) {
        const publicationsByGroup = await waitForEncryptedPublication(attachment.session, {
          timeoutMs: 90_000,
          onStatus: (detail: string) => setShellStatus('Unlocking encrypted page…', detail),
        });
        if (!publicationsByGroup) {
          setShellStatus('Waiting for encrypted release', 'This page will open automatically when your device has access.');
          continue;
        }
        try {
          cleanupUnlockDevices();
          phase('release', 'Opening encrypted files and starting the app…');
          // Prevent late admission events from calling setShellStatus() and overwriting
          // document.body.innerHTML while bootPrivateApp hydrates and imports the app.
          mountingApp = true;
          if (await bootPrivateApp({ session: attachment.session, attachment, configuration, root, publicationsByGroup })) {
            globalThis.performance?.mark?.('tendriller.private.mounted');
            return;
          }
          mountingApp = false;
        } catch (error) {
          mountingApp = false;
          if (!/CONTENT_KEY_MISSING/u.test(String((error as Partial<Error> | null | undefined)?.message ?? error))) throw error;
          setShellStatus('Unlocking encrypted page…', 'Retrieving the keys for this release…');
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    } finally { unsubUnlock(); cleanupUnlockDevices(); }
  } catch (err) {
    const { message } = (err ?? {}) as Partial<Error>;
    const msg = typeof message === 'string' ? message : String(err);
    setShellStatus('Could not unlock encrypted page', msg);
  }
}

import { branded } from '@tendriller/kit/helpers/brand';
import type { RecoveryMethods } from '@tendriller/core/log-home';
import type { HomeDevice } from '@tendriller/kit/helpers/home-recovery';
import { adoptDesign, copyButton, el, icon } from '@tendriller/kit/ui/design';
import { observeAdmission } from '@tendriller/kit/connection';
import { accountGet, accountPost } from './account-api.ts';
import type { HomeSession, OpenHome } from './home-session.ts';

interface AdmittedHomeDevice extends Omit<HomeDevice, 'session'> {
  session: HomeSession;
  configuration: OpenHome['configuration'];
  enabled: boolean | undefined;
}

interface RecentPagesResponse {
  pages: { id: string; name: string }[];
  starterPrompt: string;
}

type SetupMethodsResponse = RecoveryMethods & {
  accessMode?: string;
  initializing?: boolean;
};

type SetupMethod = 'hosted' | 'private' | 'contacts';

function parseMethod(value: unknown): SetupMethod | null {
  return value === 'hosted' || value === 'private' || value === 'contacts' ? value : null;
}

function errorMessageOf(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const msg = (error as { message?: unknown }).message;
  return typeof msg === 'string' ? msg : undefined;
}

export async function startSetup(
  flow: string,
  destination: string,
  resume: string | null = null,
  requestedMethod: string | null = null,
): Promise<void> {
  adoptDesign(document);
  const initialMethod = parseMethod(requestedMethod);
  const continueLabel = flow === 'home' ? 'Skip for now' : `Skip and open ${destination}`;
  const serviceOriginMeta = document.querySelector('meta[name="tendriller-service-origin"]')?.getAttribute('content');
  if (!serviceOriginMeta) throw new Error('Missing tendriller-service-origin metadata.');
  const finish = new URL('/dashboard/access/finish', serviceOriginMeta);
  finish.searchParams.set('flow', flow);
  if (flow !== 'home' && resume?.startsWith('enc:v1:') && resume.length <= 6000) {
    finish.searchParams.set('resume', resume);
  }
  const homeUrl = new URL(location.href);
  homeUrl.hash = '';
  let left = false;
  let setupFailed = false;
  let stopAdmission: (() => void) | undefined;

  const leaveLink = el('a.home-first-run-skip', { href: flow === 'home' ? homeUrl.href : finish.href }, continueLabel);
  leaveLink.onclick = event => {
    event.preventDefault();
    void leave().catch(failed);
  };

  const heading = el('h1', initialMethod === 'hosted' ? `Opening ${destination}` : 'Preparing your access');
  const status = el(
    'p.ds-muted',
    { role: 'status' },
    initialMethod === 'hosted' ? 'Setting up automatic unlock on this device…' : 'Opening your Personal Home on this device…',
  );
  const progress = el('div.home-setup-progress', { ariaHidden: 'true' }, el('span.home-setup-dot'));
  const controls = el('div.home-bounce-actions');
  const card = el('main.ds-card.home-first-run', progress, heading, status, controls, leaveLink);
  const iconHref = document.querySelector('link[rel="icon"]')?.getAttribute('href');
  const brandMark = iconHref
    ? el('img', {
        src: iconHref,
        alt: '',
        width: 36,
        height: 36,
        onerror: event => (event.currentTarget as HTMLElement).replaceWith(icon('home')),
      })
    : icon('home');
  const brand = el('div.home-setup-brand', brandMark, el('span', branded('Tendriller')));
  const stage = el('div.home-first-run-stage', el('div.home-setup-panel', brand, card));
  document.getElementById('boot')?.replaceWith(stage);

  // The account index works even while this browser is waiting for its keys.
  // Never treat it as the private directory or block setup on its availability.
  if (flow === 'home' && initialMethod === 'hosted') {
    void accountGet<RecentPagesResponse>('./_tendril/account/access/recent').then(({ pages, starterPrompt }) => {
      if (left || !stage.isConnected) return;
      const links = pages.map(page => {
        const url = new URL('/auth/page', finish.origin);
        url.searchParams.set('tendril', page.id);
        url.searchParams.set('bare', '1');
        return el(
          'a.home-recent-link',
          { href: url.href, target: '_blank', rel: 'noopener' },
          icon('link'),
          el('span', page.name),
          icon('external'),
        );
      });
      const recent = el(
        'section.ds-card.home-recent',
        { ariaLabel: 'Account pages' },
        el('h2', links.length ? 'Recent pages' : 'Build your first page'),
        ...links,
        ...(links.length ? [] : [
          el('p.ds-muted', 'Give this prompt to your coding agent to start building an app.'),
          copyButton(starterPrompt, { label: 'Copy starter prompt' }),
        ]),
      );
      card.after(recent);
    }).catch(() => {}); // The dashboard independently loads the complete list.
  }

  async function leave(): Promise<void> {
    if (left) return;
    left = true;
    stopAdmission?.();
    if (flow !== 'home') {
      location.replace(finish.href);
      return;
    }
    history.replaceState(history.state, '', homeUrl);
    try {
      await import('./dashboard.ts');
    } catch (error) {
      left = false;
      throw error;
    }
    stage.remove();
  }

  function failed(error: unknown): void {
    if (left || setupFailed) return;
    setupFailed = true;
    stopAdmission?.();
    progress.remove();
    heading.textContent = 'Could not finish setup';
    status.textContent = errorMessageOf(error) || 'Home could not open on this device.';
    controls.replaceChildren(el('button.ds-btn', { type: 'button', onclick: () => location.reload() }, 'Try again'));
    card.replaceChildren(heading, status, controls, leaveLink);
  }

  try {
    const options = accountGet<SetupMethodsResponse>('./_tendril/account/access/setup');
    const recovery = import('@tendriller/kit/helpers/home-recovery');
    const owner = import('./home-session.ts').then(({ openHomeForSetup }) => openHomeForSetup());
    // The signed Home build has a stable dashboard entry. Fetch it while the
    // device opens, without running it before the choice is saved.
    const dashboard = document.querySelector('meta[name="home-dashboard-module"]');
    if (flow === 'home' && dashboard) {
      document.head.append(el('link', { rel: 'modulepreload', href: dashboard.getAttribute('content'), fetchpriority: 'low' }));
    }
    // Start the local owner while a new account finishes its recovery choice.
    // Key operations and passkey ceremonies still await the admitted Home device.
    const device: Promise<AdmittedHomeDevice | null> = owner.then(({ session, configuration }) => new Promise((resolve, reject) => {
      if (left || setupFailed) return resolve(null);
      const done = () => queueMicrotask(() => stopAdmission?.());
      stopAdmission = observeAdmission(session, state => {
        if (state?.phase === 'admitted' && state.administrator) {
          done();
          resolve({ session, configuration, logId: state.logId, enabled: state.homeRecoveryEnabled });
        } else if (state) {
          progress.remove();
          heading.textContent = state.phase === 'removed' ? 'Device removed' : 'Unlock your Personal Home';
          status.textContent = state.phase === 'removed' ? 'This device was removed from Home.' : 'Verify this device to continue.';
          controls.replaceChildren();
          if (state.homeRecoveryEnabled && state.phase !== 'removed') {
            controls.append(el('button.ds-btn', {
              type: 'button',
              onclick: async () => (await recovery).openHomeRecoveryDialog({ mode: 'open', configuration, session, logId: state.logId }),
            }, 'Recover Home'));
          }
          card.replaceChildren(heading, status, controls, leaveLink);
        }
      }, error => {
        done();
        reject(error);
      });
    }));
    device.catch(failed);
    const [methods, { openHomeRecoveryDialog }] = await Promise.all([options, recovery]);
    if (left || setupFailed) return;
    if (methods.accessMode === 'setting-up') {
      const current: Partial<AdmittedHomeDevice> = methods.initializing ? {} : ((await device) ?? {});
      if (left || setupFailed) return;
      let inbox: Promise<unknown> | undefined;
      const completed = await openHomeRecoveryDialog({
        mode: 'setup',
        container: card,
        initialMethod,
        destination,
        methods,
        continueLabel,
        ...current,
        getDevice: () => device,
        configuration: current.configuration || { serviceOrigin: finish.origin },
        onComplete(method: string) {
          // Prepare linking while the service records the chosen method.
          inbox ??= device.then(admitted => admitted?.session.extensions?.call('homeInbox.ensure', [])).catch(() => {});
          return accountPost('./_tendril/account/access/complete', { method });
        },
      });
      if (left || setupFailed) return;
      // The Home dashboard publishes its own inbox key after reading the
      // directory. Skipping setup must not block on a device still opening.
      if (!completed) return await leave();
      // Publish Home's inbox key before going on, so the pages the visitor came for, or goes straight
      // back to, link to Home on their own. Best effort and bounded: nothing waits long on it.
      const soon = (work: Promise<unknown> | undefined) => Promise.race([work, new Promise<void>(resolve => setTimeout(resolve, 8000))]);
      if (flow === 'home') {
        card.replaceChildren(heading, el('p.ds-muted', { role: 'status' }, 'Opening your directory…'), progress);
        await soon(inbox);
        return await leave();
      }
      card.replaceChildren(
        el('div.home-setup-progress', { ariaHidden: 'true' }, el('span.home-setup-dot')),
        el('h1', `Opening ${destination}`),
        el('p.ds-muted', { role: 'status' }, 'Finishing setup…'),
      );
      const programs = device.then(admitted => admitted?.session.extensions?.call('home.ready', [])).catch(() => {});
      await soon(Promise.all([inbox, programs]));
    }
    await leave();
  } catch (error) {
    failed(error);
  }
}

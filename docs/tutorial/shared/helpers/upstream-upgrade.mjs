// @tendriller/kit/helpers/upstream-upgrade — Agent-free fast-forward upgrade & diverged-merge prompt banner.
//
// Mounts a sleek, dismissible banner whenever a tracked upstream template Tendril (or Home bundle)
// publishes a verified newer release:
// - Unmodified (fast-forward eligible): 1-click "Upgrade now" applies the verified build in-browser
//   with zero bundler and zero agent, preserving all local encrypted state, devices & keys.
// - Diverged (local commits exist): hands off cleanly to an agent ("Ask agent to merge") or copies
//   the exact `tendril source merge-upstream <slug> --publish-preview` command.
// - Respects Paranoid Mode: direct client polling only when paranoid, untrusted host hints otherwise.
import { applyFastForwardUpgrade, createUpstreamWatcher } from '@tendriller/core/upstream';
import { badge, copyButton, el, icon, toast } from '../ui/design.mjs';

export function mountUpstreamUpdateBanner(container, {
  session,
  configuration = null,
  upstream = null,
  pageBaseUrl = null,
  slug = '',
  paranoid = false,
  encrypted = false,
  group = 'default',
  branch = 'main',
  fetcher = globalThis.fetch,
  onAskAgent = null,
  onUpgraded = null,
} = {}) {
  if (!container || !session) return { checkNow: async () => {}, destroy: () => {} };

  const slot = el('div.home-bounce-card', {
    role: 'region',
    'aria-label': 'Upstream template update',
    dataset: { upstreamBanner: '1' },
  });
  container.append(slot);

  let dismissedDigest = null;
  let upgrading = false;

  const baseUrl = pageBaseUrl
    || window.tendril?.identity?.base
    || `${location.origin}${location.pathname.replace(/\/_publications\/[^/]+\/.*$/u, '/').replace(/\/?$/u, '/')}`;

  function renderState(state) {
    if (!state || state.phase !== 'update-available' || !state.verified?.payload) {
      slot.replaceChildren();
      return;
    }
    const inspection = state.verified.payload;
    const digest = state.verified.digest;
    if (dismissedDigest && dismissedDigest === digest) {
      slot.replaceChildren();
      return;
    }

    const remote = inspection.remote;
    const versionLabel = remote?.version
      ? remote.version
      : remote?.revision != null ? `v${remote.revision}` : 'latest';
    const commitTag = remote?.sourceCommit ? remote.sourceCommit.slice(0, 7) : '';
    const cliCmd = `tendril source merge-upstream ${slug || '<slug>'} --preview-branch upgrade-upstream --publish-preview`;

    const dismissBtn = el('button.ds-btn.ghost.sm', {
      type: 'button',
      onclick: () => { dismissedDigest = digest; slot.replaceChildren(); },
    }, 'Later');

    const changelogEl = inspection.changelog?.length
      ? el('details.home-disclosure',
        el('summary', `View changes (${inspection.changelog.length})`),
        el('ul', { style: 'margin:.4rem 0 0;padding-left:1.2rem;font-size:.86rem' },
          inspection.changelog.slice(0, 8).map(line => el('li', line)),
        ),
      )
      : null;

    if (inspection.fastForwardEligible) {
      const statusText = el('span.ds-muted', { style: 'font-size:.84rem' });
      const upgradeBtn = el('button.ds-btn.sm', {
        type: 'button',
        dataset: { action: 'apply-upstream-ff' },
        onclick: async () => {
          if (upgrading) return;
          upgrading = true;
          upgradeBtn.disabled = true;
          try {
            const result = await applyFastForwardUpgrade(session, inspection, {
              fetcher,
              configuration,
              pageBaseUrl: baseUrl,
              encrypted,
              group,
              branch,
              onProgress: p => { statusText.textContent = p.message; },
            });
            toast(`Upgraded to ${versionLabel} — reloading…`);
            if (typeof onUpgraded === 'function') {
              await onUpgraded(result, inspection);
            } else {
              setTimeout(() => location.reload(), 600);
            }
          } catch (err) {
            toast(err?.message || 'Upgrade failed', { tone: 'danger' });
            statusText.textContent = err?.message || 'Upgrade failed.';
            upgradeBtn.disabled = false;
            upgrading = false;
          }
        },
      }, icon('sparkles'), el('span', 'Upgrade now'));

      slot.replaceChildren(
        el('div', { style: 'display:flex;align-items:center;gap:.5rem;flex-wrap:wrap' },
          badge(inspection.verified ? 'Verified upstream' : 'Upstream update', 'ok'),
          el('strong', `Update available: ${versionLabel}${commitTag ? ` (${commitTag})` : ''}`),
        ),
        el('p.ds-muted', { style: 'margin:0;font-size:.9rem' },
          'Your page has no conflicting local source changes. Apply the verified build in-place — all your encrypted data, devices, and keys stay intact.'),
        changelogEl,
        el('div.home-bounce-actions', upgradeBtn, dismissBtn, statusText),
      );
      return;
    }

    if (inspection.status === 'diverged') {
      const askBtn = typeof onAskAgent === 'function'
        ? el('button.ds-btn.sm', {
          type: 'button',
          dataset: { action: 'ask-agent-merge-upstream' },
          onclick: async () => {
            askBtn.disabled = true;
            try {
              await onAskAgent({ inspection, cliCmd, versionLabel, commitTag });
              toast('Asked agent to prepare upstream merge preview');
            } catch (err) {
              toast(err?.message || 'Could not notify agent', { tone: 'danger' });
            } finally { askBtn.disabled = false; }
          },
        }, icon('branch'), el('span', 'Ask agent to merge'))
        : null;

      slot.replaceChildren(
        el('div', { style: 'display:flex;align-items:center;gap:.5rem;flex-wrap:wrap' },
          badge(`${inspection.ahead} local · ${inspection.behind} upstream`, 'warn'),
          el('strong', `Upstream update available: ${versionLabel}`),
        ),
        el('p.ds-muted', { style: 'margin:0;font-size:.9rem' },
          'This page has local source customizations. Merge upstream into a preview branch (~upgrade-upstream/) with your coding agent before publishing to main.'),
        changelogEl,
        el('div.home-bounce-actions', askBtn, copyButton(cliCmd, { label: 'Copy merge command' }), dismissBtn),
      );
      return;
    }

    if (inspection.status === 'blocked') {
      const reasonCopy = inspection.blockedReason === 'blocked_by_seals'
        ? 'One or more reducers changed upstream are permanently sealed in $seals on this page.'
        : inspection.blockedReason === 'runtime_incompatible'
          ? 'This upstream release requires a newer Chronolog QuickJS runtime manifest.'
          : 'This upstream release cannot be applied automatically.';
      slot.replaceChildren(
        el('div', { style: 'display:flex;align-items:center;gap:.5rem;flex-wrap:wrap' },
          badge('Upgrade blocked', 'warn'),
          el('strong', `Upstream ${versionLabel} requires manual review`),
        ),
        el('p.ds-muted', { style: 'margin:0;font-size:.9rem' }, reasonCopy),
        el('div.home-bounce-actions', dismissBtn),
      );
    }
  }

  const watcher = createUpstreamWatcher(session, {
    upstream,
    configuration,
    pageBaseUrl: baseUrl,
    paranoid: Boolean(paranoid),
    fetcher,
    onState: renderState,
  });

  if (!paranoid) void watcher.pullHostHints();

  return {
    watcher,
    checkNow: () => watcher.checkNow(),
    destroy() {
      watcher.stop();
      slot.remove();
    },
  };
}

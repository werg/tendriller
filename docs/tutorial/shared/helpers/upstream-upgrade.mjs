// @tendriller/kit/helpers/upstream-upgrade — Agent-free fast-forward upgrade banner,
// sticky Published Branch View Preview Bar (`P~upgrade-*` / `#~upgrade-*`),
// 1-click append-only Rollback, and Boot-Failure Watchdog recovery.
//
// - Unmodified (or dry-run-verified additive reducer) downstream pages: 1-click "Upgrade now"
//   applies the verified build in-browser with zero bundler and zero agent, preserving all local
//   encrypted state, devices & keys, and arming a 45s boot-failure rollback watchdog.
// - Diverged (local commits or incompatible reducer migration): hands off cleanly to an agent
//   ("Ask agent to merge") or copies the exact `tendril source merge-upstream <slug> --publish-preview` command.
// - Viewing an `upgrade-*` preview branch: mounts a sticky Preview Bar with offline source diff,
//   1-click "Approve & land on main", and inline-confirmed "Discard preview".
// - Respects Paranoid Mode: direct client polling only when paranoid, untrusted host hints &
//   live WebSocket push frames otherwise.
import {
  applyFastForwardUpgrade,
  createUpstreamWatcher,
  detectActivePreviewBranch,
  discardPreviewBranch,
  inspectPreviewBranch,
  listRollbackTargets,
  markUpgradeHealthy,
  promotePreviewBranch,
  readUpgradeWatchdog,
  rollbackToRelease,
  verifyPinnedUpstream,
} from '@tendriller/core/upstream';
import { badge, copyButton, el, icon, toast } from '../ui/design.mjs';
import { askAbout, pageChat } from '../ui/ask.mjs';

/** @typedef {import('@tendriller/core/upstream').ApplicationSession & { readonly applicationId?: string }} UpgradeSession */
/** @typedef {import('@tendriller/core/upstream').UpstreamInspection} UpstreamInspection */
/** @typedef {NonNullable<Parameters<typeof applyFastForwardUpgrade>[2]>['configuration']} PageUpgradeConfiguration */

/** @param {string | null | undefined} pageBaseUrl @returns {string} */
function resolvePageBaseUrl(pageBaseUrl) {
  return pageBaseUrl
    || /** @type {{ tendril?: { identity?: { base?: string } } } | undefined} */ (/** @type {unknown} */ (globalThis.window))?.tendril?.identity?.base
    || `${location.origin}${location.pathname.replace(/\/_publications\/[^/]+\/.*$/u, '/').replace(/\/?$/u, '/')}`;
}

function navigateToMainBranch(/** @type {'explicit' | 'public' | 'confidential'} */ transport) {
  if (transport === 'confidential') {
    const cleanHash = location.hash.replace(/^#~[a-zA-Z0-9._-]+(?:\/|$)/u, '#/');
    location.hash = cleanHash || '#/overview';
    location.reload();
    return;
  }
  const cleanPath = location.pathname.replace(/~[a-zA-Z0-9._-]+(?:\/|$)/u, '');
  location.href = `${location.origin}${cleanPath || '/'}${location.search}`;
}

/**
 * Sticky Preview Bar for `P~upgrade-*` and `#~upgrade-*` Published Branch Views (Item 3).
 * Shows commits & changed files from `chronolog/source`, with 1-click "Approve & land on main"
 * and inline-confirmed "Discard preview" (never calls `window.confirm`).
 * @param {HTMLElement | null} container
 * @param {{
 *   session?: UpgradeSession | null,
 *   configuration?: PageUpgradeConfiguration | null,
 *   pageBaseUrl?: string | null,
 *   branch?: string | null,
 *   baseBranch?: string,
 *   encrypted?: boolean,
 *   group?: string,
 *   fetcher?: typeof fetch,
 *   onPromoted?: ((result: Awaited<ReturnType<typeof promotePreviewBranch>>) => unknown) | null,
 *   onDiscarded?: ((result: Awaited<ReturnType<typeof discardPreviewBranch>>) => unknown) | null,
 * }} [options]
 * @returns {{ refresh?: () => Promise<void>, destroy: () => void }}
 */
export function mountUpgradePreviewBar(container, {
  session,
  configuration = null,
  pageBaseUrl = null,
  branch = null,
  baseBranch = 'main',
  encrypted = false,
  group = 'default',
  fetcher = globalThis.fetch,
  onPromoted = null,
  onDiscarded = null,
} = {}) {
  if (!container || !session) return { destroy: () => {} };
  const detected = detectActivePreviewBranch({ branch });
  if (!detected) return { destroy: () => {} };

  const previewBranch = detected.name, transport = detected.transport;
  const baseUrl = resolvePageBaseUrl(pageBaseUrl);
  const appId = configuration?.applicationId || session?.applicationId || null;

  const bar = el('section.home-bounce-card', {
    role: 'region',
    'aria-label': `Upgrade preview: ${previewBranch}`,
    dataset: { upgradePreviewBar: previewBranch },
  });
  container.prepend(bar);

  let busy = false;
  let confirmingDiscard = false;

  async function render() {
    const info = await inspectPreviewBranch(/** @type {UpgradeSession} */ (session), { branch: previewBranch, baseBranch, encrypted, group }).catch(() => ({
      branch: previewBranch,
      baseBranch,
      release: null,
      commits: [],
      diffFiles: [],
    }));
    const statusText = el('span.ds-muted', { style: 'font-size:.84rem' });

    const approveBtn = el('button.ds-btn.sm', {
      type: 'button',
      dataset: { action: 'approve-preview-branch' },
      onclick: async () => {
        if (busy) return;
        busy = true;
        approveBtn.disabled = true;
        statusText.textContent = `Landing ${previewBranch} onto ${baseBranch}…`;
        try {
          const res = await promotePreviewBranch(/** @type {UpgradeSession} */ (session), {
            branch: previewBranch,
            targetBranch: baseBranch,
            encrypted,
            group,
            appId,
            pageBaseUrl: baseUrl,
            fetcher,
          });
          if(res.sourceWarning){statusText.textContent=res.sourceWarning;toast(res.sourceWarning,{tone:'warn'});return;}
          toast(`Published preview — opening ${baseBranch}…`);
          if (typeof onPromoted === 'function') await onPromoted(res);
          else setTimeout(() => navigateToMainBranch(transport), 500);
        } catch (err) {
          const message = /** @type {{ message?: string } | null | undefined} */ (err)?.message;
          toast(message || 'Could not promote preview branch', { tone: 'danger' });
          statusText.textContent = message || 'Promotion failed.';
          approveBtn.disabled = false;
          busy = false;
        }
      },
    }, icon('check'), el('span', 'Use this version'));

    const discardWrap = el('span', { style: 'display:inline-flex;align-items:center;gap:.4rem;flex-wrap:wrap' });
    const renderDiscardControl = () => {
      if (!confirmingDiscard) {
        discardWrap.replaceChildren(el('button.ds-btn.ghost.sm', {
          type: 'button',
          dataset: { action: 'discard-preview-branch' },
          onclick: () => { confirmingDiscard = true; renderDiscardControl(); },
        }, 'Discard preview'));
        return;
      }
      discardWrap.replaceChildren(
        el('span.ds-muted', { style: 'font-size:.84rem' }, 'Delete this preview? The current published page will stay as it is.'),
        el('button.ds-btn.danger.sm', {
          type: 'button',
          dataset: { action: 'confirm-discard-preview' },
          onclick: async () => {
            if (busy) return;
            busy = true;
            try {
              const res = await discardPreviewBranch(/** @type {UpgradeSession} */ (session), { branch: previewBranch, encrypted, group });
              if(res.sourceWarning){statusText.textContent=res.sourceWarning;toast(res.sourceWarning,{tone:'warn'});return;}
              toast(`Discarded ${previewBranch}`);
              if (typeof onDiscarded === 'function') await onDiscarded(res);
              else setTimeout(() => navigateToMainBranch(transport), 350);
            } catch (err) {
              toast(/** @type {{ message?: string } | null | undefined} */ (err)?.message || 'Could not discard preview', { tone: 'danger' });
              busy = false;
              confirmingDiscard = false;
              renderDiscardControl();
            }
          },
        }, 'Confirm discard'),
        el('button.ds-btn.ghost.sm', {
          type: 'button',
          onclick: () => { confirmingDiscard = false; renderDiscardControl(); },
        }, 'Cancel'),
      );
    };
    renderDiscardControl();

    const diffSummary = info.diffFiles.length > 0 || info.commits.length > 0
      ? el('details.home-disclosure',
          el('summary', `View changes (${info.diffFiles.length} file${info.diffFiles.length === 1 ? '' : 's'}${info.commits.length ? `, ${info.commits.length} commit${info.commits.length === 1 ? '' : 's'}` : ''})`),
          info.commits.length
            ? el('ul', { style: 'margin:.4rem 0;padding-left:1.2rem;font-size:.84rem' },
                info.commits.slice(0, 8).map(c => el('li', `${String(c.sha || '').slice(0, 7)} — ${c.message || /** @type {{ summary?: string }} */ (c).summary || 'commit'}`)),
              )
            : null,
          info.diffFiles.length
            ? el('ul', { style: 'margin:.35rem 0 0;padding-left:1.2rem;font-size:.82rem;font-family:var(--ds-mono)' },
                info.diffFiles.slice(0, 20).map(f => el('li', typeof f === 'string' ? f : `${f.status || 'M'} ${f.path || /** @type {{ file?: string }} */ (f).file || ''}`)),
              )
            : null,
        )
      : null;

    bar.replaceChildren(
      el('div', { style: 'display:flex;align-items:center;gap:.5rem;flex-wrap:wrap' },
        badge('Preview branch', 'info'),
        el('strong', `Previewing ${previewBranch}`),
        info.release?.revision != null ? badge(`rev ${info.release.revision}`, 'neutral') : null,
      ),
      el('p.ds-muted', { style: 'margin:0;font-size:.88rem' },
        'Try this preview with your real data. Changes to your data here also affect the current page. Choose Use this version to publish the update, or discard the preview.'),
      ...(diffSummary ? [diffSummary] : []),
      el('div.home-bounce-actions', approveBtn, discardWrap, statusText),
    );
  }

  void render();
  return {
    refresh: render,
    destroy: () => bar.remove(),
  };
}

/**
 * Mount a 1-click Rollback control (Item 4) inside a Device/Settings panel, listing the page log's
 * earlier releases of a branch (or a key group's private releases) + watchdog baseline.
 * @param {HTMLElement | null} container
 * @param {{
 *   session?: UpgradeSession | null,
 *   configuration?: PageUpgradeConfiguration | null,
 *   pageBaseUrl?: string | null,
 *   encrypted?: boolean,
 *   group?: string,
 *   branch?: string,
 *   fetcher?: typeof fetch,
 *   onRolledBack?: ((result: Awaited<ReturnType<typeof rollbackToRelease>>, target: import('@tendriller/core/upstream').RollbackTarget) => unknown) | null,
 * }} [options]
 */
export function mountRollbackControl(container, {
  session,
  configuration = null,
  pageBaseUrl = null,
  encrypted = false,
  group = 'default',
  branch = 'main',
  fetcher = globalThis.fetch,
  onRolledBack = null,
} = {}) {
  if (!container || !session) return { refresh: async () => {}, destroy: () => {} };
  const baseUrl = resolvePageBaseUrl(pageBaseUrl);
  const appId = configuration?.applicationId || session?.applicationId || null;
  const wrap = el('div', { dataset: { rollbackControl: '1' }, style: 'display:grid;gap:.5rem' });
  container.append(wrap);

  /** @type {string | null} */
  let confirmingRoot = null;
  let busy = false;

  /** @returns {Promise<void>} */
  async function refresh() {
    const targets = await listRollbackTargets(/** @type {UpgradeSession} */ (session), { branch, encrypted, group, appId }).catch(() => []);
    if (!targets.length) {
      wrap.replaceChildren(el('p.ds-muted', { style: 'margin:0;font-size:.86rem' }, 'No previous version is available to restore yet.'));
      return;
    }
    const list = el('ul', { style: 'list-style:none;margin:0;padding:0;display:grid;gap:.45rem' });
    for (const target of targets.slice(0, 6)) {
      const label = target.version || (target.revision != null ? `v${target.revision}` : 'Previous release');
      const isConfirming = confirmingRoot === target.treeRoot;
      const actionBox = isConfirming
        ? el('span', { style: 'display:inline-flex;gap:.35rem;align-items:center' },
            el('button.ds-btn.danger.sm', {
              type: 'button',
              dataset: { action: 'confirm-rollback' },
              onclick: async () => {
                if (busy) return;
                busy = true;
                try {
                  const res = await rollbackToRelease(/** @type {UpgradeSession} */ (session), target, { branch, encrypted, group, appId, pageBaseUrl: baseUrl, fetcher });
                  toast(`Reverted to ${label} — reloading…`);
                  if (typeof onRolledBack === 'function') await onRolledBack(res, target);
                  else setTimeout(() => location.reload(), 500);
                } catch (err) {
                  toast(/** @type {{ message?: string } | null | undefined} */ (err)?.message || 'Rollback failed', { tone: 'danger' });
                  busy = false;
                  confirmingRoot = null;
                  void refresh();
                }
              },
            }, `Confirm revert to ${label}`),
            el('button.ds-btn.ghost.sm', {
              type: 'button',
              onclick: () => { confirmingRoot = null; void refresh(); },
            }, 'Cancel'),
          )
        : el('button.ds-btn.secondary.sm', {
            type: 'button',
            dataset: { action: 'request-rollback' },
            onclick: () => { confirmingRoot = target.treeRoot; void refresh(); },
          }, `Revert to ${label}`);

      list.append(el('li', {
        style: 'display:flex;align-items:center;justify-content:space-between;gap:.6rem;flex-wrap:wrap;padding:.45rem .6rem;border:1px solid var(--ds-line);border-radius:10px',
      },
        el('div', { style: 'display:grid;gap:.1rem' },
          el('strong', { style: 'font-size:.88rem' }, label, target.fromWatchdog ? ' (pre-upgrade backup)' : ''),
          el('span.ds-muted', { style: 'font-size:.78rem;font-family:var(--ds-mono)' }, String(target.treeRoot).slice(0, 26) + '…'),
        ),
        actionBox,
      ));
    }
    wrap.replaceChildren(list);
  }

  void refresh();
  return { refresh, destroy: () => wrap.remove() };
}

/**
 * Boot-failure watchdog recovery CTA (Item 4): if an uncaught startup error occurs within 45s
 * of an upgrade, renders an immediate 1-click "Revert to previous version" action on the recovery UI.
 * @param {HTMLElement | null} container
 * @param {{
 *   session?: UpgradeSession | null,
 *   configuration?: PageUpgradeConfiguration | null,
 *   pageBaseUrl?: string | null,
 *   fetcher?: typeof fetch,
 *   onRolledBack?: ((result: Awaited<ReturnType<typeof rollbackToRelease>>, previous: import('@tendriller/core/upstream').RollbackRelease) => unknown) | null,
 * }} [options]
 */
export function mountBootRollbackPrompt(container, {
  session = null,
  configuration = null,
  pageBaseUrl = null,
  fetcher = globalThis.fetch,
  onRolledBack = null,
} = {}) {
  const appId = configuration?.applicationId || session?.applicationId || null;
  const wd = appId ? readUpgradeWatchdog(appId) : null;
  if (!container || !wd?.previousRelease?.treeRoot) return null;

  const baseUrl = resolvePageBaseUrl(pageBaseUrl);
  const prev = wd.previousRelease;
  const label = prev.version || (prev.revision != null ? `v${prev.revision}` : 'previous version');
  const status = el('span.ds-muted', { style: 'font-size:.84rem' });

  const btn = el('button.ds-btn.danger.sm', {
    type: 'button',
    dataset: { action: 'watchdog-rollback' },
    onclick: async () => {
      if (!session) {
        status.textContent = 'Reload once online or open Home recovery to restore the prior release.';
        return;
      }
      btn.disabled = true;
      status.textContent = `Reverting to ${label}…`;
      try {
        const res = await rollbackToRelease(session, prev, {
          branch: prev.branch || 'main',
          encrypted: Boolean(prev.encrypted),
          group: prev.group || 'default',
          appId,
          pageBaseUrl: baseUrl,
          fetcher,
        });
        toast(`Reverted to ${label} — reloading…`);
        if (typeof onRolledBack === 'function') await onRolledBack(res, prev);
        else setTimeout(() => location.reload(), 450);
      } catch (err) {
        status.textContent = /** @type {{ message?: string } | null | undefined} */ (err)?.message || 'Rollback failed.';
        btn.disabled = false;
      }
    },
  }, `Revert to ${label}`);

  const card = el('div.home-bounce-card', { role: 'alert', dataset: { upgradeWatchdogPrompt: '1' } },
    el('strong', 'Recent upgrade encountered a startup error'),
    el('p.ds-muted', { style: 'margin:0;font-size:.88rem' },
      `Your previous signed release (${label}) is still intact on the log. Revert safely in one click without losing data.`),
    el('div.home-bounce-actions', btn, status),
  );
  container.prepend(card);
  return card;
}

/** What an `ask` function is handed to have an agent prepare the update. @typedef {{ label: string, data: { versionLabel: string, command: string, previewBranch: string, page: string }, inspection: UpstreamInspection, cliCmd: string, versionLabel: string }} UpdateAskContext */
/**
 * @param {HTMLElement | null} container
 * @param {{
 *   session?: UpgradeSession | null,
 *   configuration?: PageUpgradeConfiguration | null,
 *   serviceOrigin?: string | null,
 *   upstream?: import('@tendriller/core/upstream').UpstreamSpec | null,
 *   pageBaseUrl?: string | null,
 *   slug?: string,
 *   paranoid?: boolean,
 *   encrypted?: boolean,
 *   group?: string,
 *   branch?: string,
 *   fetcher?: typeof fetch,
 *   ask?: boolean | ((context: UpdateAskContext) => unknown),
 *   onUpgraded?: ((result: Awaited<ReturnType<typeof applyFastForwardUpgrade>>, inspection: UpstreamInspection) => unknown) | null,
 *   onPromoted?: ((result: Awaited<ReturnType<typeof promotePreviewBranch>>) => unknown) | null,
 *   onDiscarded?: ((result: Awaited<ReturnType<typeof discardPreviewBranch>>) => unknown) | null,
 * }} [options]
 */
export function mountUpstreamUpdateBanner(container, {
  session,
  configuration = null,
  serviceOrigin = null,
  upstream = null,
  pageBaseUrl = null,
  slug = '',
  paranoid = false,
  encrypted = false,
  group = 'default',
  branch = 'main',
  fetcher = globalThis.fetch,
  ask = true,
  onUpgraded = null,
  onPromoted = null,
  onDiscarded = null,
} = {}) {
  if (!container || !session) return { checkNow: async () => {}, setServiceOrigin: () => {}, destroy: () => {} };

  const appId = configuration?.applicationId || session?.applicationId || null;
  if (appId) {
    // Mark any recently completed upgrade healthy once the page mounts cleanly.
    queueMicrotask(() => markUpgradeHealthy(appId));
  }

  // If currently viewing an `upgrade-*` Published Branch View, mount the sticky Preview Bar automatically.
  const previewBar = mountUpgradePreviewBar(container, {
    session,
    configuration,
    pageBaseUrl,
    baseBranch: branch,
    encrypted,
    group,
    fetcher,
    onPromoted,
    onDiscarded,
  });

  const slot = el('div.home-bounce-card', {
    role: 'region',
    'aria-label': 'Page updates',
    dataset: { upstreamBanner: '1' },
  });
  container.append(slot);
  const renderBanner=(/** @type {(Node | null | undefined)[]} */ ...nodes)=>slot.replaceChildren(...nodes.filter(node=>node!=null));

  /** @type {string | null | undefined} */
  let dismissedDigest = null;
  let upgrading = false;
  let currentServiceOrigin = serviceOrigin;
  /** @type {ReturnType<typeof createUpstreamWatcher> | null} */
  let activeWatcher = null;

  const baseUrl = resolvePageBaseUrl(pageBaseUrl);

  const checkAgain = () => el('button.ds-btn.secondary.sm', {
    type: 'button', onclick: () => { void activeWatcher?.checkNow().catch(() => {}); },
  }, 'Check again');
  function renderState(/** @type {import('@tendriller/core/upstream').UpstreamWatchState | null | undefined} */ state) {
    // Do not destroy an in-flight action or its feedback when the watcher refreshes.
    if (upgrading) return;
    if (state?.phase === 'error') {
      renderBanner(el('p', { role: 'status' }, 'We could not check for updates. You can keep using this page and try again when connected.'), checkAgain());
      return;
    }
    if (state?.phase === 'checking') {
      if (!slot.childElementCount) slot.append(el('p', { role: 'status' }, 'Checking for updates…'));
      return;
    }
    const inspection = state?.verified?.payload;
    const unfollowed = state?.phase === 'current' && inspection?.blockedReason === 'artifact_pin_required';
    if (!inspection || (state?.phase !== 'update-available' && !unfollowed)) {
      renderBanner();
      return;
    }
    const digest = state.verified.digest;
    if (dismissedDigest && dismissedDigest === digest) {
      renderBanner();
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
      onclick: () => { dismissedDigest = digest; renderBanner(); },
    }, 'Keep current version');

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
            const result = await applyFastForwardUpgrade(/** @type {UpgradeSession} */ (session), inspection, {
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
          } catch {
            toast('Update could not be completed. See the update panel to retry.', { tone: 'danger' });
            statusText.textContent = 'We could not confirm the update. Check your connection, then try again. Your saved data is still here.';
            upgradeBtn.disabled = false;
            upgrading = false;
          }
        },
      }, icon('sparkles'), el('span', 'Update page'));

      renderBanner(
        el('div', { style: 'display:flex;align-items:center;gap:.5rem;flex-wrap:wrap' },
          badge(inspection.verified ? 'Verified update' : 'Page update', 'ok'),
          el('strong', `Update available: ${versionLabel}${commitTag ? ` (${commitTag})` : ''}`),
        ),
        el('p.ds-muted', { style: 'margin:0;font-size:.9rem' },
          'Update this page while keeping your data and access settings. You can restore the previous version if needed.'),
        inspection.adoptsReleaseChannel && inspection.upstream?.releaseChannel
          ? el('p', { style: 'margin:0;font-size:.9rem', dataset: { adoptsReleaseChannel: '1' } },
            `With this update, your Home starts to follow the release log ${inspection.upstream.releaseChannel.logId.slice(0, 12)}…, which ${new URL(inspection.upstream.url).host} names. Later updates come only from that log.`)
          : null,
        changelogEl,
        el('div.home-bounce-actions', upgradeBtn, dismissBtn, statusText),
      );
      if (globalThis.location?.hash?.includes('upgrade-upstream=prompt')) {
        try { slot.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch {}
      }
      return;
    }

    if (inspection.status === 'diverged') {
      // "Ask" hands the update to an agent: by default through the page chat with the update attached,
      // or through the page's own hand-off when `ask` is a function.
      const askContext = {
        label: `Prepare the ${versionLabel} update`,
        data: { versionLabel, command: cliCmd, previewBranch: 'upgrade-upstream', page: baseUrl },
      };
      /** @type {((context: UpdateAskContext) => unknown) | null} */
      const handOff = typeof ask === 'function' ? ask : ask && pageChat() ? context => askAbout(context) : null;
      const askBtn = handOff
        ? el('button.ds-btn.sm', {
            type: 'button',
            dataset: { action: 'ask-agent-merge' },
            onclick: async () => {
              const button = /** @type {HTMLButtonElement} */ (askBtn);
              button.disabled = true;
              try {
                await handOff({ ...askContext, inspection, cliCmd, versionLabel });
                if (typeof ask === 'function') toast('Asked an agent to prepare the update as a preview.');
                else button.disabled = false;
              } catch (err) {
                toast(/** @type {{ message?: string } | null | undefined} */ (err)?.message || 'Could not reach an agent', { tone: 'danger' });
                button.disabled = false;
              }
            },
          }, icon('sparkles'), el('span', 'Ask agent to prepare update'))
        : null;

      const reasonDetail = 'This page has changes that need to be combined with the update. Ask its maintainer to prepare a preview you can review. You can keep using the current version.';
      const helpRequest = `Please prepare and test the ${versionLabel} update for ${baseUrl}. Keep our existing data and customizations, and send a preview for review before replacing the current page.`;

      renderBanner(
        el('div', { style: 'display:flex;align-items:center;gap:.5rem;flex-wrap:wrap' },
          badge('Customized page', 'warn'),
          el('strong', `Update ${versionLabel} needs preparation`),
        ),
        el('p.ds-muted', { style: 'margin:0;font-size:.9rem' }, reasonDetail),
        changelogEl,
        el('div.home-bounce-actions',
          askBtn,
          copyButton(helpRequest, { label: 'Copy request for maintainer' }),
          el('details', el('summary', 'Developer instructions'), copyButton(cliCmd, { label: 'Copy command' })),
          dismissBtn,
        ),
      );
      return;
    }

    // No release log to follow: nothing is offered, and a developer may still name a release
    if (unfollowed) {
      const pinInput = el('input.ds-input', {
        type: 'text',
        placeholder: 'Paste 64-char manifest SHA-256…',
        maxlength: 64,
        'aria-label': 'Release manifest SHA-256',
        style: 'font-family:monospace;font-size:.82rem;min-width:0;width:100%;box-sizing:border-box',
      });
      const pinStatus = el('span.ds-muted', { style: 'font-size:.84rem' });
      const verifyBtn = el('button.ds-btn.sm', {
        type: 'button',
        dataset: { action: 'verify-pin-upgrade' },
        onclick: async () => {
          const pin = pinInput.value.trim().toLowerCase();
          if (!/^[0-9a-f]{64}$/u.test(pin)) {
            pinStatus.textContent = 'Enter a valid 64-character lowercase SHA-256 hex digest.';
            return;
          }
          verifyBtn.disabled = true;
          pinStatus.textContent = 'Verifying release manifest hash…';
          try {
            const verified = await verifyPinnedUpstream(/** @type {UpgradeSession} */ (session), {
              upstream: inspection.upstream,
              pin,
              configuration,
              serviceOrigin: currentServiceOrigin,
              pageBaseUrl: baseUrl,
              fetcher,
            });
            const result = await applyFastForwardUpgrade(/** @type {UpgradeSession} */ (session), verified, {
              fetcher,
              configuration,
              pageBaseUrl: baseUrl,
              encrypted,
              group,
              branch,
              onProgress: p => { pinStatus.textContent = p.message; },
            });
            toast(`Verified & upgraded to ${versionLabel} — reloading…`);
            if (typeof onUpgraded === 'function') await onUpgraded(result, verified);
            else setTimeout(() => location.reload(), 600);
          } catch (err) {
            const message = /** @type {{ message?: string } | null | undefined} */ (err)?.message;
            pinStatus.textContent = message || 'Verification failed.';
            toast(message || 'Manifest verification failed', { tone: 'danger' });
            verifyBtn.disabled = false;
          }
        },
      }, icon('shield'), el('span', 'Verify & upgrade'));
      renderBanner(
        el('details', el('summary', 'Update by hand (developers)'),
          el('p', 'This page follows no release log, so it is offered no updates.'),
          el('p', 'Only use a manifest digest obtained through an independently trusted release channel.'),
          pinInput, verifyBtn, pinStatus),
      );
      return;
    }

    // A newer signed release this service does not serve yet: nothing to do but wait
    if (inspection.blockedReason === 'release_not_served') {
      renderBanner(
        el('div', { style: 'display:flex;align-items:center;gap:.5rem;flex-wrap:wrap' },
          badge('Update published', 'info'),
          el('strong', `Update ${versionLabel} is on its way`),
        ),
        el('p.ds-muted', { style: 'margin:0;font-size:.9rem' },
          'This update is published and verified, and this service does not offer it yet. Keep using the current version; it updates once the service has it.'),
        el('div.home-bounce-actions', checkAgain(), dismissBtn),
      );
      return;
    }

    // Blocked: the update does not meet this page’s safety settings
    const reasonText = 'The update does not meet this page’s safety settings. Ask its maintainer to review it.';
    renderBanner(
      el('div', { style: 'display:flex;align-items:center;gap:.5rem;flex-wrap:wrap' },
        badge('Upgrade blocked', 'danger'),
        el('strong', `Update ${versionLabel} needs a maintainer’s help`),
      ),
      el('p.ds-muted', { style: 'margin:0;font-size:.9rem' }, reasonText),
      el('div.home-bounce-actions', checkAgain(), dismissBtn),
    );
  }

  function startWatcher() {
    activeWatcher?.stop();
    activeWatcher = createUpstreamWatcher(/** @type {UpgradeSession} */ (session), {
      upstream,
      configuration,
      serviceOrigin: currentServiceOrigin,
      pageBaseUrl: baseUrl,
      paranoid,
      fetcher,
      onState: renderState,
    });
    if (!paranoid) {
      void activeWatcher.pullHostHints();
    }
  }

  startWatcher();

  return {
    checkNow: () => activeWatcher?.checkNow(),
    setServiceOrigin(/** @type {string | null | undefined} */ nextOrigin) {
      if (!nextOrigin || nextOrigin === currentServiceOrigin) return;
      currentServiceOrigin = nextOrigin;
      startWatcher();
    },
    destroy() {
      activeWatcher?.stop();
      previewBar.destroy();
      slot.remove();
    },
  };
}

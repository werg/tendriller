// SPDX-License-Identifier: MIT
// Instance customization, Shared VM directory stats, fork/claim flows, and agent-invite controller.

import { loadCachedPrivateMeta, saveCachedPrivateMeta } from './appearance.mjs';
import { closeDesktopDock } from './dock.mjs';
import { minimizeWelcome } from './desktop-shell.mjs';
import { toast } from './desktop-design.mjs';
import { clearSavedPrivateWindows } from './private-windows.mjs';

/**
 * Mount the Desktop VM customization, Shared VM hub, directory stats polling, and
 * Private -> Shared / Permanent VM promotion flows.
 */
export function createVmHubController(ctx) {
  const {
    $,
    activity,
    appearance,
    canWrite,
    configuration,
    ensureLocalSandboxBranch,
    getAdministrator,
    getRoomMeta,
    getSignInUrl,
    getWorkspaceReady,
    hasAccount,
    isPrivateMode,
    isTransitoryRoom,
    loadSharedRooms,
    localTrees,
    localWindows,
    onCustomPageTitle,
    onDirectoryStats,
    renderSharedVmStats,
    reportError,
    session,
    setRoomMeta,
    syncScopeButtons,
    syncWindows,
    updateRoomPills,
    warnOn,
    wmCommand,
  } = ctx;

  const linkPrefixMatch = /^\/s\/([A-Za-z0-9_-]+)\//u.exec(window.location.pathname);
  const tendrilBase = linkPrefixMatch ? `/s/${linkPrefixMatch[1]}/_tendril/` : '/_tendril/';
  let metaFormDirty = false;
  let sharedRoomsHub = null;

  for (const fieldId of ['instance-name', 'instance-description']) {
    $(fieldId)?.addEventListener('input', () => { metaFormDirty = true; });
  }

  const applyDesktopMeta = meta => {
    if (!meta || typeof meta !== 'object') return;
    appearance.applyMeta(meta);
    const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : '';
    const desc = typeof meta.description === 'string' ? meta.description.trim() : '';
    if (name) {
      const titleEl = $('title');
      if (titleEl) {
        titleEl.textContent = name;
        const heading = titleEl.closest('.sb-workspace');
        if (heading) heading.hidden = name.toLowerCase() === 'chronolog os';
      }
      if ($('widget-title')) $('widget-title').textContent = name;
      const pageTitle = name.toLowerCase() === 'chronolog os' ? 'Chronolog OS' : `${name} · Chronolog OS`;
      onCustomPageTitle(pageTitle);
      document.title = pageTitle;
    }
    if ($('widget-desc')) {
      // Without a description of its own, the widget follows the scope (page.mjs syncScopeButtons)
      $('widget-desc').dataset.custom = desc ? 'true' : '';
      $('widget-desc').textContent = desc || widgetScopeText(isPrivateMode() ? 'private' : 'shared');
    }
    const nameEl = $('instance-name');
    if (nameEl && !metaFormDirty && document.activeElement !== nameEl && name) nameEl.value = name;
    const descEl = $('instance-description');
    if (descEl && !metaFormDirty && document.activeElement !== descEl) descEl.value = desc;
  };

  const updateRoomMetaControls = () => {
    const roomMeta = getRoomMeta();
    const visBtn = $('instance-vis-toggle');
    if (visBtn && roomMeta) {
      visBtn.textContent = roomMeta.visibility === 'closed' ? 'Visibility: Closed (Invite only)' : 'Visibility: Open (Public)';
    }
    const copyUrl = () => roomMeta?.visibility === 'closed'
      ? (roomMeta.inviteUrl || location.href)
      : (roomMeta?.bareUrl || roomMeta?.inviteUrl || location.href);
    for (const btnId of ['session-copy-invite', 'instance-copy-invite']) {
      const btn = $(btnId);
      if (!btn) continue;
      btn.onclick = () => {
        const prev = btn.textContent;
        void navigator.clipboard?.writeText(copyUrl()).then(() => {
          btn.textContent = 'Copied ✓';
          setTimeout(() => { btn.textContent = prev; }, 1800);
        }).catch(() => {});
      };
    }
    syncScopeButtons();
    updateRoomPills();
  };

  const fetchRoomMeta = async () => {
    try {
      const res = await fetch(`${tendrilBase}room-meta`, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return null;
      const meta = await res.json();
      setRoomMeta(meta);
      updateRoomMetaControls();
      return meta;
    } catch { return null; }
  };

  const persistDesktopMeta = async partial => {
    const statusEl = $('instance-meta-status');
    const cur = appearance.currentMeta();
    const draftName = metaFormDirty ? $('instance-name')?.value : undefined;
    const draftDesc = metaFormDirty ? $('instance-description')?.value : undefined;
    const next = {
      name: (partial.name ?? draftName ?? cur.name ?? $('title')?.textContent ?? 'Chronolog OS').trim().slice(0, 100) || 'Chronolog OS',
      description: (partial.description ?? draftDesc ?? cur.description ?? '').trim().slice(0, 240),
      style: { ...(cur.style ?? {}), ...(partial.style ?? {}) },
    };
    if (partial.name !== undefined || partial.description !== undefined || metaFormDirty) metaFormDirty = false;
    applyDesktopMeta(next);
    if (isPrivateMode()) {
      saveCachedPrivateMeta(next);
      if (getWorkspaceReady()) {
        void ensureLocalSandboxBranch().submit({
          updates: [{ topic: 'wm', command: 'setDesktopMeta', input: { command: 'setDesktopMeta', arguments: { ...next, scope: 'private' } } }],
        }).catch(warnOn('Saving private desktop customization'));
      }
      if (statusEl) { statusEl.textContent = 'Saved locally ✓'; setTimeout(() => { if (statusEl.textContent === 'Saved locally ✓') statusEl.textContent = ''; }, 2000); }
      return;
    }
    try {
      if (canWrite()) await wmCommand('setDesktopMeta', next);
      const res = await fetch(`${tendrilBase}room-meta`, {
        method: 'PATCH',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: next.name, description: next.description, style: next.style }),
      });
      if (res.ok) {
        setRoomMeta(await res.json());
        updateRoomMetaControls();
      }
      if (statusEl) { statusEl.textContent = 'Synced to VM ✓'; setTimeout(() => { if (statusEl.textContent === 'Synced to VM ✓') statusEl.textContent = ''; }, 2000); }
    } catch (err) {
      if (statusEl) statusEl.textContent = err?.message ?? 'Could not save VM details';
    }
  };

  appearance.onStyleChange(style => { void persistDesktopMeta({ style }); });

  const metaForm = $('instance-meta-form');
  if (metaForm) {
    metaForm.addEventListener('submit', event => {
      event.preventDefault();
      void persistDesktopMeta({
        name: $('instance-name')?.value ?? '',
        description: $('instance-description')?.value ?? '',
      });
    });
  }

  const visToggleBtn = $('instance-vis-toggle');
  if (visToggleBtn) {
    visToggleBtn.addEventListener('click', async () => {
      const roomMeta = getRoomMeta();
      if (!roomMeta) return;
      const nextVis = roomMeta.visibility === 'closed' ? 'open' : 'closed';
      visToggleBtn.disabled = true;
      try {
        const res = await fetch(`${tendrilBase}room-meta`, {
          method: 'PATCH',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ visibility: nextVis }),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        setRoomMeta(await res.json());
        updateRoomMetaControls();
        toast(nextVis === 'open' ? 'Shared VM is now open and listed publicly' : 'Shared VM is now invite-only (private link)', { tone: 'ok' });
      } catch (err) {
        toast(err?.message ?? 'Could not change Shared VM visibility', { tone: 'warn' });
      } finally {
        visToggleBtn.disabled = false;
      }
    });
  }

  const resetPrivateBtn = $('instance-reset-private');
  if (resetPrivateBtn) {
    resetPrivateBtn.addEventListener('click', async () => {
      if (!confirm('Reset your Private VM? This clears your local persisted files, terminal state, and customizations in this browser.')) return;
      resetPrivateBtn.disabled = true;
      try {
        await activity.track('Private VM', () => ensureLocalSandboxBranch().reset(), { detail: 'Resetting your private VM…' });
        saveCachedPrivateMeta(null);
        clearSavedPrivateWindows();
        metaFormDirty = false;
        localTrees.clear();
        for (const id of [...localWindows.keys()]) localWindows.delete(id);
        appearance.applyMeta({ name: configuration?.params?.title ?? 'Chronolog OS Demo', description: '', style: { wallpaper: 'default', accent: 'emerald', theme: 'system', chrome: 'glass' } });
        if ($('title')) $('title').textContent = configuration?.params?.title ?? 'Chronolog OS Demo';
        if ($('instance-name')) $('instance-name').value = configuration?.params?.title ?? 'Chronolog OS Demo';
        if ($('instance-description')) $('instance-description').value = '';
        syncWindows();
        toast('Private VM reset to a fresh state', { tone: 'ok' });
      } catch (err) {
        toast(err?.message ?? 'Reset failed', { tone: 'warn' });
      } finally {
        resetPrivateBtn.disabled = false;
      }
    });
  }

  const directoryUrlForVms = () => {
    const parentOrigin = getRoomMeta()?.parentOrigin ?? configuration?.params?.parentOrigin;
    if (parentOrigin && parentOrigin !== location.origin) return `${parentOrigin}/_tendril/forks`;
    return `${tendrilBase}forks`;
  };

  const applyDirectoryForks = forks => {
    const list = Array.isArray(forks) ? forks.filter(f => f && f.publicRead !== false && f.visibility !== 'closed') : [];
    const totalOnline = list.reduce((sum, f) => sum + Math.max(0, Number(f.participants) || 0), 0);
    onDirectoryStats({ openVms: list.length, totalOnline });
    renderSharedVmStats();
  };

  let lastDirFetchAt = 0;
  const refreshSharedVmStats = async ({ force = false } = {}) => {
    if (document.hidden && !force) return;
    const now = Date.now();
    if (!force && now - lastDirFetchAt < 30_000) return;
    lastDirFetchAt = now;
    try {
      const url = directoryUrlForVms();
      const sameOrigin = new URL(url, location.href).origin === location.origin;
      const res = await fetch(url, { credentials: sameOrigin ? 'same-origin' : 'omit', cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      applyDirectoryForks(data.forks ?? []);
    } catch { /* silent background stats refresh */ }
  };

  setTimeout(() => { void refreshSharedVmStats(); }, 900);
  setInterval(() => { void refreshSharedVmStats(); }, 60_000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshSharedVmStats();
  });

  let forkProviderPromise = null;
  const getForkProvider = async () => {
    forkProviderPromise ??= import('@tendriller/core/browser-forks')
      .then(({ createBrowserPageForkProvider }) => createBrowserPageForkProvider({ session, configuration }))
      .catch(err => { forkProviderPromise = null; throw err; });
    return forkProviderPromise;
  };

  const promoteToSharedVm = async () => {
    const forkProvider = await getForkProvider();
    const name = ($('title')?.textContent?.trim() || 'My Shared VM').slice(0, 80);
    const style = appearance.currentStyle();
    return activity.track('Shared VM', () => forkProvider({
      requestId: `agent-vm-${crypto.randomUUID()}`,
      name: name === 'Chronolog Workspace' || name === 'Chronolog OS Demo' ? 'Agent Sandbox VM' : `${name} (Shared)`,
      description: 'Invite-only Shared VM ready for local coding agents.',
      mode: 'closed',
      starter: 'state',
      announce: false,
      publicRead: false,
      publicWrite: true,
      keepParentWriters: false,
      lifetime: 'ephemeral',
      transitory: true,
      carryPrivateState: isPrivateMode(),
      cleanWindows: true,
      visibility: 'closed',
      participantCap: 10,
      ...(style ? { style } : {}),
    }), { detail: 'Launching invite-only VM with your Private files…' });
  };

  const claimPermanentVm = async () => {
    const forkProvider = await getForkProvider();
    const baseName = ($('title')?.textContent?.trim() || 'My Chronolog OS').slice(0, 80);
    const style = appearance.currentStyle();
    return activity.track('Claim Permanent VM', () => forkProvider({
      requestId: `claim-vm-${crypto.randomUUID()}`,
      name: baseName === 'Chronolog Workspace' || baseName === 'Chronolog OS Demo' ? 'My Chronolog OS' : baseName,
      description: appearance.currentMeta()?.description || 'My permanent Chronolog OS VM.',
      mode: 'closed',
      starter: 'state',
      announce: false,
      publicRead: false,
      keepParentWriters: false,
      lifetime: 'ad_hoc',
      carryPrivateState: isPrivateMode(),
      cleanWindows: true,
      ...(style ? { style } : {}),
    }), { detail: 'Allocating permanent owned VM & carrying over files…' });
  };

  const createAgentInvite = async () => {
    const res = await fetch(`${tendrilBase}agents/join`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: getAdministrator() ? 'owner' : 'writer' }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `Could not create agent invite (HTTP ${res.status})`);
    return data;
  };

  // Settings → "Keep as my VM": the permanent owned copy (the fork provider opens it in a new tab)
  const claimVmBtn = $('instance-claim-vm');
  if (claimVmBtn) {
    claimVmBtn.addEventListener('click', async () => {
      // A permanent VM is owned by an account: without one, sign in first
      if (!hasAccount()) {
        const url = getSignInUrl();
        if (url) { location.href = url; return; }
      }
      claimVmBtn.disabled = true;
      try {
        await claimPermanentVm();
        toast('Your permanent VM is ready', { tone: 'ok' });
      } catch (err) {
        toast(err?.message || 'Could not keep this VM', { tone: 'warn' });
      } finally {
        claimVmBtn.disabled = false;
      }
    });
  }

  const openSharedRoomsHub = async () => {
    closeDesktopDock();
    if (!sharedRoomsHub) {
      const [{ mountSharedRooms }, forkProvider] = await activity.track('Shared VMs', () => Promise.all([
        loadSharedRooms(),
        getForkProvider(),
      ]), { detail: 'Opening Shared VMs…' });
      sharedRoomsHub = mountSharedRooms({
        getDirectoryUrl: directoryUrlForVms,
        createSharedFork: request => forkProvider(request),
        currentStyle: () => appearance.currentStyle(),
        currentName: () => $('title')?.textContent ?? configuration?.params?.title ?? 'Chronolog OS',
        isInSharedRoom: () => isTransitoryRoom(),
        isPrivateMode: () => isPrivateMode(),
        getRoomMeta: () => getRoomMeta(),
        onClaimPermanent: () => claimPermanentVm(),
        isSignedIn: hasAccount,
        getSignInUrl: () => getSignInUrl(),
        onDirectoryUpdate: applyDirectoryForks,
        activity,
      });
    }
    sharedRoomsHub.open();
  };

  // The status bar's session popover, palette, widget and context menu open it through page.mjs (openSharedVms)
  for (const triggerId of ['open-shared-rooms-drawer', 'hero-try-shared-vm', 'settings-open-rooms']) {
    const btn = $(triggerId);
    if (btn) btn.addEventListener('click', () => {
      if (triggerId === 'hero-try-shared-vm') minimizeWelcome();
      if (triggerId === 'settings-open-rooms') try { $('settings-pop')?.hidePopover?.(); } catch {}
      void openSharedRoomsHub().catch(reportError);
    });
  }

  // Apply initial room styling/metadata for a transitory Shared VM without yanking Welcome away.
  if (isTransitoryRoom()) {
    if (configuration?.params?.roomStyle || configuration?.params?.title || configuration?.params?.description) {
      applyDesktopMeta({
        name: configuration.params.title,
        description: configuration.params.description ?? '',
        style: configuration.params.roomStyle,
      });
    }
  } else if (loadCachedPrivateMeta()) {
    applyDesktopMeta(loadCachedPrivateMeta());
  }

  return {
    applyDesktopMeta,
    fetchRoomMeta,
    promoteToSharedVm,
    claimPermanentVm,
    createAgentInvite,
    openSharedRoomsHub,
    refreshSharedVmStats,
  };
}

export const widgetScopeText = scope => scope === 'private'
  ? 'Your private browser VM — files, terminals & theme persist locally.'
  : 'Live multiplayer Shared VM — collaborate in real time with everyone here.';

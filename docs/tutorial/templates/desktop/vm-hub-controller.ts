// SPDX-License-Identifier: MIT
// Instance customization, Shared VM directory stats, fork/claim flows, and agent-invite controller.
import type { createBrowserPageForkProvider } from '@tendriller/core/browser-forks';
import type { localProcessBranch } from '@tendriller/kit/helpers/local-sandbox';
import { loadCachedPrivateMeta, saveCachedPrivateMeta } from './appearance.ts';
import type { DesktopMeta, mountAppearance } from './appearance.ts';
import { closeDesktopDock } from './dock.ts';
import { minimizeWelcome } from './desktop-shell.ts';
import { copyWithFeedback, openDialog, toast } from './desktop-design.ts';
import { clearSavedPrivateWindows } from './private-windows.ts';
import type { RoomRequest, mountSharedRooms } from './shared-rooms.ts';
import type { DesktopContext, DesktopSession } from './page.ts';

export type { DesktopContext };
/** What the host answers about a Shared VM (`_tendril/room-meta`). */
export type RoomMeta = { visibility?: string; inviteUrl?: string; bareUrl?: string; parentOrigin?: string; participantCap?: number | null };
export type ForkProvider = ReturnType<typeof createBrowserPageForkProvider>;
export type ForkStyle = Parameters<ForkProvider>[0]['style'];
/** A Shared VM in the directory. */
export type DirectoryFork = { publicRead?: boolean; visibility?: string; participants?: unknown };
/** Elements of the Desktop's markup, which may be absent. */
export type Find = (id: string) => PageElement | null;
export type VmHubContext = Pick<DesktopContext, 'activity' | 'configuration' | 'reportError' | 'syncWindows' | 'wmCommand' | 'localWindows'> & {
  $: (id: string) => PageElement;
  appearance: ReturnType<typeof mountAppearance>;
  ensureLocalSandboxBranch: () => ReturnType<typeof localProcessBranch>;
  getAdministrator: () => boolean;
  getRoomMeta: () => RoomMeta | null;
  getSignInUrl: () => string | null | undefined;
  getWorkspaceReady: () => boolean;
  hasAccount: () => boolean;
  isPrivateMode: () => boolean;
  isTransitoryRoom: () => boolean;
  loadSharedRooms: () => Promise<typeof import('./shared-rooms.ts')>;
  localTrees: Map<string, unknown>;
  onCustomPageTitle: (title: string) => unknown;
  onDirectoryStats: (stats: { openVms: number; totalOnline: number }) => unknown;
  renderSharedVmStats: () => unknown;
  session: DesktopSession;
  setRoomMeta: (meta: RoomMeta) => unknown;
  syncScopeButtons: () => unknown;
  updateRoomPills: () => unknown;
  warnOn: (operation: string) => (error: unknown) => void;
};

/**
 * Mount the Desktop VM customization, Shared VM hub, directory stats polling, and
 * Private -> Shared / Permanent VM promotion flows.
 */
export function createVmHubController(ctx: VmHubContext) {
  const {
    $,
    activity,
    appearance,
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
  let sharedRoomsHub: ReturnType<typeof mountSharedRooms> | null = null;

  for (const fieldId of ['instance-name', 'instance-description']) {
    $(fieldId)?.addEventListener('input', () => { metaFormDirty = true; });
  }

  const applyDesktopMeta = (meta: { name?: unknown; description?: unknown; style?: unknown } | null | undefined) => {
    if (!meta || typeof meta !== 'object') return;
    appearance.applyMeta(meta as DesktopMeta);
    const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : '';
    const desc = typeof meta.description === 'string' ? meta.description.trim() : '';
    if (name) {
      const titleEl = $('title');
      if (titleEl) {
        titleEl.textContent = name;
        const heading = titleEl.closest('.sb-workspace');
        if (heading) heading.hidden = name.toLowerCase() === 'chronolog os';
      }
      const pageTitle = name.toLowerCase() === 'chronolog os' ? 'Chronolog OS' : `${name} · Chronolog OS`;
      onCustomPageTitle(pageTitle);
      document.title = pageTitle;
    }
    const nameButton = $('sb-desktop-name');
    if (nameButton) nameButton.title = desc || 'Name, description & look of this desktop';
    const nameEl = $('instance-name');
    if (nameEl && !metaFormDirty && document.activeElement !== nameEl && name) nameEl.value = name;
    const descEl = $('instance-description');
    if (descEl && !metaFormDirty && document.activeElement !== descEl) descEl.value = desc;
  };

  const updateRoomMetaControls = () => {
    const roomMeta = getRoomMeta();
    const visBtn = $('instance-vis-toggle');
    if (visBtn && roomMeta) {
      visBtn.textContent = roomMeta.visibility === 'closed' ? 'Visibility: Invite-only (link)' : 'Visibility: Public (listed)';
    }
    const copyUrl = () => {
      const current = getRoomMeta();
      return current?.visibility === 'closed'
        ? (current.inviteUrl || location.href)
        : (current?.bareUrl || current?.inviteUrl || location.href);
    };
    const copyBtn = $('session-copy-invite');
    if (copyBtn) copyBtn.onclick = () => void copyWithFeedback(copyBtn, copyUrl());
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

  // The customization form's status line says a save worked, and clears itself a moment later
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  const saved = (text: string) => {
    const statusEl = $('instance-meta-status');
    if (!statusEl) return;
    statusEl.textContent = text;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { if (statusEl.textContent === text) statusEl.textContent = ''; }, 2000);
  };

  const persistDesktopMeta = async (partial: { name?: string; description?: string; style?: object }) => {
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
        }).catch(warnOn('Saving personal desktop customization'));
      }
      saved('Saved locally ✓');
      return;
    }
    // Not private: this visitor writes to the Shared VM (page.mjs sharedScope)
    try {
      await wmCommand('setDesktopMeta', next);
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
      saved('Synced to VM ✓');
    } catch (err) {
      clearTimeout(statusTimer);
      const statusEl = $('instance-meta-status');
      if (statusEl) statusEl.textContent = (err as Error | undefined)?.message ?? 'Could not save VM details';
    }
  };

  appearance.onStyleChange(style => { void persistDesktopMeta({ style }); });

  const metaForm = $('instance-meta-form');
  if (metaForm) {
    // Saved as a field is left, or with Enter
    const save = () => {
      if (metaFormDirty) void persistDesktopMeta({ name: $('instance-name')?.value ?? '', description: $('instance-description')?.value ?? '' });
    };
    metaForm.addEventListener('submit', event => { event.preventDefault(); save(); });
    metaForm.addEventListener('change', save);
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
        toast(nextVis === 'open' ? 'Shared VM is now Public (listed in Shared VMs)' : 'Shared VM is now Invite-only (unlisted; link required)', { tone: 'ok' });
      } catch (err) {
        toast((err as Error | undefined)?.message ?? 'Could not change Shared VM visibility', { tone: 'warn' });
      } finally {
        visToggleBtn.disabled = false;
      }
    });
  }

  const resetPrivateBtn = $('instance-reset-private');
  if (resetPrivateBtn) {
    resetPrivateBtn.addEventListener('click', async () => {
      const msg = document.createElement('p');
      msg.textContent = 'Reset your Personal desktop? This clears your browser-local files, terminal state, and customizations.';
      const { closed } = openDialog({
        title: 'Reset Personal desktop?',
        body: [msg],
        actions: [
          { text: 'Cancel', value: 'cancel' },
          { text: 'Reset desktop', variant: 'danger', value: 'confirm' },
        ],
      });
      if ((await closed) !== 'confirm') return;
      resetPrivateBtn.disabled = true;
      try {
        await activity.track('Personal desktop', () => ensureLocalSandboxBranch().reset(), { detail: 'Resetting your personal desktop…' });
        saveCachedPrivateMeta(null);
        clearSavedPrivateWindows();
        metaFormDirty = false;
        localTrees.clear();
        localWindows.clear();
        const title = configuration?.params?.title ?? 'Chronolog OS Demo';
        appearance.applyMeta({ name: title, description: '', style: { wallpaper: 'default', accent: 'emerald', theme: 'system', chrome: 'glass' } });
        if ($('title')) $('title').textContent = title;
        if ($('instance-name')) $('instance-name').value = title;
        if ($('instance-description')) $('instance-description').value = '';
        syncWindows();
        toast('Personal desktop reset to a fresh state', { tone: 'ok' });
      } catch (err) {
        toast((err as Error | undefined)?.message ?? 'Reset failed', { tone: 'warn' });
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

  const applyDirectoryForks = (forks: unknown) => {
    const list = Array.isArray(forks) ? (forks as DirectoryFork[]).filter(f => f && f.publicRead !== false && f.visibility !== 'closed') : [];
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

  const saveData = Boolean((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData);
  if (!saveData) setTimeout(() => { void refreshSharedVmStats(); }, 3_500);
  // A returning tab asks again itself (below); this keeps a window left open from going stale
  setInterval(() => { void refreshSharedVmStats(); }, 5 * 60_000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshSharedVmStats();
  });

  let forkProviderPromise: Promise<ForkProvider> | null = null;
  const getForkProvider = async () => {
    forkProviderPromise ??= import('@tendriller/core/browser-forks')
      .then(({ createBrowserPageForkProvider }) => createBrowserPageForkProvider(({ session, configuration } as unknown) as Parameters<typeof createBrowserPageForkProvider>[0])) // the page session and its configuration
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
      ...(style ? { style: style as ForkStyle } : {}), // normalized by appearance.mjs
    }), { detail: 'Launching invite-only Shared VM with your local files…' });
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
      ...(style ? { style: style as ForkStyle } : {}),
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
        toast((err as Error | undefined)?.message || 'Could not keep this VM', { tone: 'warn' });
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
        createSharedFork: (request: RoomRequest) => forkProvider(request as Parameters<ForkProvider>[0]), // the dialog builds a valid request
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
  for (const triggerId of ['open-shared-rooms-drawer', 'hero-try-shared-vm']) {
    const btn = $(triggerId);
    if (btn) btn.addEventListener('click', () => {
      if (triggerId === 'hero-try-shared-vm') minimizeWelcome();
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
  } else {
    applyDesktopMeta(loadCachedPrivateMeta());
  }

  return {
    applyDesktopMeta,
    fetchRoomMeta,
    promoteToSharedVm,
    createAgentInvite,
    openSharedRoomsHub,
  };
}

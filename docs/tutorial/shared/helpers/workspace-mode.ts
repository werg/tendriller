// Unified mode classification, boot stage labels, and failure copy shared across Tendriller apps.
// Keeps the three distinct workspace states unambiguous everywhere in the UI:
// - 'personal': saved only in this browser (nobody else sees it)
// - 'shared-link': live Shared VM, unlisted / invite-only (only people with the link)
// - 'shared-open': live Shared VM, public / listed in Shared VMs

export type WorkspaceKind = 'personal' | 'shared-link' | 'shared-open';
export type RoomVisibility = 'open' | 'closed' | null;

export interface ModeConfigLike {
  readonly transitoryRoom?: boolean;
  readonly privateLog?: boolean;
  readonly forkHandoff?: unknown;
  readonly params?: Readonly<Record<string, unknown>> | null;
}

export interface RoomMetaLike {
  readonly visibility?: string | null;
  readonly transitory?: boolean;
  readonly participantCap?: number | null;
}

export interface WorkspaceModeInfo {
  readonly kind: WorkspaceKind;
  readonly vmScope: 'private' | 'shared';
  readonly dataOsMode: 'private' | 'shared';
  readonly sharedWrite: boolean;
  readonly readOnlyInShared: boolean;
  readonly visibility: RoomVisibility;
  readonly transitory: boolean;
  readonly chipLabel: string;
  readonly chipCue: string;
  readonly openingPrefix: string;
  readonly popoverTitle: string;
  readonly welcomeScope: string;
  readonly drawerNote: string;
  readonly settingsContext: string;
  readonly nameLabel: string;
}

/** True only for an ephemeral (unowned) transitory Shared VM. */
export function isTransitoryRoomConfig(config?: ModeConfigLike | null, roomMeta?: RoomMetaLike | null): boolean {
  return Boolean(
    roomMeta?.transitory === true
    || config?.transitoryRoom === true
    || config?.params?.transitoryRoom === true,
  );
}

/** True when this page is explicitly configured to open as a Shared VM (public or invite-only). */
export function isSharedRoomConfig(config?: ModeConfigLike | null, roomMeta?: RoomMetaLike | null): boolean {
  return Boolean(isTransitoryRoomConfig(config, roomMeta) || config?.params?.initialScope === 'shared');
}

/** True for a landing demo page whose non-admin visitors start in a personal browser-local desktop. */
export function isPrivateFirstDemoConfig(config?: ModeConfigLike | null, roomMeta?: RoomMetaLike | null): boolean {
  return config?.params?.demoMode === true && !isSharedRoomConfig(config, roomMeta);
}

/** Visibility of a Shared VM: 'closed' (invite-only link), 'open' (public/listed), or null if unknown. */
export function roomVisibilityOf(config?: ModeConfigLike | null, roomMeta?: RoomMetaLike | null): RoomVisibility {
  const fromMeta = roomMeta?.visibility;
  if (fromMeta === 'closed' || fromMeta === 'open') return fromMeta;
  const fromParams = config?.params?.roomVisibility;
  if (fromParams === 'closed' || fromParams === 'open') return fromParams;
  if (config?.privateLog === true) return 'closed';
  return null;
}

/** Short label describing the workspace kind from configuration alone (used while booting). */
export function openingPrefixForConfig(config?: ModeConfigLike | null, roomMeta?: RoomMetaLike | null): string {
  if (isSharedRoomConfig(config, roomMeta)) {
    return roomVisibilityOf(config, roomMeta) === 'closed' ? 'Invite-only Shared VM' : 'Public Shared VM';
  }
  if (isPrivateFirstDemoConfig(config, roomMeta)) return 'Personal desktop';
  if (config?.privateLog === true) return 'Invite-only Shared VM';
  return 'Workspace';
}

export interface ResolveWorkspaceModeInput {
  readonly configuration?: ModeConfigLike | null;
  readonly roomMeta?: RoomMetaLike | null;
  readonly workspaceReady?: boolean;
  readonly canWrite?: boolean;
  readonly administrator?: boolean;
  readonly inPrivateFork?: boolean;
  readonly publicWorkspace?: boolean;
}

/**
 * Determine the effective workspace kind, write scope, DOM dataset mode, and consistent copy.
 */
export function resolveWorkspaceMode({
  configuration = null,
  roomMeta = null,
  workspaceReady = false,
  canWrite = false,
  administrator = false,
  inPrivateFork = false,
  publicWorkspace = false,
}: ResolveWorkspaceModeInput = {}): WorkspaceModeInfo {
  const transitory = isTransitoryRoomConfig(configuration, roomMeta);
  const sharedConfig = isSharedRoomConfig(configuration, roomMeta);
  const privateFirst = isPrivateFirstDemoConfig(configuration, roomMeta);
  const visibility = roomVisibilityOf(configuration, roomMeta);
  const sharedKind: WorkspaceKind = visibility === 'closed'
    ? 'shared-link'
    : visibility === 'open' || configuration?.privateLog === false || publicWorkspace
      ? 'shared-open'
      : 'shared-link';

  if (inPrivateFork) {
    return {
      kind: 'personal',
      vmScope: 'private',
      dataOsMode: 'private',
      sharedWrite: false,
      readOnlyInShared: false,
      visibility,
      transitory,
      chipLabel: 'Personal',
      chipCue: 'Local',
      openingPrefix: 'Personal fork',
      popoverTitle: 'Personal fork (this browser)',
      welcomeScope: 'This fork stays in this browser only. Nobody else sees it.',
      drawerNote: 'Apps open locally in this browser fork.',
      settingsContext: 'Personal fork · Changes stay in this browser only',
      nameLabel: 'Desktop name',
    };
  }

  const vmScope: 'private' | 'shared' = !canWrite
    ? 'private'
    : sharedConfig
      ? 'shared'
      : privateFirst && !administrator
        ? 'private'
        : 'shared';

  // Before the workspace opens nothing says yet whether this device may write: a shared VM is named, not called read-only
  const connecting = sharedConfig && !workspaceReady;
  const readOnlyInShared = sharedConfig && workspaceReady && !canWrite;
  const kind: WorkspaceKind = vmScope === 'shared' || connecting || readOnlyInShared ? sharedKind : 'personal';

  if (kind === 'shared-link') {
    return {
      kind,
      vmScope,
      dataOsMode: 'shared',
      sharedWrite: vmScope === 'shared',
      readOnlyInShared,
      visibility: 'closed',
      transitory,
      chipLabel: 'Invite-only VM',
      chipCue: readOnlyInShared ? 'Read-only' : '',
      openingPrefix: 'Invite-only Shared VM',
      popoverTitle: 'Invite-only Shared VM',
      welcomeScope: connecting
        ? 'Unlisted Shared VM (people with the link). Connecting to shared workspace…'
        : readOnlyInShared
          ? 'Unlisted Shared VM (people with the link). You have read-only access here; new windows stay in this browser.'
          : 'Unlisted Shared VM · only people with the invite link can join. Right-click an app to open it locally.',
      drawerNote: connecting ? 'Connecting to this invite-only Shared VM…' : readOnlyInShared
        ? 'Read-only in this invite-only Shared VM. Apps open locally in this browser.'
        : 'Apps open for everyone in this invite-only Shared VM. Right-click (or long-press) an app to open it locally.',
      settingsContext: 'Invite-only Shared VM · Unlisted · people with the link see changes',
      nameLabel: 'VM name',
    };
  }

  if (kind === 'shared-open') {
    return {
      kind,
      vmScope,
      dataOsMode: 'shared',
      sharedWrite: vmScope === 'shared',
      readOnlyInShared,
      visibility: 'open',
      transitory,
      chipLabel: 'Public Shared VM',
      chipCue: readOnlyInShared ? 'Read-only' : '',
      openingPrefix: 'Public Shared VM',
      popoverTitle: 'Public Shared VM',
      welcomeScope: connecting
        ? 'Public Shared VM (listed). Connecting to shared workspace…'
        : readOnlyInShared
          ? 'Public Shared VM (listed). You have read-only access here; new windows stay in this browser.'
          : 'Public Shared VM · anyone can join. Right-click an app to open it locally.',
      drawerNote: connecting ? 'Connecting to this public Shared VM…' : readOnlyInShared
        ? 'Read-only in this public Shared VM. Apps open locally in this browser.'
        : 'Apps open for everyone in this public Shared VM. Right-click (or long-press) an app to open it locally.',
      settingsContext: 'Public Shared VM · Listed publicly · everyone here sees changes',
      nameLabel: 'VM name',
    };
  }

  return {
    kind: 'personal',
    vmScope: 'private',
    dataOsMode: 'private',
    sharedWrite: false,
    readOnlyInShared: false,
    visibility,
    transitory,
    chipLabel: 'Personal',
    chipCue: 'Share',
    openingPrefix: 'Personal desktop',
    popoverTitle: 'Personal (this browser)',
    welcomeScope: 'Saved in this browser only — nobody else sees it. Launch a Public or Invite-only Shared VM anytime.',
    drawerNote: 'Apps open locally in this browser only.',
    settingsContext: 'Personal (this browser) · Only you see changes here',
    nameLabel: 'Desktop name',
  };
}

/** Whether initial auto-launch / private-window hydration should wait for access resolution. */
export function shouldDeferInitialLaunch({
  accessSettled,
  sharedConfig,
  privateFirstDemo,
}: {
  accessSettled: boolean;
  sharedConfig: boolean;
  privateFirstDemo: boolean;
}): boolean {
  if (!accessSettled) {
    // Only a non-admin landing demo is guaranteed personal before access returns;
    // wait on shared rooms and normal pages so we never spawn a local terminal in a Shared VM.
    return sharedConfig || !privateFirstDemo;
  }
  return false;
}

/** Turn Worker boot/handoff stages into concise, readable progress text. */
export function formatOpeningStage(stage?: string, elapsedMs = 0, isForkHandoff = false): string {
  const secs = elapsedMs >= 3_000 ? ` (${Math.floor(elapsedMs / 1_000)}s)` : '';
  switch (stage) {
    case 'creating-log': return `creating shared workspace log${secs}`;
    case 'waiting-for-source': return `waiting for source tab to send workspace${secs}`;
    case 'receiving-seed': return `receiving workspace copy from source tab${secs}`;
    case 'opening-seed': return `opening workspace copy${secs}`;
    default:
      if (isForkHandoff) return `preparing shared workspace copy${secs}`;
      return elapsedMs >= 4_000 ? `connecting to workspace${secs}` : 'connecting to workspace';
  }
}

/** Plain-English title & next step for fatal boot failures so errors are never masked behind silent loading. */
export function describeBootFailure(error: unknown): { title: string; next: string; code: string } {
  const err = error as { code?: unknown; message?: unknown; limit?: { kind?: string } } | null | undefined;
  const code = typeof err?.code === 'string' && err.code ? err.code : '';
  const rawMessage = typeof err?.message === 'string' && err.message ? err.message : String(error ?? '');
  if (err?.limit?.kind === 'hard-quota' || code === 'do_daily_quota_exceeded') {
    return {
      code: code || 'do_daily_quota_exceeded',
      title: 'Service quota reached.',
      next: 'The shared workspace is temporarily unavailable, but local personal apps still work in this browser.',
    };
  }
  if (code === 'PAGE_FORK_SOURCE_REQUIRED') {
    return {
      code,
      title: 'This new Shared VM has not received its starting copy yet.',
      next: 'Keep the tab that created it open and retry from Shared VMs, or return there and click Launch again.',
    };
  }
  if (code === 'PAGE_FORK_TRANSFER_INCOMPLETE') {
    return {
      code,
      title: 'Copying the workspace to this Shared VM timed out.',
      next: 'Keep both tabs open and try again from the source tab.',
    };
  }
  if (code === 'PAGE_FORK_TAB_CLOSED') {
    return {
      code,
      title: 'The new Shared VM tab closed before setup finished.',
      next: 'Launch it again or open the link while keeping this tab open.',
    };
  }
  if (code === 'PAGE_FORK_IDENTITY_MISMATCH') {
    return {
      code,
      title: 'The workspace copy did not match this Shared VM link.',
      next: 'Return to the source page and launch a fresh Shared VM.',
    };
  }
  if (code === 'WORKSPACE_SNAPSHOT_TIMEOUT') {
    return {
      code,
      title: 'The workspace did not finish initializing in time.',
      next: rawMessage || 'Reload to try again. If this is a newly created invite-only Shared VM, make sure its creator tab finished setup.',
    };
  }
  if (code === 'BOOT_TIMEOUT') {
    return {
      code,
      title: 'The workspace worker stopped responding.',
      next: 'Check your connection and reload the page to retry.',
    };
  }
  if (code === 'PAGE_LOG_MISSING' || /PAGE_LOG_MISSING/u.test(rawMessage)) {
    return {
      code: code || 'PAGE_LOG_MISSING',
      title: 'This workspace log could not be found.',
      next: 'The link may have expired or been removed.',
    };
  }
  return {
    code,
    title: 'Could not open this workspace.',
    next: rawMessage || 'Reload the page to try again.',
  };
}

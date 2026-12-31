// SPDX-License-Identifier: MIT
// Lazy-loaded `@` Mention Composer integration for Chronolog Desktop's Room Chat.
// Attaches `@tendriller/kit/ui/mention-composer` to the Room Chat composer textarea so people can
// autocomplete connected agents (`@handle`), collaborators, open windows (`@win:<id>`), and shared
// files (`@file:<path>`), attaching structured `mentions` metadata to outgoing messages via
// `window.tendril.chat.configure({ context })` without breaking existing chat consumers.

import type { RuntimeChat } from '@tendriller/core/contract';
import {
  attachMentionPicker,
  extractMentionRefs,
  type MentionCandidate,
  type MentionPickerHandle,
  type MentionRef,
} from '@tendriller/kit/ui/mention-composer';
import { displayTitle } from './desktop-icons.ts';
import type { DesktopWindow } from './desktop-store.ts';

export interface MentionPersonInput {
  readonly kind?: string;
  readonly handle?: string | null;
  readonly label?: string | null;
  readonly bio?: string | null;
}

export interface MentionFileEntry {
  readonly path: string;
  readonly size?: number;
}

export interface DesktopMentionSources {
  readonly people?: readonly MentionPersonInput[];
  readonly agents?: readonly { readonly handle?: string | null; readonly bio?: string | null }[];
  readonly relays?: { readonly cloud?: unknown; readonly local?: unknown } | null;
  readonly windows?: readonly DesktopWindow[];
  readonly files?: readonly MentionFileEntry[];
}

function sanitizeHandle(raw: string | null | undefined): string {
  return String(raw ?? '').trim().replace(/^@+/u, '').toLowerCase().replace(/[^a-z0-9_-]+/gu, '');
}

/** Pure builder producing autocomplete candidates for agents, people, open windows, and shared files. */
export function buildDesktopMentionCandidates({
  people = [],
  agents = [],
  relays = null,
  windows = [],
  files = [],
}: DesktopMentionSources): MentionCandidate[] {
  const out: MentionCandidate[] = [];
  const seenTokens = new Set<string>();
  const push = (candidate: MentionCandidate): void => {
    if (!candidate.token || seenTokens.has(candidate.token)) return;
    seenTokens.add(candidate.token);
    out.push(candidate);
  };

  // 1. Connected agents (roster + presence)
  for (const agent of agents) {
    const handle = sanitizeHandle(agent.handle);
    if (!handle) continue;
    push({
      kind: 'agent',
      id: handle,
      label: `@${handle}`,
      token: `@${handle}`,
      subtitle: agent.bio?.trim() || 'Connected agent',
    });
  }
  for (const person of people) {
    if (person.kind !== 'agent') continue;
    const handle = sanitizeHandle(person.handle || person.label);
    if (!handle) continue;
    push({
      kind: 'agent',
      id: handle,
      label: person.label?.trim() || `@${handle}`,
      token: `@${handle}`,
      subtitle: person.bio?.trim() || 'Connected agent',
    });
  }
  if (relays?.cloud) {
    push({ kind: 'agent', id: 'cloud', label: 'Cloud agent', token: '@cloud', subtitle: 'Workspace AI relay' });
  }
  if (relays?.local) {
    push({ kind: 'agent', id: 'local', label: 'Local agent', token: '@local', subtitle: 'Browser AI relay' });
  }

  // 2. Collaborators
  for (const person of people) {
    if (person.kind === 'agent') continue;
    const handle = sanitizeHandle(person.handle || person.label);
    if (!handle) continue;
    push({
      kind: 'person',
      id: handle,
      label: person.label?.trim() || `@${handle}`,
      token: `@${handle}`,
      subtitle: 'Collaborator',
    });
  }

  // 3. Open Desktop windows (`@win:<id>`)
  for (const win of windows) {
    const cleanId = String(win.id ?? '').replace(/[^A-Za-z0-9_.-]+/gu, '');
    if (!cleanId) continue;
    push({
      kind: 'window',
      id: win.id,
      label: displayTitle(win),
      token: `@win:${cleanId}`,
      subtitle: `${win.isLocal ? 'Local' : 'Shared'} · ${win.kind}`,
    });
  }

  // 4. Shared files (`@file:<path>`)
  for (const file of files) {
    const path = String(file.path ?? '').trim();
    if (!path || !path.startsWith('/') || /\s/u.test(path)) continue;
    const leaf = path.split('/').pop() || path;
    push({
      kind: 'file',
      id: path,
      label: leaf,
      token: `@file:${path}`,
      subtitle: path,
    });
  }

  return out;
}

export interface MountDesktopChatMentionsOptions {
  readonly chat: Pick<RuntimeChat, 'configure' | 'onOpenRequest'> & Partial<Pick<RuntimeChat, 'onChange'>>;
  readonly getPeople: () => readonly MentionPersonInput[];
  readonly getAgents: () => readonly { readonly handle?: string | null; readonly bio?: string | null }[];
  readonly getRelays: () => { readonly cloud?: unknown; readonly local?: unknown } | null;
  readonly getWindows: () => readonly DesktopWindow[];
  readonly listSharedFiles: () => Promise<readonly MentionFileEntry[]>;
}

export interface DesktopChatMentionsHandle {
  refreshFiles(): void;
  attachNow(): void;
  destroy(): void;
}

/**
 * Mount `attachMentionPicker` onto the Desktop Room Chat composer `<textarea class="composer-input">`
 * inside `<tendril-utility>`'s shadow root and keep outgoing chat `context.data.mentions` synced.
 */
export function mountDesktopChatMentions(options: MountDesktopChatMentionsOptions): DesktopChatMentionsHandle {
  let destroyed = false;
  let cachedFiles: readonly MentionFileEntry[] = [];
  let lastFilesRefreshAt = 0;
  let filesRefreshInFlight = false;
  let lastMentionKey = '';
  let activeField: HTMLTextAreaElement | null = null;
  let activePicker: MentionPickerHandle | null = null;
  let cleanupField: (() => void) | null = null;
  let shadowObserver: MutationObserver | null = null;
  let bodyObserver: MutationObserver | null = null;
  let observedShadow: ShadowRoot | null = null;

  const candidates = (): MentionCandidate[] => buildDesktopMentionCandidates({
    people: options.getPeople(),
    agents: options.getAgents(),
    relays: options.getRelays(),
    windows: options.getWindows(),
    files: cachedFiles,
  });

  const refreshFiles = (): void => {
    if (destroyed || filesRefreshInFlight) return;
    const now = Date.now();
    if (now - lastFilesRefreshAt < 4000 && cachedFiles.length > 0) return;
    filesRefreshInFlight = true;
    void options.listSharedFiles()
      .then(list => {
        if (destroyed) return;
        cachedFiles = list.slice(0, 80);
        lastFilesRefreshAt = Date.now();
      })
      .catch(() => {})
      .finally(() => { filesRefreshInFlight = false; });
  };

  const syncMentionsContext = (text: string): void => {
    const mentions: MentionRef[] = activePicker
      ? activePicker.extract(text)
      : extractMentionRefs(text, candidates());
    if (mentions.length === 0) {
      if (lastMentionKey !== '') {
        lastMentionKey = '';
        try { options.chat.configure({ context: null }); } catch { /* ignore */ }
      }
      return;
    }
    const key = mentions.map(m => `${m.kind}:${m.id}`).join('|');
    if (key === lastMentionKey) return;
    lastMentionKey = key;
    const label = mentions.map(m => m.token).join(', ').slice(0, 120);
    try {
      options.chat.configure({
        context: {
          label,
          data: { mentions },
        },
      });
    } catch { /* ignore */ }
  };

  const detachField = (): void => {
    cleanupField?.();
    cleanupField = null;
    activePicker?.destroy();
    activePicker = null;
    activeField = null;
  };

  const attachToTextarea = (field: HTMLTextAreaElement, root: ShadowRoot): void => {
    if (destroyed || field === activeField) return;
    detachField();
    activeField = field;
    const picker = attachMentionPicker(field, {
      candidates,
      onInsert: () => {
        syncMentionsContext(field.value);
      },
    });
    activePicker = picker;

    // Suppress the runtime chat modal's built-in handle-only `.mention-menu` so there is one unified
    // `@` dropdown (covering agents, people, windows, and files) with zero keydown conflicts.
    const suppressBuiltinMenu = (): void => {
      const builtinMenu = root.querySelector<HTMLElement>('.mention-menu');
      if (builtinMenu && !builtinMenu.hidden) builtinMenu.hidden = true;
    };

    const onInput = (): void => {
      suppressBuiltinMenu();
      if (field.value.includes('@')) refreshFiles();
      syncMentionsContext(field.value);
    };
    const onFocus = (): void => {
      refreshFiles();
    };
    field.addEventListener('input', onInput);
    field.addEventListener('focus', onFocus);
    suppressBuiltinMenu();
    if (field.value) syncMentionsContext(field.value);

    cleanupField = () => {
      field.removeEventListener('input', onInput);
      field.removeEventListener('focus', onFocus);
    };
  };

  const scan = (): void => {
    if (destroyed) return;
    const host = document.querySelector('tendril-utility');
    const root = host?.shadowRoot ?? null;
    if (!root) return;
    if (observedShadow !== root && typeof MutationObserver !== 'undefined') {
      shadowObserver?.disconnect();
      observedShadow = root;
      shadowObserver = new MutationObserver(() => scan());
      shadowObserver.observe(root, { childList: true, subtree: true });
    }
    const field = root.querySelector<HTMLTextAreaElement>('textarea.composer-input');
    if (field && field.isConnected) {
      attachToTextarea(field, root);
    } else if (activeField && !activeField.isConnected) {
      detachField();
    }
  };

  let lastMessageCount = -1;
  const offChange = options.chat.onChange?.(snap => {
    const count = snap.messages?.length ?? 0;
    if (lastMessageCount >= 0 && count !== lastMessageCount) {
      // A message was sent/received: reset dedupe key so repeating a mention in the next draft re-attaches cleanly.
      lastMentionKey = '';
      if (activeField?.value) syncMentionsContext(activeField.value);
    }
    lastMessageCount = count;
  }) ?? (() => {});

  const offOpen = options.chat.onOpenRequest(open => {
    if (open) {
      refreshFiles();
      queueMicrotask(scan);
      requestAnimationFrame(scan);
    }
  });

  if (typeof MutationObserver !== 'undefined' && document.body) {
    bodyObserver = new MutationObserver(() => {
      if (!observedShadow) scan();
    });
    bodyObserver.observe(document.body, { childList: true });
  }

  refreshFiles();
  scan();

  return {
    refreshFiles,
    attachNow: scan,
    destroy(): void {
      destroyed = true;
      offChange();
      offOpen();
      detachField();
      shadowObserver?.disconnect();
      bodyObserver?.disconnect();
      shadowObserver = null;
      bodyObserver = null;
      observedShadow = null;
    },
  };
}

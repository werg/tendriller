// "Who can see this": a read-only label for a topic or a key group.
//
//   import { mountVisibilityLabel } from '@tendriller/kit/helpers/visibility';
//   mountVisibilityLabel(document.querySelector('#journal-scope'), session, 'journal');
//   // -> "Only you", "You and Bob", "Everyone on this page", "Not shared with you"
//
// The answer comes from `session.groups.visibility(target)` (Chronolog): the current holders of
// the topic's key group, as far as this viewer may know. A viewer that does not hold the group
// learns nothing about who does. People are named from what the page already knows: the
// `names` option (account id -> display name, e.g. from the page's own member list) first, then
// the member's device label; this viewer's own account (and its devices) is "you".

import type { PageSession } from '@tendriller/core/page-session';

/**
 * A visibility target from a topic name or a `{ group }`.
 */
export function visibilityTarget(value: unknown): string | { group: string } | null {
  if (typeof value === 'string') return value;
  const group = value && typeof value === 'object' ? (value as { group?: unknown }).group : null;
  return typeof group === 'string' ? { group } : null;
}

const listOf = (items: readonly string[]): string => items.length <= 1 ? (items[0] ?? '')
  : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/**
 * A holder of a key group, as `groups.visibility` names it (session/log-admission.mjs).
 */
export interface GroupHolder {
  readonly publicKey?: string;
  readonly accountId?: string | null;
  readonly self?: boolean;
  readonly agent?: boolean;
  readonly owner?: boolean;
  readonly label?: string | null;
}

/**
 * What `session.groups.visibility(target)` answers. `members` is empty for a viewer outside the group.
 */
export interface Visibility {
  readonly everyone?: boolean;
  readonly canRead: boolean;
  readonly group?: string;
  readonly label?: string | null;
  readonly members: readonly GroupHolder[];
}

/** Display names by account id. */
export type AccountNames = Readonly<Record<string, string>>;

export interface VisibilityLabelOptions {
  names?: AccountNames;
  maxNames?: number;
}

export interface MountVisibilityLabelOptions {
  names?: AccountNames | (() => AccountNames | Promise<AccountNames>);
  maxNames?: number;
  refreshMs?: number;
}

/**
 * The words for a `visibility()` answer. `names`: `{ [accountId]: displayName }`. `maxNames`
 * caps the people named before "and N others".
 */
export function visibilityLabel(
  visibility: Visibility | null | undefined,
  { names = {}, maxNames = 3 }: VisibilityLabelOptions = {},
): string {
  if (!visibility) return '';
  if (visibility.everyone) return 'Everyone on this page';
  if (!visibility.canRead) return 'Not shared with you';
  const self = visibility.members.find(member => member.self);
  const selfAccount = self?.accountId ?? null;
  const people = new Map<string, string>();
  for (const member of visibility.members) {
    if (member.self || (selfAccount && member.accountId === selfAccount && !member.agent)) continue;
    const key = member.agent ? `agent:${member.accountId ?? (member.owner ? 'owner' : member.publicKey)}` : member.accountId ?? `key:${member.publicKey}`;
    if (people.has(key)) continue;
    const mine = member.agent && ((selfAccount && member.accountId === selfAccount) || (member.owner && self?.owner));
    const name = mine ? 'your agent'
      : member.accountId && names[member.accountId]
        ? member.agent ? `${names[member.accountId]}'s agent` : names[member.accountId]
        : member.agent
          ? member.owner ? 'the owner\'s agent' : 'an agent'
          : member.label && !/^(?:Browser device|Page creator)$/u.test(member.label) ? member.label : member.owner ? 'the owner' : 'someone';
    people.set(key, name ?? 'someone');
  }
  // People first, then agents.
  const others = [...people].sort(([a], [b]) => Number(a.startsWith('agent:')) - Number(b.startsWith('agent:'))).map(([, name]) => name);
  if (others.length === 0) return 'Only you';
  const shown = others.length > maxNames ? [...others.slice(0, maxNames - 1), `${others.length - maxNames + 1} others`] : others;
  return listOf(['You', ...shown]);
}

/**
 * Render the label into `element` (text plus a `title` naming the declared group, for its
 * holders) and keep it current while the page changes. Returns `stop()`.
 * @param target A topic name or a `{ group }`.
 */
export function mountVisibilityLabel(
  element: HTMLElement,
  session: Pick<PageSession, 'groups'> & { readonly onChange?: (listener: () => void) => unknown },
  target: unknown,
  { names = {}, maxNames = 3, refreshMs = 0 }: MountVisibilityLabelOptions = {},
): () => void {
  let stopped = false;
  const resolved = visibilityTarget(target);
  element.classList?.add('tendril-visibility');
  const render = async (): Promise<void> => {
    if (stopped || resolved === null || !session.groups) return;
    try {
      const value = (await session.groups.visibility(resolved)) as Visibility;
      const text = visibilityLabel(value, { names: typeof names === 'function' ? await names() : names, maxNames });
      element.textContent = text;
      element.dataset.visibility = value.everyone ? 'everyone' : value.canRead ? 'group' : 'hidden';
      if (value.canRead && !value.everyone && value.label) element.title = `Key group ${value.label}`;
    } catch { /* keep the last label */ }
  };
  void render();
  const unsubscribe = typeof session.onChange === 'function' ? session.onChange(() => void render()) : null;
  const timer = refreshMs > 0 ? setInterval(render, refreshMs) : null;
  return () => {
    stopped = true;
    if (typeof unsubscribe === 'function') unsubscribe();
    if (timer) clearInterval(timer);
  };
}

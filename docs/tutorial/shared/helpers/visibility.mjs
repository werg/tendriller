// "Who can see this": a read-only label for a topic, a key group or a sealed row cell.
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

const GROUP_BOX = 'chronolog-group-box/v1';

/** A visibility target from a topic name, a `{ group }`, or a sealed row cell (`chronolog-group-box/v1`). */
export function visibilityTarget(value) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.startsWith('{') && text.includes(GROUP_BOX)) { try { return visibilityTarget(JSON.parse(text)); } catch { return value; } }
    return value;
  }
  if (value && typeof value === 'object') {
    if (value.format === GROUP_BOX && typeof value.group === 'string') return value.registry === '$keys' || value.registry === undefined ? { group: value.group } : null;
    if (typeof value.group === 'string') return { group: value.group };
  }
  return null;
}

const listOf = items => items.length <= 1 ? (items[0] ?? '')
  : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;

/**
 * The words for a `visibility()` answer. `names`: `{ [accountId]: displayName }`. `maxNames`
 * caps the people named before "and N others".
 */
export function visibilityLabel(visibility, { names = {}, maxNames = 3 } = {}) {
  if (!visibility) return '';
  if (visibility.everyone) return 'Everyone on this page';
  if (!visibility.canRead) return 'Not shared with you';
  const self = visibility.members.find(member => member.self);
  const selfAccount = self?.accountId ?? null;
  const people = new Map();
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
    people.set(key, name);
  }
  // People first, then agents.
  const others = [...people].sort(([a], [b]) => Number(a.startsWith('agent:')) - Number(b.startsWith('agent:'))).map(([, name]) => name);
  if (others.length === 0) return 'Only you';
  const shown = others.length > maxNames ? [...others.slice(0, maxNames - 1), `${others.length - maxNames + 1} others`] : others;
  return listOf(['You', ...shown]);
}

/**
 * Render the label into `element` (text plus a `title` naming the group's declared policy for its
 * holders) and keep it current while the page changes. Returns `stop()`.
 */
export function mountVisibilityLabel(element, session, target, { names = {}, maxNames = 3, refreshMs = 0 } = {}) {
  let stopped = false;
  const resolved = visibilityTarget(target);
  element.classList?.add('tendril-visibility');
  const render = async () => {
    if (stopped || resolved === null) return;
    try {
      const value = await session.groups.visibility(resolved);
      const text = visibilityLabel(value, { names: typeof names === 'function' ? await names() : names, maxNames });
      element.textContent = text;
      element.dataset.visibility = value.everyone ? 'everyone' : value.canRead ? 'group' : 'hidden';
      if (value.policy?.label) element.title = `Key group ${value.policy.label}`;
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

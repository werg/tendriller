// SPDX-License-Identifier: MIT
// Agent chip, window activity badges, and participant list rendering for Chronolog Desktop.
import { createIcon } from './desktop-icons.mjs';

/** Someone in the live presence list, as far as it is drawn here. @typedef {{ kind?: string, label?: string | null, phase?: unknown, summary?: string | null, path?: unknown }} Participant */

const WORKING = new Set(['busy', 'running', 'committing', 'dispatching', 'analyzing', 'reviewing', 'loading', 'starting',
  'capturing', 'submitted', 'editing', 'writing', 'working']);
const WAITING = new Set(['listening', 'idle', 'ready', 'online', 'done', 'stored', 'prepared', 'captured']);
const TROUBLE = new Set(['error', 'blocked', 'uncertain', 'offline']);

/** One word for what an agent is doing: working, listening, needs attention, or its own phase. */
export function agentActivityWord(/** @type {Participant} */ person = {}) {
  const phase = String(person.phase ?? '').toLowerCase();
  if (WORKING.has(phase)) return 'working';
  if (WAITING.has(phase)) return 'listening';
  if (TROUBLE.has(phase)) return 'needs attention';
  return phase || 'connected';
}

/** The Desktop's one noun is "Shared VM": agents' own summaries still say "Room Chat". */
export function sharedVmWords(/** @type {unknown} */ text) {
  return String(text ?? '')
    .replace(/\bRoom Chat\b/gu, 'chat')
    .replace(/\broom chat\b/gu, 'chat')
    .replace(/\bRoom\b/gu, 'Shared VM')
    .replace(/\bworkspace\b/gu, 'Shared VM');
}

/** What an agent is doing in a sentence fragment: its summary, else its phase and path. */
export function agentDetail(/** @type {Participant} */ person = {}) {
  if (person.summary) return sharedVmWords(person.summary);
  return person.path ? `${agentActivityWord(person)} · ${person.path}` : agentActivityWord(person);
}

/**
 * Update the status bar's agent chip (shown only while an agent is here), its popover list, the
 * Follow toggle, and per-window agent badges from the live presence list.
 * `chip` is the button, `textEl` its label, `listEl` the popover's list, `followBtn` the toggle.
 * @param {object} options
 * @param {Participant[]} options.people
 * @param {boolean} options.sharedScope
 * @param {boolean} options.followAgent
 * @param {Map<string, { agentBadge?: HTMLElement | null }>} options.mounted by window id
 * @param {HTMLElement | null} [options.chip]
 * @param {HTMLElement | null} [options.textEl]
 * @param {HTMLElement | null} [options.listEl]
 * @param {HTMLElement | null} [options.followBtn]
 */
export function renderAgentPresenceBar({
  people,
  sharedScope,
  followAgent,
  mounted,
  chip,
  textEl,
  listEl,
  followBtn,
}) {
  const activeAgents = people.filter(p => p.kind === 'agent');
  if (chip && textEl) {
    if (!activeAgents.length || !sharedScope) {
      chip.hidden = true;
    } else {
      const primary = activeAgents[0];
      const extra = activeAgents.length > 1 ? ` +${activeAgents.length - 1}` : '';
      const word = agentActivityWord(primary);
      const label = `${primary.label ?? 'Agent'} · ${word}${extra}`;
      if (textEl.textContent !== label) textEl.textContent = label;
      chip.dataset.activity = word === 'working' ? 'working' : word === 'needs attention' ? 'trouble' : 'idle';
      chip.title = activeAgents.map(a => `${a.label ?? 'Agent'}: ${agentDetail(a)}`).join('\n');
      chip.setAttribute('aria-label', `Agent: ${label}`);
      chip.hidden = false;
    }
  }
  if (listEl) {
    listEl.replaceChildren(...activeAgents.map(a => {
      const li = document.createElement('li');
      li.className = 'agent-row';
      const name = document.createElement('strong');
      name.textContent = a.label ?? 'Agent';
      const what = document.createElement('small');
      what.textContent = agentDetail(a);
      li.append(createIcon('agent', a.label ?? 'Agent'), name, what);
      return li;
    }));
  }
  if (followBtn) {
    followBtn.setAttribute('aria-pressed', String(followAgent));
    followBtn.textContent = followAgent ? 'Following agent' : 'Follow agent';
  }
  for (const [winId, entry] of mounted.entries()) {
    if (!entry.agentBadge) continue;
    const touching = activeAgents.find(a =>
      a.path === winId
      || (winId === 'local-files' && typeof a.path === 'string' && (a.path.startsWith('/shared/') || a.path.startsWith('/src')))
      || (winId === 'local-preview' && typeof a.path === 'string' && (a.path.startsWith('/shared/app') || a.path.startsWith('/src'))));
    if (touching) {
      const text = `${touching.label ?? 'Agent'} · ${agentActivityWord(touching)}`;
      if (entry.agentBadge.dataset.text !== text) {
        entry.agentBadge.dataset.text = text;
        const label = document.createElement('span');
        label.textContent = text;
        entry.agentBadge.replaceChildren(createIcon('agent', touching.label ?? 'Agent'), label);
      }
      entry.agentBadge.title = agentDetail(touching);
      entry.agentBadge.hidden = false;
    } else {
      entry.agentBadge.hidden = true;
    }
  }
}

/** Render the people and agents in this Shared VM (the session popover's list). */
export function renderPresenceListEl(/** @type {HTMLElement | null | undefined} */ container, /** @type {Participant[]} */ people) {
  if (!container) return;
  if (!people.length) {
    container.textContent = 'Just you so far';
    return;
  }
  container.replaceChildren(...people.map(p => {
    const div = document.createElement('div');
    div.className = `presence-pill${p.kind === 'agent' ? ' agent' : ''}`;
    const label = p.label ?? (p.kind === 'agent' ? 'Agent' : 'Member');
    const name = document.createElement('span');
    name.textContent = `${label}: ${p.kind === 'agent' ? agentDetail(p) : sharedVmWords(p.summary ? `${p.phase} · ${p.summary}` : p.phase)}`;
    div.append(createIcon(p.kind === 'agent' ? 'agent' : 'rooms', label), name);
    return div;
  }));
}

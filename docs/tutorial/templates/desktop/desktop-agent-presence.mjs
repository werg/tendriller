// SPDX-License-Identifier: MIT
// Agent presence pill, window activity badges, and participant list rendering for Chronolog Desktop.

/**
 * Update the topbar agent-activity pill, follow toggle, and per-window agent badges
 * from the live presence list.
 */
export function renderAgentPresenceBar({
  people,
  sharedScope,
  followAgent,
  mounted,
  pill,
  textEl,
  followBtn,
}) {
  const activeAgents = people.filter(p => p.kind === 'agent');
  if (pill && textEl) {
    if (!activeAgents.length || !sharedScope) {
      pill.hidden = true;
    } else {
      const primary = activeAgents[0];
      const detail = primary.summary || (primary.path ? `${primary.phase} ${primary.path}` : primary.phase);
      const extra = activeAgents.length > 1 ? ` +${activeAgents.length - 1}` : '';
      textEl.textContent = `🤖 ${primary.label ?? 'Agent'} · ${detail}${extra}`;
      pill.title = activeAgents
        .map(a => `${a.label ?? 'Agent'}: ${a.phase}${a.path ? ` (${a.path})` : ''}${a.summary ? ` — ${a.summary}` : ''}`)
        .join('\n');
      pill.hidden = false;
    }
  }
  if (followBtn) {
    followBtn.setAttribute('aria-pressed', String(followAgent));
    followBtn.textContent = followAgent ? 'Following ✓' : 'Follow';
  }
  for (const [winId, entry] of mounted.entries()) {
    if (!entry.agentBadge) continue;
    const touching = activeAgents.find(a =>
      a.path === winId
      || (winId === 'local-files' && typeof a.path === 'string' && (a.path.startsWith('/shared/') || a.path.startsWith('/src')))
      || (winId === 'local-preview' && typeof a.path === 'string' && (a.path.startsWith('/shared/app') || a.path.startsWith('/src'))));
    if (touching) {
      entry.agentBadge.textContent = `🤖 ${touching.label ?? 'Agent'} · ${touching.summary || touching.phase}`;
      entry.agentBadge.hidden = false;
    } else {
      entry.agentBadge.hidden = true;
    }
  }
}

/** Render the participant & agent presence pill list in the Desktop sidebar/drawer. */
export function renderPresenceListEl(container, people) {
  if (!container) return;
  if (!people.length) {
    container.textContent = 'No remote activity yet';
    return;
  }
  container.replaceChildren(...people.map(p => {
    const div = document.createElement('div');
    div.className = `presence-pill${p.kind === 'agent' ? ' agent' : ''}`;
    div.textContent = `${p.kind === 'agent' ? '🤖' : '👤'} ${p.label ?? (p.kind === 'agent' ? 'Agent' : 'Member')}: ${p.phase}${p.summary ? ` · ${p.summary}` : ''}`;
    return div;
  }));
}

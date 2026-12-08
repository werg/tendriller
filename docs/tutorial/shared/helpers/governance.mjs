// Security-posture banner for page-log pages.
// Reads the page's admission state (`admission.state`, served by the page's owner extensions)
// and tells people plainly when the page deviates from the default: private, end-to-end
// encrypted, members only.

const BANNER_STYLE = `.tg-banner{display:flex;gap:.75rem;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;padding:.85rem 1.05rem;margin:.75rem 0;border-radius:16px;border:1px solid var(--ds-line,#d2dce6);background:var(--ds-surface,#f7fafc);color:var(--ds-ink,#102a43)}
.tg-banner[data-tone=warn]{border-color:color-mix(in srgb,var(--ds-warn,#c98810) 40%,var(--ds-line,#e5c387));background:color-mix(in srgb,var(--ds-warn,#c98810) 8%,var(--ds-surface,#fff8eb))}
.tg-banner[data-tone=info]{border-color:color-mix(in srgb,var(--ds-accent,#2b6cb0) 35%,var(--ds-line,#c6d9e8));background:color-mix(in srgb,var(--ds-accent,#2b6cb0) 6%,var(--ds-surface,#f0f7fc))}
.tg-banner>div{flex:1 1 16rem;min-width:0}
.tg-banner strong{font-weight:700}
.tg-banner-badge{display:inline-flex;align-items:center;padding:.2rem .6rem;border-radius:999px;font-size:.75rem;font-weight:700;background:var(--ds-surface-2,rgba(0,0,0,.08));white-space:nowrap}
.tg-banner p{margin:.25rem 0 0;font-size:.9rem;color:var(--ds-muted,inherit)}`;

/**
 * Describe this page's access model from its log: whether it has key groups (end-to-end
 * encrypted), whether it requires approval for every device (paranoid mode), this device's
 * role, and whether Hosted MCP is active. `session` is the page attachment (or anything with
 * `extensions.call`); a session without the admission extension reads as unknown.
 */
export async function describeGovernance(session, { hostedMcpCount = 0 } = {}) {
  let state = null;
  try { state = await session?.extensions?.call?.('admission.state', []) ?? null; } catch { state = null; }
  const hostedActive = Number(hostedMcpCount) > 0;
  if (!state) return Object.freeze({
    mode: 'unknown', privateLog: null, paranoid: false, canRead: false, canWrite: false, isAdmin: false, hostedMcpActive: hostedActive,
    deviatesFromDefaultPrivacy: false, tone: 'default', badge: 'Checking access', title: 'Checking who can open this page', securityNote: '',
  });
  const self = (state.members ?? []).find(m => m.self) ?? null;
  const privateLog = state.privateLog !== false;
  const base = {
    mode: state.paranoid ? 'paranoid' : 'attested',
    privateLog,
    paranoid: Boolean(state.paranoid),
    canRead: state.phase === 'admitted',
    canWrite: Boolean(self?.writer),
    isAdmin: Boolean(state.administrator),
    hostedMcpActive: hostedActive,
  };
  if (privateLog && hostedActive) return Object.freeze({ ...base,
    deviatesFromDefaultPrivacy: true, tone: 'info',
    badge: `Hosted MCP active (${hostedMcpCount})`,
    title: 'Private page, with your hosted assistant switched on',
    securityNote: 'Your data stays encrypted at rest. While your hosted assistant answers you, Tendriller’s servers unlock it in memory only (RAM during OAuth /mcp requests), so for that you trust Tendriller. Turn it off anytime in Page options → Agents & MCP → Hosted MCP.',
  });
  return Object.freeze({ ...base,
    deviatesFromDefaultPrivacy: !privateLog,
    tone: privateLog ? 'default' : 'warn',
    badge: privateLog ? (state.paranoid ? 'Private · Approval required' : 'Private · E2EE') : 'Unencrypted · Member-gated',
    title: privateLog ? 'Private page, end-to-end encrypted' : 'Members only, but not encrypted',
    securityNote: privateLog
      ? (state.paranoid ? 'Only people you let in can read it, and every new device waits for an administrator’s approval; Tendriller can’t read it.' : 'Only people you let in can read it; Tendriller can’t.')
      : 'Only signed-in members can open this page, but its data isn’t end-to-end encrypted. Don’t put secrets here.',
  });
}

/**
 * Mount a calm, accessible security-posture banner that stays hidden on standard
 * private pages and tells people when the page is not end-to-end encrypted or the owner's
 * opt-in Hosted MCP is active. It re-reads on every change the session reports.
 */
export function mountGovernanceBanner({ root, session, runtime = globalThis.window?.tendril, getHostedMcpCount, showDefault = false }) {
  if (!root || !session) return { update() {}, destroy() {} };
  if (typeof document !== 'undefined' && !document.getElementById('tg-banner-style')) {
    document.head?.append(Object.assign(document.createElement('style'), { id: 'tg-banner-style', textContent: BANNER_STYLE }));
  }
  const el = document.createElement('aside');
  el.className = 'tg-banner';
  el.setAttribute('role', 'note');
  el.setAttribute('aria-label', 'Page access and security model');
  const left = document.createElement('div');
  const title = document.createElement('strong');
  const note = document.createElement('p');
  left.append(title, note);
  const badge = document.createElement('span');
  badge.className = 'tg-banner-badge';
  el.append(left, badge);
  root.prepend(el);

  const countHosted = () => {
    if (typeof getHostedMcpCount === 'function') return Number(getHostedMcpCount()) || 0;
    const list = runtime?.agents?.list?.() ?? runtime?.agents?.roster?.agents ?? [];
    if (!Array.isArray(list)) return 0;
    return list.filter(a => a && (a.kind === 'hosted-mcp' || a.kind === 'hosted_mcp' || a.hosted === true || a.transport === 'hosted-mcp' || a.transport === 'hosted_mcp')).length;
  };

  const update = async () => {
    const info = await describeGovernance(session, { hostedMcpCount: countHosted() });
    const visible = showDefault || info.deviatesFromDefaultPrivacy;
    el.hidden = !visible;
    el.dataset.mode = info.mode;
    el.dataset.tone = info.tone;
    title.textContent = info.title;
    note.textContent = info.securityNote;
    badge.textContent = info.badge;
    return info;
  };

  void update();
  const off = typeof session.onChange === 'function' ? session.onChange(() => { void update(); }) : () => {};
  const offAgents = typeof runtime?.agents?.onChange === 'function' ? runtime.agents.onChange(() => update()) : () => {};
  return Object.freeze({
    element: el,
    update,
    destroy() { off(); offAgents(); el.remove(); },
  });
}


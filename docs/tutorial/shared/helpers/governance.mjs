// Security-posture banner for page-log pages.
// Reads the page's admission state (`admission.state`, served by the page's owner extensions)
// and tells people plainly when the page deviates from the default: private, encrypted,
// members only.

import { branded } from './brand.mjs';
import { useStyle } from '../ui/foundation.mjs';
const BANNER_STYLE = `.tg-banner{display:flex;gap:.75rem;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;padding:.85rem 1.05rem;margin:.75rem 0;border-radius:16px;border:1px solid var(--ds-line);background:var(--ds-surface);color:var(--ds-ink)}
.tg-banner[data-tone=warn]{border-color:color-mix(in srgb,var(--ds-warn) 40%,var(--ds-line));background:color-mix(in srgb,var(--ds-warn) 8%,var(--ds-surface))}
.tg-banner[data-tone=info]{border-color:color-mix(in srgb,var(--ds-accent) 35%,var(--ds-line));background:color-mix(in srgb,var(--ds-accent) 6%,var(--ds-surface))}
.tg-banner>div{flex:1 1 16rem;min-width:0}
.tg-banner strong{font-weight:700}
.tg-banner-badge{display:inline-flex;align-items:center;padding:.2rem .6rem;border-radius:999px;font-size:.75rem;font-weight:700;background:var(--ds-surface-2);white-space:nowrap}
.tg-banner p{margin:.25rem 0 0;font-size:.9rem;color:var(--ds-muted)}`;

/** The page attachment, or anything that answers its owner methods. @typedef {{ readonly extensions?: { call?(method: string, args: unknown[]): Promise<unknown> } | null }} GovernedSession */
/**
 * @typedef {object} GovernanceInfo
 * @property {'unknown' | 'paranoid' | 'attested'} mode
 * @property {boolean | null} privateLog Null while unknown.
 * @property {boolean} paranoid
 * @property {boolean} canRead
 * @property {boolean} canWrite
 * @property {boolean} isAdmin
 * @property {boolean} hostedMcpActive
 * @property {boolean} deviatesFromDefaultPrivacy
 * @property {'default' | 'info' | 'warn'} tone
 * @property {string} badge
 * @property {string} title
 * @property {string} securityNote
 */

/** What everyone may do on a page opened to them (`admission.state`'s `access`). @type {Record<string, string>} */
const OPEN_ACCESS = { read: 'Anyone can read', write: 'Anyone signed in can edit', 'write-anonymous': 'Anyone can edit' };

const ENCRYPTED_FOR = 'Its data is encrypted for the people you let in.';
/**
 * What the host could read of a private page, as far as its log says: a key the host keeps for it
 * (central access, on by default), or one it may keep to the Home that manages the page, which the
 * page cannot see.
 * @param {{ readonly centralAccess?: boolean, readonly homeSharing?: boolean }} state
 */
const hostKeyNote = state => branded(state.centralAccess !== false
  ? 'By default Tendriller keeps a key to it, so that your new devices open it at once, and could therefore read it. You can turn that off in Home, under Access to connected pages.'
  : state.homeSharing !== false
    ? 'Tendriller keeps no key of its own to it. If it keeps one to your Home, it could still read this page through Home.'
    : 'Tendriller keeps no key to it.');

/**
 * Describe this page's access model from its log: whether it has key groups (encrypted), whether it requires approval for every device (paranoid mode), this device's
 * role, and whether Hosted MCP is active. `session` is the page attachment (or anything with
 * `extensions.call`); a session without the admission extension reads as unknown.
 * @param {GovernedSession | null | undefined} session
 * @param {{ hostedMcpCount?: number }} [options]
 * @returns {Promise<Readonly<GovernanceInfo>>}
 */
export async function describeGovernance(session, { hostedMcpCount = 0 } = {}) {
  /** @type {import('@tendriller/core/log-admission').AdmissionState | null} */
  let state = null;
  try { state = /** @type {import('@tendriller/core/log-admission').AdmissionState | null} */ (await session?.extensions?.call?.('admission.state', []) ?? null); } catch { state = null; }
  const hostedActive = Number(hostedMcpCount) > 0;
  if (!state) return Object.freeze({
    mode: /** @type {const} */ ('unknown'), privateLog: null, paranoid: false, canRead: false, canWrite: false, isAdmin: false, hostedMcpActive: hostedActive,
    deviatesFromDefaultPrivacy: false, tone: 'default', badge: 'Checking access', title: 'Checking who can open this page', securityNote: '',
  });
  const self = (state.members ?? []).find(m => m.self) ?? null;
  // The data is unencrypted exactly when the page could be opened to everyone (`admission.state`)
  const privateLog = state.canOpenAccess !== true;
  const base = {
    mode: /** @type {'paranoid' | 'attested'} */ (state.paranoid ? 'paranoid' : 'attested'),
    privateLog,
    paranoid: Boolean(state.paranoid),
    canRead: state.phase === 'admitted',
    canWrite: Boolean(self?.writer),
    isAdmin: Boolean(state.administrator),
    hostedMcpActive: hostedActive,
  };
  if (privateLog && hostedActive) return Object.freeze({ ...base,
    deviatesFromDefaultPrivacy: true, tone: /** @type {const} */ ('info'),
    badge: `Hosted MCP active (${hostedMcpCount})`,
    title: 'Private page, with your hosted assistant switched on',
    securityNote: branded('Your data stays encrypted at rest. While your hosted assistant answers you, Tendriller’s servers unlock it in memory only (RAM during OAuth /mcp requests), so for that you trust Tendriller. Turn it off anytime in Page options → Agents & MCP → Hosted MCP.'),
  });
  const open = !privateLog && OPEN_ACCESS[state.access];
  if (open) return Object.freeze({ ...base,
    deviatesFromDefaultPrivacy: true, tone: /** @type {const} */ ('warn'),
    badge: `Public · ${open}`,
    title: `${open} this page`,
    securityNote: 'This page is open to everyone and its data isn’t encrypted. Don’t put secrets here.',
  });
  return Object.freeze({ ...base,
    deviatesFromDefaultPrivacy: !privateLog,
    tone: /** @type {'default' | 'warn'} */ (privateLog ? 'default' : 'warn'),
    badge: privateLog ? (state.paranoid ? 'Private · Approval required' : 'Private · Encrypted') : 'Unencrypted · Member-gated',
    title: privateLog ? 'Private page, encrypted' : 'Members only, but not encrypted',
    securityNote: privateLog
      ? (state.paranoid ? branded('Only people you let in can read it, and every new device waits for an administrator’s approval; Tendriller can’t read it.') : `${ENCRYPTED_FOR} ${hostKeyNote(state)}`)
      : 'Only signed-in members can open this page, but its data isn’t encrypted. Don’t put secrets here.',
  });
}

/**
 * How many of the page's agents are hosted MCP connections, from the runtime's agent roster
 * (`runtime.agents.snapshot()`).
 * @param {{ agents?: readonly { kind?: string }[] } | null | undefined} roster
 */
export function hostedAgentCount(roster) {
  return (roster?.agents ?? []).filter(agent => agent?.kind === 'hosted-mcp').length;
}

/**
 * Mount a calm, accessible security-posture banner that stays hidden on standard
 * private pages and tells people when the page is not encrypted or the owner's
 * opt-in Hosted MCP is active. It re-reads on every change the session reports.
 */
/**
 * @param {{
 *   root?: HTMLElement | null,
 *   session?: (GovernedSession & { onChange?: (listener: () => void) => unknown }) | null,
 *   runtime?: { readonly agents?: { snapshot?(): Parameters<typeof hostedAgentCount>[0], onChange?(listener: () => void): unknown } } | null,
 *   getHostedMcpCount?: () => number,
 *   showDefault?: boolean,
 * }} options
 * @returns {{ element?: HTMLElement, update: () => unknown, destroy: () => void }}
 */
export function mountGovernanceBanner({ root, session, runtime = globalThis.window?.tendril, getHostedMcpCount, showDefault = false }) {
  if (!root || !session) return { update() {}, destroy() {} };
  {
    useStyle('tg-banner-style', BANNER_STYLE);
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

  const countHosted = () => (typeof getHostedMcpCount === 'function' ? Number(getHostedMcpCount()) || 0 : hostedAgentCount(runtime?.agents?.snapshot?.()));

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
  const off = typeof session.onChange === 'function' ? /** @type {() => void} */ (session.onChange(() => { void update(); })) : () => {};
  const offAgents = typeof runtime?.agents?.onChange === 'function' ? /** @type {() => void} */ (runtime.agents.onChange(() => update())) : () => {};
  return Object.freeze({
    element: el,
    update,
    destroy() { off(); offAgents(); el.remove(); },
  });
}


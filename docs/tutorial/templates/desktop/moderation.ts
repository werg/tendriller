// Who can do what on this Desktop, and the controls administrators use against vandalism.
//
// Everything here is enforced where it is decided, never only in this panel:
// - the page log's authority: page access (anyone / signed-in / watch), guest topics and limits,
//   bans of a key or an account, and withdrawing what a guest did since a time
//   (session/log-admission.mjs `admission.*`);
// - the window manager reducer (domain.ts): kick, watch-only app windows, guest window limits;
// - the process tree: an administrator may stop any process, and a program's owner or an
//   administrator makes it watch-only for guests (`setPermissions`: typing and signals for members);
// - the OS: only members ask for root, and two of them must agree (setup.ts DESKTOP_SUDO).
// The panel reads those rules and says them in plain words. Guests are named by their key
// ("Calm Otter 3f", from guest-name.ts) and a fingerprint, never by the name they announce.
import { isProcessTreeTopic } from '@chronolog/wasm-os/jobs';
import type { ProcPermissions } from '@chronolog/wasm-os/shapes';
import { badge, button, openDialog, toast } from './desktop-design.ts';
import { guestName } from './guest-name.ts';
import type { DesktopWindow } from './desktop-store.ts';
import type { DesktopSession } from './page.ts';
import type { roomProcessPermissions } from '@tendriller/kit/helpers/proc-operation';

export type { DesktopWindow };

const MINUTE = 60_000;
// The Chronolog defaults for guest_writes.limits (datalog-authority.ts DEFAULT_GUEST_LIMITS)
export const DEFAULT_LIMITS = Object.freeze({ windowMs: MINUTE, perKey: 30, perAccount: 60, perLog: 600 });
export const LIMIT_PRESETS = Object.freeze({
  normal: null,
  strict: Object.freeze({ windowMs: MINUTE, perKey: 10, perAccount: 20, perLog: 100 }),
});
// Topics that run commands and programs: without them a guest can watch terminals but not type
export const PROGRAM_TOPICS = Object.freeze(['os/desktop', 'os/journals', 'proc-tree']);
export const GUEST_WINDOWS = 4;
export const MEMBER_WINDOWS = 10;

const KEY_RE = /^[0-9a-f]{64,3904}$/u;

/** Names a key for people. */
export type Key = string | null | undefined;

export interface Guests {
  who?: string;
  topics?: readonly string[] | null;
  limits?: Partial<Record<keyof typeof DEFAULT_LIMITS, number>> | null;
}

/** `admission.state`: the page's rules as this device sees them. */
export interface Admission {
  publicKey?: string;
  administrator?: boolean;
  /** Whether this device may ban and undo (an owner's). */
  canModerate?: boolean;
  phase?: string;
  access?: string;
  /** The log's ban subjects: `pid:<key id>` for a device, `acct:<id>` for an account. */
  banned?: string[];
  members?: { self?: boolean; writer?: boolean; publicKey?: string }[];
  guests?: Guests | null;
}

/** `name.state`. */
export interface Names {
  account?: string | null;
  signedIn?: boolean;
}

/** `log.bindings`. */
export interface Bindings {
  domains?: { topics?: string[] }[];
}

/** A process tree entry, as far as the panel reads it. */
export interface Proc {
  pid: string;
  procTopic: string;
  status?: string;
  owner?: string;
  ownerKey?: string;
  permissions?: ProcPermissions;
}

export type Wm = { windows?: Record<string, DesktopWindow> } | null | undefined;

export type Guest = ReturnType<typeof guestList>[number];

/** The live page. */
export interface ModerationContext {
  session: Pick<DesktopSession, 'submit' | 'simulate'> & {
    extensions: { call(name: string, args: unknown[]): Promise<unknown> };
  };
  people: () => { device: string; label?: string | null }[];
  wm: () => Wm;
  procs: () => Record<string, Proc> | null | undefined;
  /** The seats that a key holds in the shared live games. */
  gameSeats: (key: string) => Promise<readonly GameSeat[]>;
  onChanged?: () => unknown;
}

const fingerprint = (key: Key): string => String(key).slice(0, 8).replace(/(.{4})/u, '$1 ');

/** A guest's name from its key, as every device shows it. */
export function nameOfKey(key: Key): string {
  return guestName(String(key ?? '').slice(0, 4)) ?? 'Visitor';
}

const mayWriteTopic = (guests: Guests | null | undefined, topic: string): boolean => guests?.topics === null || guests?.topics?.includes(topic) === true;

/** What this visitor is here and why: `{ role, label, tone, why }`. `admission` is `admission.state`, `names` is `name.state`. */
export function roleOf({ admission, names }: { admission?: Admission | null; names?: Names | null } = {}) {
  const key = admission?.publicKey ?? null;
  const banned = new Set(admission?.banned ?? []);
  const account = names?.account ?? null;
  const guests = admission?.guests ?? null;
  if ((key && banned.has(`pid:${key}`)) || (account && banned.has(`acct:${account}`)))
    return { role: 'banned', label: 'Banned', tone: 'danger', why: 'An administrator of this page stopped this device or account from making changes. You can still watch.' };
  if (admission?.administrator)
    return { role: 'admin', label: 'Administrator', tone: 'accent', why: 'You administer this page: you decide who may use it.' };
  if (admission?.phase === 'admitted') {
    const writer = admission.members?.find(m => m.self)?.writer !== false;
    return writer
      ? { role: 'member', label: 'Member', tone: 'ok', why: 'The page owner let you in.' }
      : { role: 'reader', label: 'Reader', tone: 'neutral', why: 'The page owner let you in to read.' };
  }
  if (guests && names?.signedIn && (guests.who === 'anyone' || guests.who === 'signed-in'))
    return { role: 'signed-in-guest', label: 'Signed-in guest', tone: 'info', why: 'Signed-in visitors may use this page without being let in.' };
  if (guests?.who === 'anyone')
    return { role: 'guest', label: 'Guest', tone: 'info', why: 'Anyone with the link may use this page, no account needed.' };
  if (guests?.who === 'signed-in')
    return { role: 'visitor', label: 'Visitor', tone: 'neutral', why: 'Sign in to use this page; until then you can watch.' };
  return { role: 'visitor', label: 'Visitor', tone: 'neutral', why: 'This page is open to watch. Its owner decides who may change it.' };
}

/**
 * The lines of "what you can do here": `[{ what, yes, why }]`. `watchOnly` lists the app windows
 * administrators made watch-only for guests.
 */
export function rightsOf({ admission, names, watchOnly = [] }: { admission?: Admission | null; names?: Names | null; watchOnly?: string[] } = {}) {
  const { role } = roleOf({ admission, names });
  const guests = admission?.guests ?? null;
  const limits = { ...DEFAULT_LIMITS, ...(guests?.limits ?? {}) };
  const guest = role === 'guest' || role === 'signed-in-guest';
  const writes = role === 'admin' || role === 'member';
  const lines: { what: string; yes: boolean | undefined; why: string }[] = [];
  const add = (what: string, yes: boolean | undefined, why: string) => lines.push({ what, yes, why });
  if (role === 'banned') {
    add('Watch the shared desktop', true, 'Everything shared stays visible.');
    add('Change anything shared', false, 'Banned devices and accounts make no changes here.');
    return lines;
  }
  add('Watch the shared desktop', true, 'Everyone who can open this page sees its shared windows.');
  add('Open shared windows and use apps', writes || (guest && mayWriteTopic(guests, 'wm')),
    writes ? `Up to ${MEMBER_WINDOWS} windows of your own.`
      : guest ? (mayWriteTopic(guests, 'wm') ? `Up to ${GUEST_WINDOWS} windows of your own. A full room never closes someone else's window for yours.` : 'Administrators turned this off for guests.')
        : 'Only people who may use the page.');
  add('Type in shared terminals and programs', writes || (guest && PROGRAM_TOPICS.every(t => mayWriteTopic(guests, t))),
    guest && !PROGRAM_TOPICS.every(t => mayWriteTopic(guests, t)) ? 'Administrators keep terminals and programs for members; guests watch them.'
      : writes || guest ? 'Every key you type is a signed change everyone sees.' : 'Only people who may use the page.');
  add('Change shared files', writes || (guest && mayWriteTopic(guests, 'vfs')),
    writes || guest ? 'Under /shared and your own home folder. /system is for administrators.' : 'Only people who may use the page.');
  if (watchOnly.length) add(`Use ${watchOnly.length === 1 ? `“${watchOnly[0]}”` : `${watchOnly.length} watch-only windows`}`, writes,
    writes ? 'Watch-only applies to guests, not to you.' : 'An administrator made it watch-only for guests.');
  if (guest) add('How much you can change', true,
    `Up to ${limits.perKey} changes a minute from this device, and ${limits.perLog} a minute from all guests together. More are refused until the minute ends.`);
  add('Run a command as root (sudo)', writes, writes ? 'Only with a yes from at least one other member.' : 'Members only: anyone can make a new guest, so guests do not vote.');
  add('Kick guests and set who can use the page', role === 'admin', role === 'admin' ? 'See the guest list below.' : 'Administrators only.');
  add('Ban guests and undo what they did', admission?.canModerate === true, admission?.canModerate === true ? 'See the guest list below.' : 'Owners of the page only.');
  return lines;
}

/**
 * The guests an administrator can act on: people present who are not members, and banned keys,
 * with the windows and processes each holds. `people` is presencePeople(...); `wm` the window
 * manager's state; `procs` the process tree's.
 */
export function guestList({ people = [], admission, wm, procs }: { people?: { device: string; label?: string | null }[]; admission?: Admission | null; wm?: Wm; procs?: Record<string, Proc> | null } = {}) {
  const members = new Set((admission?.members ?? []).map(m => m.publicKey));
  const banned = new Set((admission?.banned ?? []).flatMap(subject => (subject.startsWith('pid:') ? [subject.slice('pid:'.length)] : [])));
  const windows = Object.values(wm?.windows ?? {});
  const processes = Object.values(procs ?? {}).filter(p => p && p.status !== 'exited' && p.status !== 'killed');
  const out = new Map<string, Readonly<{
    key: string;
    name: string;
    fingerprint: string;
    says: string | null;
    banned: boolean;
    windows: string[];
    seats: number;
    pids: { pid: string; procTopic: string }[];
  }>>();
  const add = (key: string, label: string | null | undefined) => {
    if (!KEY_RE.test(key ?? '') || members.has(key) || key === admission?.publicKey || out.has(key)) return;
    out.set(key, Object.freeze({
      key, name: nameOfKey(key), fingerprint: fingerprint(key),
      // What the guest calls itself, untrusted: shown only beside the name its key gives
      says: label && label !== nameOfKey(key) ? String(label).slice(0, 40) : null,
      banned: banned.has(key),
      windows: windows.filter(w => w.owner === key).map(w => w.title || w.id),
      seats: windows.filter(w => w.seats?.some(s => s?.author === key)).length,
      pids: processes.filter(p => p.owner === key || p.ownerKey === key).map(({ pid, procTopic }) => ({ pid, procTopic })),
    }));
  };
  for (const person of people) add(person.device, person.label);
  for (const subject of banned) add(subject, null);
  return [...out.values()].sort((a, b) => Number(a.banned) - Number(b.banned) || (a.name < b.name ? -1 : 1));
}

/** The guest topics for "guests may use terminals and programs" on or off. `bindings` is `log.bindings`. */
export function guestTopics(bindings: Bindings | null | undefined, programs: unknown): string[] | null {
  if (programs) return null;
  const all = new Set((bindings?.domains ?? []).flatMap(d => d.topics ?? []));
  return [...all].filter(t => !PROGRAM_TOPICS.includes(t) && !isProcessTreeTopic(t)).sort();
}

/** A seat of a live game (live-runs.ts): the game's process tree, and which seat of it. */
export interface GameSeat { topic: string; slot: number }

/** The updates of a kick: in one write its windows and seats, those in live games too; then each live process it owns. */
export function kickUpdates(subject: string, pids: { pid: string; procTopic: string }[] = [], seats: readonly GameSeat[] = []) {
  const update = (topic: string, command: string, args: Record<string, unknown>) => ({ topic, command, input: { command, arguments: args } });
  return {
    kick: [update('wm', 'kick', { subject }), ...seats.map(({ topic, slot }) => update(topic, 'seat', { slot, leave: true, of: subject }))],
    procs: pids.map(({ pid, procTopic }) => [update(procTopic, 'signal', { pid, signal: 'SIGKILL' })]),
  };
}

// A program window's rules for typing (deliver) and Ctrl-C (signal)
const INPUT_RULES = ['deliver', 'signal'] as const;
/** Whether guests only watch this program: members type into it and signal it. */
export const processWatchOnly = (proc: Pick<Proc, 'permissions'> | null | undefined): boolean => INPUT_RULES.every(k => proc?.permissions?.[k] === 'members');

/**
 * The process-tree update that makes a program watch-only for guests, or gives it back the
 * page's rules for typing and signals (`defaults`: roomProcessPermissions for the page's guests).
 */
export function processAccessUpdate(
  { pid, procTopic }: { pid?: string; procTopic?: string },
  watchOnly: boolean,
  defaults: Partial<ReturnType<typeof roomProcessPermissions>> = {},
) {
  const permissions = Object.fromEntries(INPUT_RULES.map(k => [k, watchOnly ? 'members' : defaults[k] ?? 'writers']));
  // A program's window names its procTopic
  return { topic: procTopic as string, command: 'setPermissions', input: { command: 'setPermissions', arguments: { pid, permissions } } };
}

/** Plain words for a moderation refusal code, or null when it is not one. */
export function moderationRefusal(code: unknown): string | null {
  const text = String(code ?? '');
  if (text.includes('wm:guest_read_only') || /proc:(?:deliver|signal)_denied/u.test(text)) return 'An administrator made this window watch-only for guests.';
  if (text.includes('wm:room_full')) return 'The shared desktop is full. Close one of your windows, or open this one just for you.';
  if (text.includes('wm:window_limit')) return 'You have as many shared windows as you can have. Close one first.';
  if (text.includes('sudo:voter_not_allowed')) return 'Only members of this page ask for root or vote on it.';
  if (/\bquota\b/u.test(text)) return 'Too many changes this minute. Wait a moment and try again.';
  if (/AUTHORITY_UNAUTHORIZED|wm:admin_only|wm:kick_admin/u.test(text)) return 'Only an administrator of this page can do that.';
  return null;
}

/**
 * The Ban button's `admission.ban` input. Where signed-in visitors are the ones who write (`write`,
 * whose note below promises it), the ban covers the guest's account too, not only this browser.
 */
export function banInput(admission: Pick<Admission, 'access'>, guest: Pick<Guest, 'key'>) {
  return { subject: guest.key, withAccount: admission.access === 'write' };
}

const ACCESS = [
  ['write-anonymous', 'Anyone with the link can use it', 'No account needed. Someone banned can come back by clearing their browser.'],
  ['write', 'Signed-in visitors can use it', 'A ban also covers their account, which is much harder to replace than a browser.'],
  ['read', 'Visitors can only watch', 'Nobody but members changes anything.'],
  ['private', 'Only people let in', 'Visitors see nothing until the owner lets them in.'],
];
const UNDO = [['600000', 'the last 10 minutes'], ['3600000', 'the last hour'], ['0', 'all time this device holds']];

type Refresh = () => Promise<unknown>;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v; else if (k === 'text') node.textContent = v; else node.setAttribute(k, v);
  }
  node.append(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
  return node;
}

let styled = false;
function style(): void {
  if (styled) return;
  styled = true;
  document.head.append(el('style', { id: 'moderation-style', text: `
    .mod-rights, .mod-guests { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--os-space-2); }
    .mod-rights li { display: grid; grid-template-columns: 1.5em 1fr; gap: var(--os-space-1) var(--os-space-2); }
    .mod-rights .mod-why, .mod-guest small, .mod-note { color: var(--os-muted); font-size: var(--os-text-sm); }
    .mod-rights .mod-why { grid-column: 2; }
    .mod-mark[data-yes="true"] { color: var(--os-ok); } .mod-mark[data-yes="false"] { color: var(--os-muted); }
    .mod-section { margin-top: var(--os-space-4); display: grid; gap: var(--os-space-2); }
    .mod-section h3 { margin: 0; font-size: var(--os-text-md); }
    .mod-guest { display: flex; flex-wrap: wrap; align-items: center; gap: var(--os-space-2); padding: var(--os-space-2); border: 1px solid var(--os-line); border-radius: var(--os-r-sm); }
    .mod-guest .mod-who { flex: 1 1 12em; display: grid; }
    .mod-row { display: flex; flex-wrap: wrap; gap: var(--os-space-2); align-items: center; }
    .mod-row select { min-height: 2.25rem; }
  ` }));
}

/**
 * Mount the panel: a "Who can do what" button in the session popover's People section. `ctx` gives the live page:
 * `{ session, people(), wm(), procs(), onChanged() }`. The dialog reads the page's rules when it
 * opens (nothing runs while it is closed) and again after each action.
 */
export function mountModeration(ctx: ModerationContext): void {
  const host = document.getElementById('people-pop');
  if (!host || host.querySelector('#who-can')) return;
  style();
  const open = button('Who can do what', { variant: 'ghost', size: 'sm', title: 'What you can do here, and why', onClick: () => void openPanel(ctx) });
  open.id = 'who-can';
  // With the session popover's people and invite actions (shared only) when it has them
  (document.getElementById('session-invite-actions') ?? host).append(open);
}

async function read(ctx: ModerationContext): Promise<{ admission: Admission | null; names: Names | null; bindings: Bindings | null }> {
  const call = (name: string, arg?: unknown) => ctx.session.extensions.call(name, arg === undefined ? [] : [arg]).catch(() => null);
  const [admission, names] = await Promise.all([call('admission.state'), call('name.state')]);
  const bindings = (admission as Admission | null)?.administrator ? await call('log.bindings') : null;
  return { admission: admission as Admission | null, names: names as Names | null, bindings: bindings as Bindings | null };
}

async function openPanel(ctx: ModerationContext): Promise<void> {
  const body = el('div', { 'aria-live': 'polite' }, el('p', { class: 'mod-note', text: 'Reading this page’s rules…' }));
  const { closed } = openDialog({ title: 'Who can do what', body: [body], actions: [{ text: 'Close', value: 'close' }] });
  let live = true;
  void closed.then(() => { live = false; });
  const render = async () => {
    if (!live) return;
    const state = await read(ctx);
    if (!live) return;
    body.replaceChildren(...panelBody(ctx, state, render));
  };
  await render();
}

function panelBody(ctx: ModerationContext, { admission, names, bindings }: Awaited<ReturnType<typeof read>>, refresh: Refresh): HTMLElement[] {
  const role = roleOf({ admission, names });
  const wm = ctx.wm();
  const procs = ctx.procs() ?? {};
  const watchOnly = Object.values(wm?.windows ?? {})
    .filter(w => w.guests === 'read' || Boolean(w.pid && processWatchOnly(procs[w.procTopic + '/' + w.pid]))).map(w => w.title || w.id);
  const out: HTMLElement[] = [
    el('p', {}, badge(role.label, role.tone), ' ', role.why),
    el('ul', { class: 'mod-rights' }, ...rightsOf({ admission, names, watchOnly }).map(line => el('li', {},
      el('span', { class: 'mod-mark', 'data-yes': String(line.yes), 'aria-hidden': 'true', text: line.yes ? '✓' : '–' }),
      el('span', {}, el('span', { class: 'os-sr-only', text: line.yes ? 'Yes: ' : 'No: ' }), line.what),
      el('span', { class: 'mod-why', text: line.why })))),
  ];
  // An administrator has an admission object
  if (role.role === 'admin') out.push(...adminSections(ctx, { admission: admission as Admission, bindings, wm }, refresh));
  else if (role.role === 'guest') out.push(el('p', { class: 'mod-note', text: 'Your guest name comes from this browser. Clearing this browser makes a new guest with a new name.' }));
  return out;
}

// One administrator action: it goes to the page's authority or reducers, then the panel reads again
function act(label: string, run: () => Promise<string | void>, refresh: Refresh) {
  return async () => {
    try {
      const said = await run();
      // A toast also tells screen readers
      toast(said ?? `${label}: done`, { tone: 'ok' });
    } catch (error) {
      const refused = error as Partial<Error & { code?: string }> | null | undefined;
      const words = moderationRefusal(refused?.code ?? refused?.message) ?? String(refused?.message ?? error).slice(0, 200);
      toast(`${label}: ${words}`, { tone: 'danger' });
    }
    await refresh();
  };
}

async function submit(session: ModerationContext['session'], updates: ReturnType<typeof processAccessUpdate>[] | ReturnType<typeof kickUpdates>['kick'], operationId: string) {
  const op = await session.submit({ operationId, updates });
  const done = await op.materialized();
  if (done.outcome !== 'accepted') throw Object.assign(Error(done.rejectionCode ?? 'refused'), { code: done.rejectionCode });
}

async function kick(ctx: ModerationContext, guest: Guest): Promise<string> {
  const plan = kickUpdates(guest.key, guest.pids, await ctx.gameSeats(guest.key));
  const base = `kick.${guest.key.slice(0, 16)}.${crypto.randomUUID().slice(0, 8)}`;
  await submit(ctx.session, plan.kick, base);
  // A process that ended meanwhile is refused alone; the others still stop
  const stopped = await Promise.allSettled(plan.procs.map((updates, i) => submit(ctx.session, updates, `${base}.${i}`)));
  ctx.onChanged?.();
  const n = stopped.filter(r => r.status === 'fulfilled').length;
  return `${guest.name}'s windows are closed${n ? ` and ${n} of their programs stopped` : ''}. They can come back unless banned.`;
}

function adminSections(ctx: ModerationContext, { admission, bindings, wm }: { admission: Admission; bindings: Bindings | null; wm: Wm }, refresh: Refresh): HTMLElement[] {
  const session = ctx.session;
  const call = (name: string, arg: unknown) => session.extensions.call(name, [arg]);
  const guests = guestList({ people: ctx.people(), admission, wm, procs: ctx.procs() });
  const sections: HTMLElement[] = [];

  // Present guests and bans
  const list = el('ul', { class: 'mod-guests' });
  for (const g of guests) {
    const facts = [g.windows.length && `${g.windows.length} window${g.windows.length === 1 ? '' : 's'}`,
      g.seats && `${g.seats} seat${g.seats === 1 ? '' : 's'}`, g.pids.length && `${g.pids.length} program${g.pids.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
    const actions = g.banned
      ? [!admission.canModerate ? null : button('Unban', { size: 'sm', onClick: act('Unban', async () => { await call('admission.ban', { subject: g.key, banned: false }); return `${g.name} may use the page again.`; }, refresh) })]
      : [button('Kick', { size: 'sm', title: 'Close their windows and stop their programs. They can come back.', onClick: act('Kick', () => kick(ctx, g), refresh) }),
        admission.canModerate ? button('Ban…', { size: 'sm', variant: 'danger', onClick: () => confirmBan(ctx, g, banInput(admission, g), refresh) }) : null];
    list.append(el('li', { class: 'mod-guest' },
      el('span', { class: 'mod-who' }, el('strong', { text: g.name }),
        el('small', { text: `Device ${g.fingerprint}${g.says ? ` · calls itself “${g.says}”` : ''}${facts ? ` · ${facts}` : ''}` })),
      g.banned ? badge('Banned', 'danger') : null, ...actions));
  }
  sections.push(el('section', { class: 'mod-section', 'aria-label': 'Guests' }, el('h3', { text: 'Guests here' }),
    guests.length ? list : el('p', { class: 'mod-note', text: 'No guests right now.' })));

  // Who may use the page
  const access = el('select', { 'aria-label': 'Who can use this page' }, ...ACCESS.map(([value = '', text = '']) => el('option', { value, text })));
  access.value = admission.access ?? '';
  const accessNote = el('small', { class: 'mod-note', text: ACCESS.find(a => a[0] === admission.access)?.[2] ?? '' });
  access.addEventListener('change', act('Page access', async () => {
    await call('admission.access', access.value);
    const chosen = ACCESS.find(a => a[0] === access.value);
    return `Now: ${(chosen?.[1] ?? access.value).toLowerCase()}.`;
  }, refresh));
  const guestsOpen = admission.guests !== null && admission.guests !== undefined;
  const programs = guestsOpen && PROGRAM_TOPICS.every(t => mayWriteTopic(admission.guests, t));
  const terminals = el('input', { type: 'checkbox', id: 'mod-terminals' });
  terminals.checked = programs;
  terminals.disabled = !guestsOpen || !bindings;
  terminals.addEventListener('change', act('Terminals for guests', async () => {
    await call('admission.guests', { topics: guestTopics(bindings, terminals.checked) });
    return terminals.checked ? 'Guests can type in terminals and programs again.' : 'Guests now watch terminals and programs; members still use them.';
  }, refresh));
  const strict = admission.guests?.limits?.perKey === LIMIT_PRESETS.strict.perKey;
  const limits = el('select', { 'aria-label': 'How much guests can change' },
    el('option', { value: 'normal', text: `Normal: ${DEFAULT_LIMITS.perKey} changes a minute per guest` }),
    el('option', { value: 'strict', text: `Strict: ${LIMIT_PRESETS.strict.perKey} a minute per guest, ${LIMIT_PRESETS.strict.perLog} for all guests` }));
  limits.value = strict ? 'strict' : 'normal';
  limits.disabled = !guestsOpen;
  limits.addEventListener('change', act('Guest limits', async () => {
    await call('admission.guests', { limits: LIMIT_PRESETS[limits.value as keyof typeof LIMIT_PRESETS] });
    return limits.value === 'strict' ? 'Guests now make fewer changes a minute.' : 'Guests are back to the normal limit.';
  }, refresh));
  sections.push(el('section', { class: 'mod-section', 'aria-label': 'Page rules' }, el('h3', { text: 'Who can use this page' }),
    el('div', { class: 'mod-row' }, access), accessNote,
    el('label', { class: 'mod-row', for: 'mod-terminals' }, terminals, 'Guests can type in terminals and programs'),
    el('div', { class: 'mod-row' }, limits),
    el('p', { class: 'mod-note', text: 'A guest is one browser. Someone who clears it comes back as a new guest with a new name: to make bans stick, let only signed-in visitors use the page, and keep guest limits strict.' })));

  // Watch-only for guests: app windows in the window manager, programs in the process tree.
  // The Shared Terminal's command line is not a program: it follows the page setting above.
  const procs = ctx.procs() ?? {};
  const live = ({ procTopic, pid }: DesktopWindow) => {
    const proc = procs[procTopic + '/' + pid];
    return proc && !['exited', 'killed'].includes(proc.status ?? '');
  };
  const shown = Object.values(wm?.windows ?? {}).filter(w => (w.kind === 'gui' && !w.pid) || (w.pid && live(w)));
  if (shown.length) {
    const rows = shown.map(w => {
      const box = el('input', { type: 'checkbox', id: `mod-watch-${w.id}` });
      box.checked = w.pid ? processWatchOnly(procs[w.procTopic + '/' + w.pid]) : w.guests === 'read';
      box.addEventListener('change', act('Watch-only', async () => {
        const op = `access.${w.id}.${crypto.randomUUID().slice(0, 8)}`;
        if (w.pid) {
          const defaults = box.checked ? {} : (await import('@tendriller/kit/helpers/proc-operation')).roomProcessPermissions(admission.guests);
          await submit(session, [processAccessUpdate(w, box.checked, defaults)], op);
        } else {
          await submit(session, [{ topic: 'wm', command: 'setWindowAccess', input: { command: 'setWindowAccess', arguments: { id: w.id, guests: box.checked ? 'read' : 'write' } } }], op);
        }
        ctx.onChanged?.();
        return `${w.title || w.id} is ${box.checked ? 'watch-only for guests' : 'open to guests again'}.`;
      }, refresh));
      return el('label', { class: 'mod-row', for: box.id }, box, w.title || w.id);
    });
    sections.push(el('section', { class: 'mod-section', 'aria-label': 'Watch-only windows' }, el('h3', { text: 'Watch-only for guests' }), ...rows,
      el('p', { class: 'mod-note', text: 'Guests see these windows but cannot type, click or stop them. The Shared Terminal’s command line follows the page setting above.' })));
  }
  return sections;
}

function confirmBan(ctx: ModerationContext, guest: Guest, input: ReturnType<typeof banInput>, refresh: Refresh): void {
  const undo = el('select', { 'aria-label': 'Also undo their changes from' },
    el('option', { value: '', text: 'Keep their changes' }), ...UNDO.map(([value = '', text = '']) => el('option', { value, text: `Undo their changes from ${text}` })));
  undo.value = '600000';
  const { closed } = openDialog({
    title: `Ban ${guest.name}?`,
    body: [el('p', { text: `Device ${guest.fingerprint}. Their windows close, their programs stop, and this device makes no more changes on this page.` }),
      el('div', { class: 'mod-row' }, undo),
      el('p', { class: 'mod-note', text: 'Undo takes back what they did, for everyone. Changes others made on top of theirs can be refused too; the timeline lists them.' })],
    actions: [{ text: 'Cancel', value: 'cancel' }, { text: 'Ban', variant: 'danger', value: 'ban' }],
  });
  void closed.then(choice => {
    if (choice !== 'ban') return;
    const span = undo.value;
    void act('Ban', async () => {
      const { accounts } = (await ctx.session.extensions.call('admission.ban', [input])) as { accounts: string[] };
      await kick(ctx, guest).catch(() => null);
      // A guest who changed nothing yet has told this page no account
      const browserOnly = input.withAccount && accounts.length === 0 ? ' No signed-in change of theirs is known here, so only this browser is banned.' : '';
      if (span === '') return `${guest.name} is banned.${browserOnly}`;
      const sinceMs = span === '0' ? 0 : Date.now() - Number(span);
      const undone = (await ctx.session.extensions.call('admission.withdraw', [{ by: guest.key, sinceMs }])) as { refused?: unknown[]; withdrawn?: number } | null | undefined;
      const refused = undone?.refused?.length ? ` ${undone.refused.length} later change${undone.refused.length === 1 ? '' : 's'} by others built on theirs and were refused.` : '';
      return `${guest.name} is banned and ${undone?.withdrawn ?? 0} of their changes are undone.${refused}${browserOnly}`;
    }, refresh)();
  });
}

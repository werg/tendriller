import { resolveDesktopDomain } from './domain-id.mjs';

// Time travel on the Desktop: one timeline for the whole computer, the computer as it was at any
// moment (files, windows, terminal screens), Restore, Fork from here, Compare, and deep links to a
// moment, window or file. Forks of the whole computer made here, and Compare between any two of
// the present, a moment and those forks. docs/DESKTOP_APPS.md ("Time travel") describes it.
//
//   const timeTravel = createTimeTravel();          // at page start
//   session = timeTravel.guard(rawSession);         // every shared write refused while in the past
//   timeTravel.attach({ session: rawSession, ... }) // once the workspace is open
//   timeTravel.follow(parseDeepLink(route))         // a link's moment, window and file
//
// Nothing here runs a program again. The past is a read view of the page log at that moment
// (`openPast` in @chronolog/wasm-os/timeline, Chronolog's `readViewAt`), loaded only when a person
// scrubs; the moments list loads when the timeline opens. Until the pinned Chronolog reads the
// past, the Desktop shows what each window kept of that moment and says files need a newer one.

import { createMachineTimeline, guardSession, momentText, retainedAt, viewingPastError } from './machine-timeline.mjs';
import { copyDeepLink, deepLinkNotice, deepLinkUrl, replaceDeepLink, resolveDeepLink } from '@tendriller/kit/helpers/deep-link';
import { announce, badge, button, openDialog, panel, toast } from './desktop-design.mjs';
import { desktopShortcuts } from './desktop-keys.mjs';
import { registerTourStep } from './tour.mjs';
import { createForkShelf, diffSections, diffSummary } from './machine-forks.mjs';
import { addWindowMenuItem } from './window-menu.mjs';
import { diffLines } from './diff-utils.mjs';

/** @typedef {import('./desktop-store.mjs').DesktopWindow} DesktopWindow */
/** @typedef {import('@chronolog/wasm-os/timeline').PastView} PastView */
/** @typedef {import('./machine-timeline.mjs').Moment} Moment a moment of the timeline bar */
/** @typedef {import('./machine-timeline.mjs').TimelineState<PastView>} TimelineState */
/** The state while an earlier moment is shown. @typedef {TimelineState & { selected: Moment }} PastState */
/** @typedef {ReturnType<typeof createMachineTimeline<PastView>>} Timeline */
/** @typedef {import('@chronolog/wasm-os/shapes').TopicReader} TopicReader */
/** The present, a moment or a fork: anything that answers topic queries. @typedef {TopicReader & { at?: PastView['at'] }} Machine */
/** A fork open in this tab. @typedef {Machine & { id: string, discard: () => unknown }} ForkHandle */
/** @typedef {import('./machine-forks.mjs').ForkEntry<ForkHandle>} ForkEntry */
/** A fork as the window manager lists it (domain.mjs `recordFork`). @typedef {{ id: string, name: string, branch: string, genesis: Parameters<import('@chronolog/peer-session').LogApplicationSession['joinBranch']>[0], moment?: string | null, maker?: string, author: string, at: number }} ForkRecord */
/** @typedef {import('./machine-forks.mjs').DiffItem} DiffItem */
/** One side of a comparison. @typedef {{ label: string, machine: Machine, open: (item: DiffItem) => unknown, opens?: (kind: string) => boolean }} Side */
/** What a restore copies from. @typedef {{ machine: Machine, key: string, label: string, what: string }} RestoreSource */
/** A `vfs` tree entry, as the file list reads it. @typedef {{ path: string, kind?: string }} FileRow */
/**
 * What the timeline is mounted over.
 * @typedef {object} TimeTravelDeps
 * @property {import('@tendriller/core/browser-owner').BrowserPageSession} session the page session itself, not the guarded one
 * @property {() => DesktopWindow[]} windows
 * @property {(win: DesktopWindow) => import('@chronolog/wasm-os/shapes').ProcRecord | undefined} procOf
 * @property {(id: string) => boolean} focusWindow
 * @property {(path: string) => unknown} [openFile]
 * @property {(window: string | null | undefined, cell: number | string) => import('@tendriller/kit/helpers/deep-link').DeepLinkResult | Promise<import('@tendriller/kit/helpers/deep-link').DeepLinkResult>} [openCell]
 * @property {() => unknown} [hasAccount] a separate page needs one
 * @property {() => unknown} [openForks] the separate-page copies
 */
/** An error with the code a refusal carries. @typedef {Error & { code?: string, paths?: string[] }} Failure */
/** A caught value, read as a failure. */
const failureOf = (/** @type {unknown} */ error) => /** @type {Failure} */ (error);
/** @typedef {import('@tendriller/kit/helpers/deep-link').DeepLink} DeepLink */

const loadTimeline = () => import('@chronolog/wasm-os/timeline');
const PREVIEW_BYTES = 16 * 1024;
const SCREEN_CHARS = 4000;

const STYLE = `
#tt-bar{display:flex;flex-wrap:wrap;align-items:center;gap:var(--os-space-1) var(--os-space-2);padding:var(--os-space-1) var(--os-space-3);
  background:var(--os-surface);border-top:1px solid var(--os-line);color:var(--os-ink);font:var(--os-text-sm)/1.3 var(--os-font-sans)}
#tt-bar[hidden]{display:none}
#tt-bar .tt-range{flex:1 1 auto;min-width:0;margin:0;accent-color:var(--os-warn);width:100%}
#tt-bar .tt-track-wrap{flex:1 1 auto;min-width:90px;display:grid;gap:0}
#tt-bar .tt-markers{position:relative;height:10px;width:100%}
#tt-bar .tt-dot{position:absolute;top:1px;width:8px;height:8px;padding:0;border:0;border-radius:99px;transform:translateX(-50%);cursor:pointer;opacity:.85;background:var(--os-info,#38bdf8)}
#tt-bar .tt-dot[data-tone=self]{background:var(--os-accent,#6ed39f)}
#tt-bar .tt-dot[data-tone=agent]{background:var(--os-violet,#c4b5fd)}
#tt-bar .tt-dot[data-tone=fork]{background:var(--os-warn,#f3b544)}
#tt-bar .tt-dot[aria-current=true]{transform:translateX(-50%) scale(1.45);opacity:1;outline:2px solid var(--os-ink)}
.tt-diff-box{width:100%;margin:4px 0 6px;padding:6px 8px;border-radius:var(--os-r-sm);background:var(--os-surface-2);font:11.5px/1.4 var(--os-font-mono);max-height:14rem;overflow:auto;white-space:pre-wrap;word-break:break-word}
.tt-diff-add{background:rgba(110,211,159,.14);color:var(--os-ok,#6ed39f);padding:0 4px}
.tt-diff-del{background:rgba(240,123,77,.14);color:var(--os-danger,#f07b4d);padding:0 4px}
.tt-diff-ctx{padding:0 4px;opacity:.78}
#tt-bar output{flex:1 1 0;min-width:0;color:var(--os-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#tt-bar .tt-row{display:flex;align-items:center;gap:var(--os-space-1);flex:1 1 100%;min-width:0}
@media (min-width:900px){#tt-bar .tt-row{flex:1 1 0}#tt-bar .tt-head{order:1;flex:0 1 46%}}
#computer-chassis:has(> #tt-bar:not([hidden])){grid-template-rows:calc(var(--sb-h) + env(safe-area-inset-top,0px)) minmax(0,1fr) auto calc(var(--tb-h) + env(safe-area-inset-bottom,0px))}
.tt-viewing-past #desktop{filter:saturate(.35) opacity(.25)}
.tt-viewing-past #shell-layout{outline:3px solid var(--os-warn);outline-offset:-3px}
#tt-past{position:absolute;inset:0;z-index:calc(var(--os-z-bar) - 1);display:flex;flex-direction:column;gap:var(--os-space-3);
  padding:var(--os-space-3);overflow:auto;background:color-mix(in srgb,var(--os-paper) 86%,transparent);color:var(--os-ink)}
#tt-past[hidden]{display:none}
#tt-past .tt-banner{display:flex;flex-wrap:wrap;align-items:center;gap:var(--os-space-2);padding:var(--os-space-3);border-radius:var(--os-r-md);
  background:var(--os-warn-soft);border:1px solid var(--os-warn)}
#tt-past .tt-banner strong{flex:1 1 240px;font-size:var(--os-text-base)}
#tt-past .tt-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:var(--os-space-3);align-items:start}
#tt-past .tt-note{margin:0;color:var(--os-muted)}
#tt-past ul{list-style:none;margin:0;padding:0;display:grid;gap:2px}
#tt-past li button.tt-entry{all:unset;box-sizing:border-box;display:flex;gap:var(--os-space-2);width:100%;padding:var(--os-space-1) var(--os-space-2);
  border-radius:var(--os-r-xs);cursor:pointer;font-family:var(--os-font-mono);font-size:var(--os-text-sm)}
#tt-past li button.tt-entry:hover{background:var(--os-hover)}
#tt-past li button.tt-entry:focus-visible{outline:2px solid var(--os-focus)}
#tt-past li button.tt-entry[aria-current="true"]{background:var(--os-accent-soft)}
#tt-past pre{margin:0;max-height:16rem;overflow:auto;padding:var(--os-space-2);border-radius:var(--os-r-sm);background:var(--os-surface-2);
  font:var(--os-text-sm)/1.35 var(--os-font-mono);white-space:pre-wrap;word-break:break-word}
#tt-past .tt-actions{display:flex;flex-wrap:wrap;gap:var(--os-space-2);margin-top:var(--os-space-2)}
#tt-past .tt-win{display:grid;gap:var(--os-space-1);padding:var(--os-space-2) 0;border-top:1px solid var(--os-line)}
#tt-past .tt-win:first-child{border-top:0}
#tt-past .tt-win[data-highlight="true"]{outline:2px solid var(--os-focus);outline-offset:2px;border-radius:var(--os-r-xs)}
#tt-past .tt-diff h3,.tt-dialog h3{margin:var(--os-space-2) 0 var(--os-space-1);font-size:var(--os-text-md)}
.tt-dialog{display:grid;gap:var(--os-space-2);min-width:min(32rem,86vw);max-height:70vh;overflow:auto}
.tt-dialog ul{list-style:none;margin:0;padding:0;display:grid;gap:2px}
.tt-dialog li{display:flex;flex-wrap:wrap;align-items:center;gap:var(--os-space-2)}
.tt-dialog .tt-note{margin:0;color:var(--os-muted)}
.tt-dialog pre{margin:0;max-height:12rem;overflow:auto;padding:var(--os-space-2);border-radius:var(--os-r-sm);background:var(--os-surface-2);
  font:var(--os-text-sm)/1.35 var(--os-font-mono);white-space:pre-wrap;word-break:break-word}
.tt-dialog button.tt-entry{all:unset;box-sizing:border-box;display:flex;width:100%;padding:var(--os-space-1) var(--os-space-2);border-radius:var(--os-r-xs);
  cursor:pointer;font-family:var(--os-font-mono);font-size:var(--os-text-sm)}
.tt-dialog button.tt-entry:hover{background:var(--os-hover)}
.tt-dialog button.tt-entry:focus-visible{outline:2px solid var(--os-focus)}
.tt-dialog .tt-fork{display:grid;gap:var(--os-space-1);padding:var(--os-space-2) 0;border-top:1px solid var(--os-line)}
.tt-dialog .tt-actions{display:flex;flex-wrap:wrap;gap:var(--os-space-2)}
`;

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {Document} doc
 * @param {K} tag
 * @param {Record<string, unknown>} [props]
 * @param {...(Node | string | null | false | undefined | (Node | string | null | false | undefined)[])} children
 * @returns {HTMLElementTagNameMap[K]}
 */
const el = (doc, tag, props = {}, ...children) => {
  const node = doc.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key in node) Object.assign(node, { [key]: value });
    else node.setAttribute(key, String(value));
  }
  node.append(...children.flat().filter(/** @returns {child is Node | string} */ child => child !== null && child !== undefined && child !== false));
  return node;
};
// Why the files at a moment cannot show, in plain words (Chronolog's TIME_TRAVEL_* refusals)
const PAST_REFUSED = {
  TIME_TRAVEL_UNAVAILABLE: 'Files at this moment need a newer Chronolog. The windows show what each one kept of it.',
  TIME_TRAVEL_BEFORE_HISTORY: 'This moment is older than the history this device holds. The windows show what each one kept of it.',
  TIME_TRAVEL_NO_ACCESS: 'This moment includes a private part you cannot see, so its files are not shown.',
  TIME_TRAVEL_UNKNOWN_FACT: 'This moment is not in this computer\'s history on this device.',
};
const stamp = (/** @type {number} */ ms) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }).replace(':', '.');
const clock = (/** @type {number} */ ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const depth = (/** @type {string} */ path) => path.split('/').length - 2;
const parentOf = (/** @type {string} */ path) => path.slice(0, path.lastIndexOf('/')) || '/';

/**
 * The Desktop's time travel. `guard(session)` is the session the rest of the page writes through:
 * it refuses every shared write while an earlier moment is shown. `attach(deps)` mounts the
 * timeline once the workspace is open. Until then links wait.
 */
/**
 * `fork({ at, label })` opens a private fork and answers whether it did (private-fork.mjs);
 * `blocked()` is why the shared computer cannot be written to besides an earlier moment being shown
 * (null: it can); `leaveFork()` goes back to it.
 * @param {{ doc?: Document, fork?: (options: { at: import('./machine-forks.mjs').Moment, label: string }) => Promise<boolean>, blocked?: () => Error | null, leaveFork?: () => unknown }} [options]
 */
export function createTimeTravel({ doc = globalThis.document, fork = async () => false, blocked = () => null, leaveFork = () => {} } = {}) {
  /** @type {Timeline} unset until the bar first opens */
  let timeline;
  /** @type {TimeTravelDeps} set by `attach` */
  let deps;
  /** @type {DeepLink | null} */
  let pending = null;
  /** @type {Map<string, Set<(detail: any) => unknown>>} detail differs by event name, passed on unread here */
  const listeners = new Map();
  const emit = (/** @type {'restored' | 'forked' | 'viewed'} */ name, /** @type {unknown} */ detail) => { for (const fn of [...(listeners.get(name) ?? [])]) { try { fn(detail); } catch {} } };
  const on = (/** @type {'restored' | 'forked' | 'viewed'} */ name, /** @type {(detail: any) => unknown} */ fn) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)?.add(fn);
    return () => listeners.get(name)?.delete(fn);
  };
  let closes = 0; // How often the history bar was put away
  const gate = { canWrite: () => !blocked() && (!timeline || timeline.canWrite()) };
  // What the past view shows besides the moment, kept in the address while it is shown
  let focus = /** @type {{ file: string | null, window: string | null }} */ ({ file: null, window: null });
  let ownsAddress = false;
  /** @type {ReturnType<typeof mountUi>} set by `attach` */
  let ui;
  /** @type {Map<string, string>} display names by member */
  let names = new Map();
  // Forks others can open, recorded in the window manager (`recordFork`): each a log of its own beside
  // the page's. A host keeps one log for a page, so the Desktop makes private forks only
  // (private-fork.mjs) and still opens the recorded ones it finds. The shelf holds those open in this
  // tab (machine-forks.mjs).
  const shelf = createForkShelf({ fork: /** @type {() => ForkHandle} */ (() => { throw Error('A recorded fork is opened, not made.'); }), onChange: () => void refreshForks() });
  const wmUpdate = (/** @type {string} */ command, /** @type {Record<string, unknown>} */ args) => ({ topic: 'wm', command, input: { command, arguments: args } });
  /** @type {Record<string, string | undefined>} */
  const FORK_REFUSED = {
    'wm:fork_limit': 'This page keeps as many forks as it allows for you. Discard one first.',
    'wm:not_fork_maker': 'Only whoever made a fork, or an administrator, can discard it.',
    'wm:invalid_fork': 'This fork could not be recorded.',
  };
  // wasm-os's types name their own copy of peer-session until a release ships them: the same session
  const osSession = () => /** @type {import('@chronolog/wasm-os/shapes').Session & import('@chronolog/wasm-os/shapes').OsApp} */ (/** @type {unknown} */ (deps.session));
  async function submitWm(/** @type {string} */ command, /** @type {Record<string, unknown>} */ args, /** @type {string} */ operationId) {
    // A fork's record changes the present on purpose, also while the past is shown: the session itself
    const op = await /** @type {import('./page.mjs').DesktopSession} a page log with domains submits OS updates */ (/** @type {unknown} */ (deps.session))
      .submit({ domain: resolveDesktopDomain(deps.session), operationId, updates: [wmUpdate(command, args)] });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw Object.assign(Error(FORK_REFUSED[done.rejectionCode ?? ''] ?? `Refused: ${done.rejectionCode ?? 'unknown reason'}`), { code: done.rejectionCode });
  }
  // Open a recorded fork in this tab: join its branch once
  const joinFork = (/** @type {ForkRecord} */ record) => shelf.make({ id: record.id, label: record.name, at: record.moment ? { factId: record.moment } : null, open: async () => {
    const branch = await deps.session.joinBranch(record.genesis);
    return { id: record.id, branch, query: (/** @type {string} */ topic, /** @type {unknown} */ input) => branch.query(topic, input), discard: () => branch.close() };
  } });
  /** @returns {Promise<ForkRecord[]>} */
  async function forkRecords() {
    const wm = await deps.session.query('wm', { query: 'wm', arguments: {} }).then(answer => /** @type {{ forkList?: ForkRecord[] } | null} */ (answer), () => null);
    return Array.isArray(wm?.forkList) ? wm.forkList : [];
  }
  async function refreshForks() {
    const records = deps ? await forkRecords() : [];
    ui?.renderForks?.(records, shelf.list());
    forksDialog?.render(records, shelf.list());
  }
  // Each shared window's title-bar menu copies its link (while the past is shown, each window's
  // card under "Windows then" copies its link at that moment)
  addWindowMenuItem(win => (win?.isLocal || !win?.id ? null
    : { id: 'copy-link', text: 'Copy link to this window', run: () => copyLink({ window: win.id }, win.title || 'this window') }));

  function syncAddress() {
    const state = timeline?.state;
    if (state?.mode === 'past' && state.selected) {
      replaceDeepLink({ at: state.selected.id, ...(focus.window ? { window: focus.window } : {}), ...(focus.file ? { file: focus.file } : {}) });
      ownsAddress = true;
    } else if (ownsAddress) {
      replaceDeepLink(null);
      ownsAddress = false;
    }
  }

  const who = (/** @type {Partial<Moment> & { account?: string | null } | null | undefined} */ moment) => {
    if (!moment?.author) return null;
    if (moment.author === deps?.session?.publicKeyHex) return 'You';
    return names.get(moment.author) ?? moment.account ?? null;
  };

  async function loadNames() {
    try {
      const members = await deps.session.members?.();
      names = new Map((members ?? []).flatMap(m => (m?.principalHex && m.displayName ? [/** @type {[string, string]} */ ([m.principalHex, m.displayName])] : [])));
    } catch { /* Names are a nicety: the moment's text stays without them */ }
  }

  /** @returns {Timeline} */
  function ensureTimeline() {
    if (timeline) return timeline;
    timeline = createMachineTimeline({
      listMoments: async args => (await loadTimeline()).machineMoments(deps.session, args),
      openPast: async moment => (await loadTimeline()).openPast(osSession(), { factId: moment.id }),
      onChange: state => {
        ui?.render(state);
        syncAddress();
        if (state.mode === 'past' && !state.opening) emit('viewed', state);
      },
    });
    void loadNames();
    return timeline;
  }

  /** Open the timeline bar and load its moments (lazy: nothing loads before this). */
  async function open() {
    if (!deps) return;
    if (blocked()) { toast('History shows the shared computer. Go back to it first.', { action: { text: 'Go back', onClick: () => leaveFork() } }); return; }
    const shown = ensureTimeline();
    ui.showBar(true);
    void refreshForks();
    await shown.load();
  }

  function linkFor(/** @type {DeepLink} */ target) {
    return deepLinkUrl(target);
  }

  async function copyLink(/** @type {DeepLink} */ target, /** @type {string} */ what) {
    const url = linkFor(target);
    if (await copyDeepLink(url)) toast(`Link to ${what} copied`, { tone: 'ok' });
    else openDialog({ title: 'Copy this link', body: [el(doc, 'p', { className: 'tt-note' }, 'Your browser did not allow copying. Select the link and copy it.'),
      el(doc, 'input', { type: 'text', value: url, readOnly: true, className: 'os-input', style: 'width:100%' })] });
  }

  // ─────────────────────────────────────────────── the past view
  function mountUi() {
    if (!doc.getElementById('tt-style')) doc.head.append(el(doc, 'style', { id: 'tt-style', textContent: STYLE }));
    const chassis = doc.getElementById('computer-chassis') ?? doc.body;
    const layout = doc.getElementById('shell-layout') ?? chassis;
    const desktop = doc.getElementById('desktop');
    const taskbar = doc.getElementById('taskbar');
    // No always-on History button: the bar opens from the command palette ("Time travel"), the
    // agent chip's "Review & rewind", the Welcome checklist and Alt+Shift+[ (`open()`).

    const range = el(doc, 'input', { type: 'range', min: '0', max: '0', value: '0', className: 'tt-range', 'aria-label': 'Moment to show' });
    const markers = el(doc, 'div', { className: 'tt-markers', 'aria-label': 'Timeline event markers' });
    const trackWrap = el(doc, 'div', { className: 'tt-track-wrap' }, range, markers);
    const output = el(doc, 'output', { 'aria-live': 'off' }, 'Now');
    const back = button('', { variant: 'ghost', size: 'sm', label: 'One moment earlier', title: 'One moment earlier (Alt+Shift+[)', onClick: () => { stopPlay(); void timeline?.step(-1); } });
    back.textContent = '◀';
    const fwd = button('', { variant: 'ghost', size: 'sm', label: 'One moment later', title: 'One moment later (Alt+Shift+])', onClick: () => { stopPlay(); void timeline?.step(+1); } });
    fwd.textContent = '▶';
    /** @type {ReturnType<typeof setInterval> | null} */
    let playTimer = null;
    const stopPlay = () => {
      if (playTimer) { clearInterval(playTimer); playTimer = null; }
      playBtn.textContent = '▶ Play';
      playBtn.setAttribute('aria-pressed', 'false');
    };
    const playBtn = button('▶ Play', {
      variant: 'ghost',
      size: 'sm',
      title: 'Animate through workspace history',
      onClick: () => {
        if (playTimer) { stopPlay(); return; }
        const list = moments();
        if (list.length < 2) return;
        playBtn.textContent = '⏸ Pause';
        playBtn.setAttribute('aria-pressed', 'true');
        if (timeline?.state.mode !== 'past') void timeline?.view(0);
        playTimer = setInterval(() => {
          const cur = timeline?.state;
          if (!cur || cur.mode !== 'past') { stopPlay(); return; }
          const idx = cur.moments.findIndex(m => m.id === cur.selected?.id);
          if (idx < 0 || idx >= cur.moments.length - 1) {
            stopPlay();
            timeline?.backToNow();
            return;
          }
          void timeline?.step(+1);
        }, 900);
      },
    });
    playBtn.setAttribute('aria-pressed', 'false');
    const now = button('Now', { variant: 'primary', size: 'sm', title: 'Back to the present', onClick: () => { stopPlay(); timeline?.backToNow(); } });
    now.dataset.action = 'tt-now';
    const closeBar = () => { closes++; stopPlay(); timeline?.backToNow(); showBar(false); };
    const close = button('Close', { variant: 'secondary', size: 'sm', title: 'Back to now, and put the history bar away (Escape)', onClick: closeBar });
    close.dataset.action = 'tt-close';
    const forkNow = button('Fork', { variant: 'ghost', size: 'sm', title: 'Open a private copy of this computer as it is now', onClick: () => void makeFork() });
    forkNow.dataset.action = 'tt-fork-now';
    const bar = el(doc, 'section', { id: 'tt-bar', hidden: true, 'aria-label': 'History of this computer' },
      el(doc, 'div', { className: 'tt-row tt-head' }, badge('History', 'warn', { dot: false }), output, forkNow, now, close),
      el(doc, 'div', { className: 'tt-row' }, back, playBtn, trackWrap, fwd));
    // Escape goes back to now, and from now puts the bar away
    bar.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (timeline?.state.mode === 'past') { stopPlay(); timeline.backToNow(); } else closeBar();
    });
    if (taskbar?.parentNode) taskbar.parentNode.insertBefore(bar, taskbar); else chassis.append(bar);

    // Scrubbing shows the moment's text at once and opens the machine there when the thumb rests
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let settle;
    const moments = () => timeline?.state.moments ?? [];
    range.addEventListener('input', () => {
      stopPlay();
      const i = Number(range.value);
      const m = i >= moments().length - 1 ? null : moments()[i];
      output.textContent = m ? momentText(m, { who }) : 'Now';
      range.setAttribute('aria-valuetext', output.textContent);
      clearTimeout(settle);
      settle = setTimeout(() => void (m ? timeline.view(i) : timeline.backToNow()), 180);
    });

    const pastLayer = el(doc, 'div', { id: 'tt-past', hidden: true, role: 'region', 'aria-label': 'This computer at an earlier moment' });
    if (getComputedStyle(layout).position === 'static') layout.style.position = 'relative';
    layout.append(pastLayer);

    function showBar(/** @type {boolean} */ shown) {
      bar.hidden = !shown;
      if (shown) range.focus({ preventScroll: true });
    }

    /** @type {string | null} */
    let renderedFor = null;
    function render(/** @type {TimelineState} */ state) {
      const count = state.moments.length;
      range.max = String(Math.max(0, count - 1));
      range.disabled = count < 2;
      const index = state.mode === 'past' ? state.moments.findIndex(m => m.id === state.selected?.id) : count - 1;
      range.value = String(Math.max(0, index));
      playBtn.disabled = count < 2;
      // Render color-coded clickable event dots along the timeline track
      if (count >= 2) {
        const stride = Math.max(1, Math.ceil(count / 60));
        /** @type {HTMLButtonElement[]} */
        const dots = [];
        for (let i = 0; i < count; i += stride) {
          const m = state.moments[i];
          const text = momentText(m, { who });
          const tone = /fork/iu.test(text)
            ? 'fork'
            : /agent/iu.test(text)
              ? 'agent'
              : m?.author === deps?.session?.publicKeyHex
                ? 'self'
                : 'peer';
          const pct = count > 1 ? (i / (count - 1)) * 100 : 100;
          const dot = el(doc, 'button', {
            type: 'button',
            className: 'tt-dot',
            title: text,
            'aria-label': text,
            'aria-current': String(i === index),
            dataset: { tone },
          });
          dot.style.left = `${pct.toFixed(2)}%`;
          dot.onclick = () => {
            stopPlay();
            if (i >= count - 1) timeline?.backToNow();
            else void timeline?.view(i);
          };
          dots.push(dot);
        }
        markers.replaceChildren(...dots);
      } else {
        markers.replaceChildren();
      }
      output.textContent = state.loading && !count ? 'Loading history…' : state.error ? 'History unavailable: ' + state.error
        : state.mode === 'past' ? momentText(state.selected, { who }) : count ? `Now · ${count === 1 ? '1 moment' : `${count} moments`}` : 'Now · nothing has changed yet';
      range.setAttribute('aria-valuetext', output.textContent);
      back.disabled = count < 2 || index <= 0;
      fwd.disabled = state.mode !== 'past';
      now.disabled = state.mode !== 'past';
      const past = state.mode === 'past';
      chassis.classList.toggle('tt-viewing-past', past);
      if (desktop) desktop.inert = past;
      pastLayer.hidden = !past;
      if (!past) { if (renderedFor) announce('Back to now'); renderedFor = null; focus = { file: null, window: null }; pastLayer.replaceChildren(); return; }
      const shown = /** @type {PastState} */ (state); // a past state names its moment
      const key = shown.selected.id + '|' + (state.opening ? 'opening' : state.past ? 'open' : state.pastError?.code ?? '');
      if (key === renderedFor) return;
      if (renderedFor?.split('|')[0] !== shown.selected.id) announce('Viewing ' + momentText(shown.selected, { who }));
      renderedFor = key;
      renderPast(shown);
    }

    function renderPast(/** @type {PastState} */ state) {
      const moment = state.selected;
      // A step at or before the moment that this device never answered: a fork would have to run it
      const desktopDomain = resolveDesktopDomain(deps.session);
      const unanswered = state.past?.at?.pending?.some(p => p.domain === desktopDomain) === true;
      const canFork = typeof deps.session.readViewAt === 'function' && Boolean(state.past) && !unanswered;
      const banner = el(doc, 'div', { className: 'tt-banner' },
        badge('Earlier moment', 'warn', { title: 'Nothing you do here changes the present' }),
        el(doc, 'strong', {}, momentText(moment, { who })),
        button('Back to now', { variant: 'primary', title: 'Close history and go back to the present', onClick: closeBar }),
        button('Compare with now', { disabled: !state.past, title: state.past ? 'What changed since this moment' : 'Needs a newer Chronolog', onClick: () => void showCompare(state) }),
        button('Fork from here', { variant: 'shared', disabled: !canFork, title: canFork ? 'Open a private copy of the whole computer as it was here. Only you see it' : unanswered ? 'A step here was never run on this device, so it cannot be forked from here' : 'Forking an earlier moment needs a newer Chronolog',
          onClick: () => void forkHere(state) }),
        button('Copy link', { title: 'A link that opens this moment', onClick: () => void copyLink({ at: moment.id }, 'this moment') }));
      banner.querySelectorAll('button').forEach(b => { if (b.textContent === 'Back to now') b.dataset.action = 'tt-back-to-now'; if (b.textContent === 'Fork from here') b.dataset.action = 'tt-fork'; });
      const body = el(doc, 'div', { className: 'tt-grid' });
      pastLayer.replaceChildren(banner, ...pastNotes(state.past?.at), body);
      if (state.opening) { body.append(el(doc, 'p', { className: 'tt-note', role: 'status' }, 'Opening this moment…')); return; }
      body.append(filesPanel(state), windowsPanel(state));
    }

    // What this view of the moment could not show, said plainly (Chronolog's LogMoment)
    function pastNotes(/** @type {PastView['at'] | undefined} */ at) {
      if (!at) return [];
      /** @type {[kind: string, text: string][]} */
      const notes = [];
      if (at.final === false) notes.push(['provisional', 'This moment may still change: a change made earlier elsewhere can still arrive.']);
      if (at.pending?.length) notes.push(['pending', `Some changes here were never run on this device, so ${at.pending.length === 1 ? 'one part shows' : 'those parts show'} how things were just before them.`]);
      const then = at.withheld?.filter(w => w.access === 'then') ?? [];
      const now = at.withheld?.filter(w => w.access !== 'then') ?? [];
      if (then.length) notes.push(['withheld-then', `${then.length === 1 ? 'One private part is' : `${then.length} private parts are`} left out: you could not see ${then.length === 1 ? 'it' : 'them'} at that moment.`]);
      if (now.length) notes.push(['withheld-now', `${now.length === 1 ? 'One private part is' : `${now.length} private parts are`} left out: you can no longer see ${now.length === 1 ? 'it' : 'them'}.`]);
      return notes.map(([kind, text]) => el(doc, 'p', { className: 'tt-note', dataset: { ttMoment: kind } }, text));
    }

    // Files then: the drive at that moment, from one tree query; a file's preview reads 16 KiB
    function filesPanel(/** @type {PastState} */ state) {
      if (!state.past) {
        const why = PAST_REFUSED[/** @type {keyof typeof PAST_REFUSED} */ (state.pastError?.code)] ?? state.pastError?.message ?? 'The files at this moment are not available.';
        return panel({ title: 'Files then', body: [el(doc, 'p', { className: 'tt-note', dataset: { ttFiles: 'unavailable' } }, why)], doc });
      }
      const source = pastSource(state);
      const browser = filesBrowser(state.past, {
        label: 'Files at this moment', missing: path => `${path} did not exist at this moment.`,
        current: () => focus.file,
        onSelect: path => { focus = { ...focus, file: path }; syncAddress(); },
        actions: entry => {
          const restoreBtn = button(entry.kind === 'dir' ? 'Restore this folder' : 'Restore this file', { variant: 'primary', onClick: () => void restore(source, entry.path) });
          restoreBtn.dataset.action = 'tt-restore';
          return [restoreBtn, button('Copy link', { onClick: () => void copyLink({ at: state.selected.id, file: entry.path }, entry.path) })];
        },
      });
      ui.selectFile = browser.select;
      // Still wanted once the drive is read: going back to now clears it
      const wanted = focus.file;
      if (wanted) void browser.ready.then(() => (focus.file === wanted ? browser.select(wanted) : undefined));
      return panel({ title: 'Files then', body: browser.nodes, doc });
    }

    // Windows then: from the past window manager when it can be read, else what each window kept
    function windowsPanel(/** @type {PastState} */ state) {
      const list = el(doc, 'div', {});
      const host = panel({ title: 'Windows then', body: [list], doc });
      const card = (/** @type {string} */ id, /** @type {string} */ title, /** @type {string[]} */ lines, /** @type {string | null} */ screen = null) => {
        const node = el(doc, 'div', { className: 'tt-win', dataset: { window: id, highlight: String(focus.window === id) } },
          el(doc, 'strong', {}, title), ...lines.map(line => el(doc, 'span', { className: 'tt-note' }, line)), screen ? el(doc, 'pre', { 'aria-label': 'Screen then' }, screen) : null,
          el(doc, 'div', { className: 'tt-actions' }, button('Copy link', { size: 'sm', onClick: () => void copyLink({ at: state.selected.id, window: id }, title) })));
        return node;
      };
      const tail = (/** @type {unknown} */ text) => (typeof text === 'string' && text ? (text.length > SCREEN_CHARS ? '…' + text.slice(-SCREEN_CHARS) : text) : null);
      const past = state.past;
      if (past) {
        list.append(el(doc, 'p', { className: 'tt-note', role: 'status' }, 'Reading the windows…'));
        void (async () => {
          const wm = /** @type {Partial<import('./desktop-store.mjs').WmState> | null} */ (await past.query('wm', { query: 'wm', arguments: {} }).catch(() => null));
          const wins = Array.isArray(wm?.list) ? wm.list : Object.values(wm?.windows ?? {});
          const cards = await Promise.all(wins.map(async win => {
            const point = win.points?.at?.(-1);
            const proc = /** @type {import('@chronolog/wasm-os/shapes').ProcRecord | null} */ (win.pid ? await past.query(/** @type {string} */ (win.procTopic), { query: 'get', arguments: { pid: win.pid } }).catch(() => null) : null);
            return card(win.id, win.title || win.appName || win.kind, [point ? 'At: ' + (point.action?.summary || point.label || 'a saved step') : proc ? `Step ${proc.step ?? 0} · ${proc.status ?? ''}` : 'Open'], tail(proc?.stdout));
          }));
          list.replaceChildren(...(cards.length ? cards : [el(doc, 'p', { className: 'tt-note' }, 'No shared windows were open.')]));
          ui.highlightWindow?.(focus.window);
        })();
        return host;
      }
      const wins = deps.windows();
      const kept = retainedAt(wins, state.selected.atMs ?? 0, { proc: deps.procOf });
      const cards = kept.map(k => {
        const win = /** @type {DesktopWindow} */ (wins.find(w => w.id === k.id)); // `kept` is one per window of `wins`
        const title = win.title || win.appName || win.kind || 'Window';
        if (k.status === 'point') return card(k.id, title, ['At: ' + (k.point.action?.summary || k.point.label || 'a saved step') + (Number.isFinite(k.point.time) ? ' · ' + new Date(k.point.time).toLocaleTimeString() : ''), 'Its History shows this point in full.']);
        if (k.status === 'step') return card(k.id, title, [`Step ${k.step.step} · ${new Date(/** @type {number} */ (k.step.timeMs)).toLocaleTimeString()}`], tail(k.step.stdout));
        if (k.status === 'later') return card(k.id, title, ['Opened after this moment.']);
        if (k.status === 'not-kept') return card(k.id, title, ['Its history no longer reaches back this far.']);
        return card(k.id, title, ['This window keeps no history of its own.']);
      });
      list.replaceChildren(...(cards.length ? cards : [el(doc, 'p', { className: 'tt-note' }, 'No windows are open now.')]));
      return host;
    }

    // Compare: the moment shown against now; either side opens what it lists
    function showCompare(/** @type {PastState} */ state) {
      /** @type {Side} */
      const then = { label: 'Then', machine: /** @type {PastView} */ (state.past), open: item => (item.kind === 'file' ? ui.selectFile?.(item.id) : item.kind === 'window' ? ui.highlightWindow?.(item.id) : null) };
      void compareMachines(then, presentSide(), { title: 'Changed since then' });
    }

    // The recorded forks of this computer, when it has any
    const forksBtn = button('Forks', { variant: 'ghost', size: 'sm', title: 'Forks of this computer, and Compare', onClick: () => showForks() });
    forksBtn.dataset.action = 'tt-forks';
    forksBtn.hidden = true;
    now.before(forksBtn);

    return {
      showBar, render, close: closeBar, stop: stopPlay,
      renderForks(/** @type {ForkRecord[]} */ records, /** @type {ForkEntry[]} */ _open) { forksBtn.hidden = !records.length; forksBtn.textContent = `Forks (${records.length})`; },
      selectFile: /** @type {((path: string) => Promise<void>) | null} */ (null),
      highlightWindow(/** @type {string | null | undefined} */ id) {
        for (const node of pastLayer.querySelectorAll('.tt-win')) { const card = /** @type {HTMLElement} */ (node); card.dataset.highlight = String(card.dataset.window === id); }
        pastLayer.querySelector(`.tt-win[data-window="${CSS.escape(id ?? '')}"]`)?.scrollIntoView({ block: 'nearest' });
      },
      layer: pastLayer,
    };
  }

  // ─────────────────────────────────────────────── machines: files, compare, restore
  // A drive as a list to browse: search, folders that open, a file's start, actions for what is chosen
  /**
   * @param {Machine} machine
   * @param {{ label: string, missing: (path: string) => string, actions: (entry: FileRow) => Node[], current?: () => string | null, onSelect?: (path: string) => unknown }} options
   */
  function filesBrowser(machine, { label, missing, actions, current = () => null, onSelect = () => {} }) {
    const list = el(doc, 'ul', { 'aria-label': label });
    const detail = el(doc, 'div', { role: 'region', 'aria-label': 'Selected file' });
    const filter = el(doc, 'input', { type: 'search', placeholder: 'Find a file', 'aria-label': 'Find a file', className: 'os-input' });
    const expanded = new Set(['/', '/home', '/shared']);
    /** @type {FileRow[]} */
    let entries = [];
    const draw = () => {
      const q = filter.value.trim().toLowerCase();
      const shown = entries.filter(e => (q ? e.path.toLowerCase().includes(q) : expanded.has(parentOf(e.path))));
      list.replaceChildren(...shown.slice(0, 400).map(e => {
        const name = q ? e.path : e.path.slice(e.path.lastIndexOf('/') + 1) + (e.kind === 'dir' ? '/' : '');
        const item = el(doc, 'button', { className: 'tt-entry', type: 'button', 'aria-current': String(current() === e.path), dataset: { path: e.path, kind: e.kind } },
          el(doc, 'span', { style: q ? '' : `padding-left:${depth(e.path)}ch` }, (e.kind === 'dir' ? (expanded.has(e.path) ? '▾ ' : '▸ ') : '  ') + name));
        item.onclick = () => {
          if (e.kind === 'dir') { if (expanded.has(e.path)) expanded.delete(e.path); else expanded.add(e.path); }
          void select(e.path);
          draw();
        };
        return el(doc, 'li', {}, item);
      }));
      if (shown.length > 400) list.append(el(doc, 'li', { className: 'tt-note' }, `${shown.length - 400} more: narrow the search`));
      if (!shown.length) list.append(el(doc, 'li', { className: 'tt-note' }, q ? 'No file matches.' : 'The drive is empty.'));
    };
    filter.oninput = draw;
    async function show(/** @type {string} */ path) {
      onSelect(path);
      const entry = entries.find(e => e.path === path);
      detail.replaceChildren();
      if (!entry) { detail.append(el(doc, 'p', { className: 'tt-note' }, missing(path))); return; }
      const row = el(doc, 'div', { className: 'tt-actions' }, ...actions(entry));
      detail.append(el(doc, 'p', {}, el(doc, 'code', {}, path)), row);
      if (entry.kind !== 'file') return;
      try {
        const res = /** @type {string | { text?: unknown, size?: number } | null | undefined} */ (await machine.query('vfs', { query: 'readRange', arguments: { path, length: PREVIEW_BYTES, encoding: 'utf8' } }));
        const text = typeof res === 'string' ? res : res?.text;
        detail.insertBefore(typeof text === 'string' ? el(doc, 'pre', {}, text + (((typeof res === 'string' ? 0 : res?.size) ?? 0) > PREVIEW_BYTES ? '\n…' : ''))
          : el(doc, 'p', { className: 'tt-note' }, 'This file is stored by reference: it is copied whole.'), row);
      } catch (error) { detail.insertBefore(el(doc, 'p', { className: 'tt-note' }, 'Could not read it: ' + failureOf(error).message), row); }
    }
    /** @returns {Promise<void>} */
    async function select(/** @type {string} */ path) {
      await ready;
      for (let p = parentOf(path); p !== '/'; p = parentOf(p)) expanded.add(p);
      draw();
      await show(path);
    }
    list.append(el(doc, 'li', { className: 'tt-note', role: 'status' }, 'Reading the drive…'));
    /** @type {Promise<void>} */
    const ready = machine.query('vfs', { query: 'tree', arguments: {} }).then(answer => {
      const tree = /** @type {{ entries?: FileRow[] } | null | undefined} */ (answer);
      entries = (tree?.entries ?? []).filter(e => typeof e?.path === 'string' && e.path !== '/').sort((a, b) => (a.path < b.path ? -1 : 1));
      draw();
    }, error => { list.replaceChildren(el(doc, 'li', { className: 'tt-note' }, 'Could not read the drive: ' + error.message)); });
    return { nodes: [filter, list, detail], select, ready };
  }

  // The present as a side of a comparison: opening leaves the past first
  /** @returns {Side} */
  const presentSide = (label = 'Now') => ({
    label, machine: deps.session,
    open: item => {
      timeline?.backToNow();
      if (item.kind === 'file') void deps.openFile?.(item.id);
      else if (item.kind === 'window') deps.focusWindow?.(item.id);
    },
  });
  /** @returns {Side} */
  const forkSide = (/** @type {ForkEntry} */ entry) => ({
    label: entry.label, machine: /** @type {ForkHandle} */ (entry.handle), // an entry `make` resolved has its handle
    open: item => (item.kind === 'file' ? showForkFiles(entry, item.id) : null),
    opens: kind => kind === 'file',
  });
  const pastSource = (/** @type {PastState} */ state) => /** @type {RestoreSource} */ ({ machine: state.past, key: state.selected.id, label: stamp(state.selected.atMs ?? Date.now()), what: 'at that moment' });
  // A fork keeps changing, so each look at it restores under its own operation id
  const forkSource = (/** @type {ForkEntry} */ entry) => /** @type {RestoreSource} */ ({ machine: entry.handle, key: `${entry.id}.${crypto.randomUUID()}`, label: entry.label, what: 'in ' + entry.label });

  /** Compare two machines (`{ label, machine, open(item), opens?(kind) }`) in a dialog: what differs, each side openable. */
  async function compareMachines(/** @type {Side} */ left, /** @type {Side} */ right, { title = `${left.label} and ${right.label}` } = {}) {
    const body = el(doc, 'div', { className: 'tt-dialog' }, el(doc, 'p', { className: 'tt-note', role: 'status' }, 'Comparing…'));
    const dialog = openDialog({ title, body: [body], label: 'Compare' });
    dialog.dialog.dataset.compare = `${left.label}|${right.label}`;
    try {
      const { diffMachines } = await loadTimeline();
      const sections = diffSections(await diffMachines(left.machine, right.machine, { wmTopic: 'wm' }), { left: left.label, right: right.label });
      const summary = diffSummary(sections);
      announce(summary);
      const sideButton = (/** @type {string} */ side, /** @type {DiffItem} */ item) => {
        const target = side === 'left' ? left : right;
        if (target.opens && !target.opens(item.kind)) return null;
        if (item.kind === 'process') return null;
        return button(`Open in ${target.label}`, { size: 'sm', variant: 'ghost', onClick: () => { dialog.close('open'); target.open(item); } });
      };
      const readFileText = async (/** @type {Machine} */ machine, /** @type {string} */ path) => {
        const res = /** @type {string | { text?: unknown } | null | undefined} */ (await machine.query('vfs', { query: 'readRange', arguments: { path, length: PREVIEW_BYTES, encoding: 'utf8' } }).catch(() => null));
        return typeof res === 'string' ? res : typeof res?.text === 'string' ? res.text : '';
      };
      const renderItemRow = (/** @type {DiffItem} */ item) => {
        const li = el(doc, 'li', { dataset: { kind: item.kind, id: item.id } },
          el(doc, 'code', {}, item.id), item.text ? ' ' + item.text : null, ...item.sides.map(side => sideButton(side, item)));
        if (item.kind === 'file') {
          /** @type {HTMLElement | null} */
          let diffBox = null;
          const diffBtn = button('Diff', {
            size: 'sm',
            variant: 'ghost',
            onClick: async () => {
              if (diffBox) {
                diffBox.remove();
                diffBox = null;
                diffBtn.textContent = 'Diff';
                return;
              }
              diffBtn.disabled = true;
              try {
                const [beforeText, afterText] = await Promise.all([
                  readFileText(left.machine, item.id),
                  readFileText(right.machine, item.id),
                ]);
                const { rows, added, removed } = diffLines(beforeText, afterText);
                diffBox = el(doc, 'div', { className: 'tt-diff-box' });
                if (!rows.length) {
                  diffBox.textContent = 'Identical UTF-8 preview (binary or metadata change).';
                } else {
                  diffBox.append(el(doc, 'div', { className: 'tt-note' }, `+${added} / -${removed} lines (${left.label} → ${right.label})`));
                  for (const row of rows.slice(0, 180)) {
                    const cls = row.type === 'add' ? 'tt-diff-add' : row.type === 'del' ? 'tt-diff-del' : 'tt-diff-ctx';
                    const mark = row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' ';
                    const num = row.newLine ?? row.oldLine ?? '';
                    diffBox.append(el(doc, 'div', { className: cls }, `${String(num).padStart(4, ' ')} ${mark} ${row.text}`));
                  }
                }
                li.append(diffBox);
                diffBtn.textContent = 'Hide diff';
              } finally {
                diffBtn.disabled = false;
              }
            },
          });
          li.append(diffBtn);
        }
        return li;
      };
      body.replaceChildren(el(doc, 'p', { dataset: { summary: 'true' } }, summary), ...sections.flatMap(section => [
        el(doc, 'h3', {}, `${section.title} (${section.total})`),
        el(doc, 'ul', {}, section.items.map(renderItemRow),
          section.more ? el(doc, 'li', { className: 'tt-note' }, `and ${section.more} more`) : null),
      ]));
    } catch (error) {
      body.replaceChildren(el(doc, 'p', { className: 'tt-note' }, 'Could not compare: ' + failureOf(error).message));
    }
  }

  // Restore `path` from a source (a moment, a fork) into the present, in one operation
  async function restore(/** @type {RestoreSource} */ source, /** @type {string} */ path, /** @type {'refuse' | 'replace' | 'keep-both'} */ onConflict = 'refuse') {
    // A moment with a change this device never ran shows how things were just before it: say so first
    if (onConflict === 'refuse' && source.machine?.at?.pending?.some(p => p.domain === resolveDesktopDomain(deps.session))) {
      const { closed } = openDialog({
        title: 'Restore from before a change?',
        body: [el(doc, 'p', {}, 'A change at this moment was never run on this device, so what you restore is how it was just before that change.')],
        actions: [{ text: 'Restore anyway', variant: 'primary', value: 'restore' }, { text: 'Cancel', variant: 'ghost', value: 'cancel' }],
      });
      if (await closed !== 'restore') return;
    }
    const { restoreFromPast, restoreOperationId } = await loadTimeline();
    try {
      // Restore writes to the present on purpose: through the session itself, not the guarded one
      const result = await restoreFromPast(osSession(), source.machine, path, {
        onConflict, label: source.label,
        operationId: await restoreOperationId(source.key, path, onConflict),
      });
      const done = /** @type {{ outcome: string, rejectionCode?: string | null }} */ (result.operation ? await /** @type {import('@chronolog/peer-session').LogOperation} */ (result.operation).materialized() : { outcome: 'accepted' });
      if (done.outcome !== 'accepted') throw Object.assign(Error(done.rejectionCode === 'vfs:version_conflict'
        ? 'Someone changed it while you restored. Nothing was restored; try again.' : 'The restore was refused: ' + (done.rejectionCode ?? 'unknown reason')), { code: done.rejectionCode });
      const count = result.created.length + result.replaced.length + result.kept.length;
      toast(count ? `Restored ${path}${result.kept.length ? ' beside the newer copy' : ''}` : `${path} is already as it was`, {
        tone: 'ok', ...(timeline?.state.mode === 'past' ? { action: { text: 'Back to now', onClick: () => timeline.backToNow() } } : {}) });
      emit('restored', { path, source: source.key });
    } catch (caught) {
      const error = failureOf(caught);
      if (error?.code !== 'RESTORE_CONFLICT') {
        toast(error?.code === 'RESTORE_NOT_FOUND' ? `${path} is not there ${source.what}.` : error.message, { tone: 'danger' });
        return;
      }
      const paths = error.paths ?? []; // a RESTORE_CONFLICT lists them
      const listed = paths.slice(0, 8).map(p => el(doc, 'li', {}, el(doc, 'code', {}, p)));
      const { closed } = openDialog({
        title: 'Newer here now',
        body: [el(doc, 'p', {}, `${paths.length} ${paths.length === 1 ? 'path holds' : 'paths hold'} something different now:`), el(doc, 'ul', {}, listed),
          el(doc, 'p', { className: 'tt-note' }, 'Keep both puts the copy beside what is there now. Replace writes over it.')],
        actions: [{ text: 'Keep both', variant: 'primary', value: 'keep-both' }, { text: 'Replace', variant: 'danger', value: 'replace' }, { text: 'Cancel', variant: 'ghost', value: 'cancel' }],
      });
      const choice = await closed;
      if (choice === 'keep-both' || choice === 'replace') await restore(source, path, choice);
    }
  }

  // ─────────────────────────────────────────────── forks
  const FORK_AT_REFUSED = {
    TIME_TRAVEL_UNAVAILABLE: 'Forking an earlier moment needs a newer Chronolog.',
    BRANCH_AT_PENDING: 'A change at that moment was never run on this device, so it cannot be forked from there.',
    TIME_TRAVEL_BEFORE_HISTORY: 'That moment is older than the history this device holds.',
    TIME_TRAVEL_NO_ACCESS: 'That moment includes a private part you cannot see.',
    TIME_TRAVEL_UNKNOWN_FACT: 'That moment is not in this computer\'s history.',
  };
  /** Fork privately at `at` (null: as it is now) and show the fork (private-fork.mjs). */
  async function makeFork(/** @type {{ at?: import('./machine-forks.mjs').Moment, label?: string }} */ { at = null, label = `as it was at ${clock(Date.now())}` } = {}) {
    try {
      if (!await fork({ at, label })) return false;
      ui.stop();
      timeline?.backToNow();
      ui.showBar(false);
      emit('forked', { moment: at?.factId ?? null });
      return true;
    } catch (error) {
      const failure = failureOf(error);
      toast(FORK_AT_REFUSED[/** @type {keyof typeof FORK_AT_REFUSED} */ (failure.code)] ?? 'Could not fork: ' + failure.message, { tone: 'danger' });
      return false;
    }
  }

  const forkHere = (/** @type {PastState} */ state) => makeFork({ at: { factId: state.selected.id }, label: `as it was at ${clock(state.selected.atMs ?? Date.now())}` });

  async function discardFork(/** @type {string} */ id) {
    try {
      await submitWm('discardFork', { id }, `fork.discard.${id}`);
      await shelf.discard(id);
      toast('Fork discarded');
    } catch (error) { toast(failureOf(error).message, { tone: 'danger' }); }
  }

  // A fork's files, read-only, with Bring to now (a restore from the fork into the present)
  function showForkFiles(/** @type {ForkEntry} */ entry, /** @type {string | null} */ path = null) {
    const source = forkSource(entry);
    const browser = filesBrowser(/** @type {ForkHandle} */ (entry.handle), {
      label: `Files in ${entry.label}`, missing: p => `${p} is not in ${entry.label}.`,
      actions: item => [button(item.kind === 'dir' ? 'Bring this folder to now' : 'Bring this file to now', { variant: 'primary', onClick: () => void restore(source, item.path) }),
        button('Compare with now', { onClick: () => void compareMachines(presentSide('Main'), forkSide(entry)) }),
        button('Copy link', { onClick: () => void copyLink({ fork: entry.id, file: item.path }, `${item.path} in ${entry.label}`) })],
    });
    openDialog({ title: `Files in ${entry.label}`, body: [el(doc, 'div', { className: 'tt-dialog', dataset: { forkFiles: entry.id } }, el(doc, 'p', { className: 'tt-note' },
      'A fork changes nothing here. Bring a file or folder back to have it in the present.'), ...browser.nodes)] });
    if (path) void browser.select(path);
  }

  // The Forks dialog: the page's forks, anyone's, and for each its files, Compare, a link and Discard
  /** @type {{ render: (records: ForkRecord[], open: ForkEntry[]) => void } | null} */
  let forksDialog = null;
  function showForks() {
    const body = el(doc, 'div', { className: 'tt-dialog' });
    const dialog = openDialog({ title: 'Forks of this computer', body: [body] });
    const withOpen = (/** @type {ForkRecord} */ record, /** @type {(entry: ForkEntry) => unknown} */ run) => async () => {
      try { const entry = await joinFork(record); dialog.close('open'); run(entry); }
      catch (error) { toast('Could not open the fork: ' + failureOf(error).message, { tone: 'danger' }); }
    };
    const render = (/** @type {ForkRecord[]} */ records, /** @type {ForkEntry[]} */ open) => {
      if (!dialog.dialog.open) return;
      const making = open.filter(f => f.status === 'making' && !records.some(r => r.id === f.id));
      const rows = records.map(record => {
        const others = records.filter(o => o.id !== record.id);
        const pick = others.length ? el(doc, 'select', { 'aria-label': `Compare ${record.name} with` },
          ...others.map(o => el(doc, 'option', { value: o.id }, o.name))) : null;
        const actions = [
          button('Files', { size: 'sm', onClick: withOpen(record, entry => showForkFiles(entry)) }),
          button('Compare with main', { size: 'sm', onClick: withOpen(record, entry => void compareMachines(presentSide('Main'), forkSide(entry))) }),
          ...(pick ? [pick, button('Compare', { size: 'sm', onClick: async () => {
            const other = records.find(o => o.id === pick.value);
            if (!other) return;
            try {
              const [a, b] = await Promise.all([joinFork(other), joinFork(record)]);
              dialog.close('compare');
              void compareMachines(forkSide(a), forkSide(b));
            } catch (error) { toast('Could not open the forks: ' + failureOf(error).message, { tone: 'danger' }); }
          } })] : []),
          button('Copy link', { size: 'sm', onClick: () => void copyLink({ fork: record.id }, record.name) }),
          button('Discard', { size: 'sm', variant: 'danger', onClick: () => void discardFork(record.id) }),
        ];
        const by = record.author === deps.session.publicKeyHex ? 'you' : names.get(record.author) ?? 'a visitor';
        return el(doc, 'div', { className: 'tt-fork', dataset: { fork: record.id } },
          el(doc, 'strong', {}, record.name),
          el(doc, 'span', { className: 'tt-note' }, `${record.moment ? 'From an earlier moment' : 'From the computer as it was'} · made by ${by} at ${stamp(record.at)}`),
          el(doc, 'div', { className: 'tt-actions' }, ...actions));
      });
      body.replaceChildren(
        el(doc, 'p', { className: 'tt-note' }, 'Copies of the whole computer that people here recorded. Anyone who can see this page can open one from its link. It changes nothing here. For a copy only you see, choose Fork in the history bar.'),
        ...making.map(f => el(doc, 'p', { className: 'tt-note', role: 'status', dataset: { fork: f.id } }, `Making ${f.label}…`)),
        ...(rows.length || making.length ? rows : [el(doc, 'p', { className: 'tt-note' }, 'No forks yet.')]));
    };
    forksDialog = { render };
    void dialog.closed.then(() => { if (forksDialog?.render === render) forksDialog = null; });
    body.append(el(doc, 'p', { className: 'tt-note', role: 'status' }, 'Reading the forks…'));
    void refreshForks();
  }

  // ─────────────────────────────────────────────── links
  /** Follow a deep link (`parseDeepLink`): its moment, then its window and file in it (or now). */
  async function follow(/** @type {(DeepLink & { invalid?: readonly import('@tendriller/kit/helpers/deep-link').DeepLinkPart[] }) | null | undefined} */ link) {
    if (!link) return null;
    if (!deps) { pending = link; return null; }
    let forkLinked = false;
    const resolution = await resolveDeepLink(link, {
      // A fork is recorded in the window manager: anyone who can read the page joins its branch
      fork: async id => {
        const record = (await forkRecords()).find(r => r.id === id);
        if (!record) return { status: 'gone', message: 'That fork was discarded. Showing this computer now.' };
        const entry = await joinFork(record);
        showForkFiles(entry, link.file ?? null);
        forkLinked = true;
        return { status: 'ok' };
      },
      at: async id => {
        await open();
        if (!timeline.state.moments.some(m => m.id === id)) {
          return { status: 'not-yet', message: "That moment isn't in this desktop's history on this device yet. Showing now." };
        }
        await timeline.view(id);
        return { status: 'ok' };
      },
      window: async id => {
        focus = { ...focus, window: id };
        if (timeline?.state.mode === 'past') {
          ui.highlightWindow(id);
          return { status: 'ok' };
        }
        return deps.focusWindow(id) ? { status: 'ok' } : { status: 'gone', message: 'That window has been closed. The rest of the desktop is here.' };
      },
      file: async path => {
        if (forkLinked) return { status: 'ok' };
        if (timeline?.state.mode === 'past') {
          focus = { ...focus, file: path };
          if (!timeline.state.past) return { status: 'not-yet', message: 'Files at earlier moments open once this page runs a newer Chronolog.' };
          await ui.selectFile?.(path);
          return { status: 'ok' };
        }
        const stat = await deps.session.query('vfs', { query: 'stat', arguments: { path } }).catch(() => null);
        if (!stat) return { status: 'gone', message: `${path} is not on this computer now.` };
        await deps.openFile?.(path);
        return { status: 'ok' };
      },
      // A cell opens in its window's app in the present (the page's openCell)
      ...(deps.openCell ? { cell: cell => {
        const openCell = /** @type {NonNullable<TimeTravelDeps['openCell']>} */ (deps.openCell);
        if (forkLinked) return { status: 'unsupported', message: 'Cells open in the computer now, not in a fork. The fork\'s files are shown.' };
        if (timeline?.state.mode === 'past') return { status: 'not-yet', message: 'The cell opens in the present. Go back to now to see it.' };
        return openCell(link.window, cell);
      } } : {}),
    });
    syncAddress();
    const notice = deepLinkNotice(resolution);
    if (notice.length) toast(notice.join(' '));
    return resolution;
  }

  return {
    /** The session every other part of the page writes through. */
    guard: /** @type {<S extends object>(session: S) => S} */ (session => guardSession(session, gate, { refusal: () => blocked() ?? viewingPastError() })),
    get state() { return timeline?.state ?? null; },
    /** Hear `restored`, `forked` and `viewed` (a moment shown). */
    on,
    /** The forks of this computer made in this tab (machine-forks.mjs). */
    forks: shelf,
    /** Compare two of: the present (`'now'`), a recorded fork's id. */
    async compare(/** @type {string} */ leftId, /** @type {string} */ rightId) {
      const records = await forkRecords();
      const side = async (/** @type {string} */ id) => {
        if (id === 'now') return presentSide('Main');
        const record = records.find(r => r.id === id);
        if (!record) throw Object.assign(Error('That fork was discarded.'), { code: 'FORK_UNKNOWN' });
        return forkSide(await joinFork(record));
      };
      return compareMachines(await side(leftId), await side(rightId));
    },
    /** A link to a moment, window, file or cell of this page (`deepLinkUrl`). */
    linkTo: linkFor,
    copyLink,
    follow,
    open,
    /** Compare private fork `handle` (private-fork.mjs) with the shared computer; `open(path)` opens a file of the fork. */
    compareFork: (/** @type {{ label: string, branch: Machine }} */ handle, /** @type {{ open: (path: string) => unknown }} */ { open: openFile }) =>
      compareMachines({ ...presentSide('shared'), opens: () => false }, { label: 'your fork', machine: handle.branch, open: item => (item.kind === 'file' ? openFile(item.id) : null), opens: kind => kind === 'file' }, { title: 'Shared and your fork' }),
    /**
     * Mount the timeline once the workspace is open. `deps`: `session` (the page session itself),
     * `windows()`, `procOf(win)`, `focusWindow(id)` → bool, `openFile(path)`, `openCell?(window,
     * cell)`, `hasAccount()` (a separate page needs one), `openForks()` (the separate-page copies).
     */
    attach(/** @type {TimeTravelDeps} */ next) {
      if (deps) return;
      deps = next;
      ui = mountUi();
      const keys = desktopShortcuts();
      keys.register({ id: 'timeline.back', keys: ['Alt+Shift+['], label: 'One moment earlier', group: 'Time travel',
        run: () => {
          const mine = closes;
          // Loading the history takes a moment: closing the bar meanwhile cancels the step
          void open().then(() => { if (mine === closes && !doc.getElementById('tt-bar')?.hidden) timeline?.step(-1); });
        } });
      keys.register({ id: 'timeline.forward', keys: ['Alt+Shift+]'], label: 'One moment later', group: 'Time travel',
        when: () => timeline?.state.mode === 'past', run: () => void timeline.step(+1) });
      keys.register({ id: 'timeline.now', keys: ['Escape'], label: 'Back to now', group: 'Time travel', within: ui.layer,
        run: () => ui.close() });
      registerRewindStep();
      // New moments join the bar while it is open (one load a second at most); a closed bar reads nothing
      /** @type {ReturnType<typeof setTimeout> | null} */
      let refresh = null;
      deps.session.onChange?.(() => {
        if (!timeline || doc.getElementById('tt-bar')?.hidden || refresh) return;
        refresh = setTimeout(() => { refresh = null; void timeline.load(); void refreshForks(); }, 1000);
      });
      if (pending) { const link = pending; pending = null; void follow(link); }
    },
  };

  // The tour's Rewind step: make a folder, delete it in the shared terminal, scrub back, restore
  function registerRewindStep() {
    registerTourStep({
      id: 'rewind', order: 50, title: 'Rewind the whole computer',
      body: 'The shared terminal makes ~/project. Delete it with rm -rf ~/project, then open Time travel (the history bar above the taskbar), drag back to before the delete, and choose Restore this folder. Or choose Fork from here for a private copy from that moment: break anything, then go back to shared.',
      available: ctx => ctx.state?.().canWrite !== false && ctx.has?.('terminal') !== false,
      run: async ctx => {
        await ctx.runShared?.('mkdir -p ~/project && echo "hello from the past" > ~/project/notes.txt && ls ~/project');
        void open();
      },
      act: { label: 'Delete it for me', run: async ctx => { await ctx.runShared?.('rm -rf ~/project && ls ~'); void open(); } },
      // Done on a real restore or fork; on a page that cannot read the past yet, on viewing an earlier moment
      done: (_ctx, signal) => new Promise(/** @param {(value?: unknown) => void} resolve */ resolve => {
        const offs = [on('restored', () => finish()), on('forked', () => finish()),
          on('viewed', (/** @type {TimelineState} */ state) => { if (state.pastError?.code === 'TIME_TRAVEL_UNAVAILABLE') finish(); })];
        function finish() { for (const off of offs) off(); resolve(); }
        signal?.addEventListener('abort', finish, { once: true });
      }),
    });
  }
}

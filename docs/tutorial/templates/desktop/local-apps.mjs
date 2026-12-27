import { prepareAppFrame, preparedBranch } from './app-frame.mjs';
import { builtin, builtinIsReady } from './app-assets.mjs';
import { appSaves } from './app-saves.mjs';
export { mountLocalApp } from './app-timeline.mjs';
export { mountPuzzlePicker } from './puzzle-picker.mjs';

import { catalog, puzzleGames } from './gui-catalog.mjs';

import { canWarm } from './startup.mjs';
import { FIFTEEN_REPLAY } from './desktop-links.mjs';
import { FIFTEEN_SEED } from './desktop-scenes.mjs';

const PICKER = 'local-puzzles';

// Warm a single small document at a time. Hover intent and keyboard focus
// can nominate the next one. Never speculate on multi-part apps or engines.
let warming = false;
export function warmLocalApp(/** @type {string} */ id) {
  const spec = catalog.find(app => app.id === id);
  if (!spec || spec.parts || spec.engine || warming || builtinIsReady(id)) return;
  const manifest = /** @type {{ __TENDRIL__?: { publication?: { assets?: { path: string, size: number }[] } } }} */ (/** @type {unknown} */ (globalThis)).__TENDRIL__?.publication?.assets;
  const size = manifest?.find(asset=>asset.path===id+'.json')?.size ?? (!manifest && id==='fifteen' ? 180000 : 0);
  const eligible = () => canWarm({size, visible:!document.hidden,connection:navigator.connection});
  if (!eligible()) return;
  const warm = () => {
    if (warming || !eligible() || builtinIsReady(id)) return;
    warming = true;
    void builtin(id).then(app => { if (eligible()) prepareAppFrame(app); }).catch(() => {}).finally(() => { warming = false; });
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(warm);
  else setTimeout(warm, 50);
}

/** @typedef {import('./app-saves.mjs').SaveBranch} SaveBranch */
/** A window with what an app copy adds to it. @typedef {import('./desktop-store.mjs').DesktopWindow & { branch?: SaveBranch, app?: import('./gui-catalog.mjs').CatalogApp, source?: unknown }} AppWindow */
/** @typedef {(text: string) => unknown} Report */
/** Opens an app in the Shared VM. @typedef {{ launch(app: import('./app-assets.mjs').BuiltinApp, tour: boolean | number[] | undefined, extra: undefined, options: { seed: unknown }): unknown }} SharedApps */
/** @typedef {{ seed?: unknown, privately?: boolean }} LaunchOptions */

/**
 * @param {object} options
 * @param {string | Promise<string>} options.page the page id saves are kept under
 * @param {(id: string, title: string, kind: string, props: Record<string, unknown>) => unknown} options.open
 * @param {(id: string) => unknown} options.close
 * @param {() => AppWindow[]} options.windows
 * @param {(win: AppWindow) => unknown} options.focus
 * @param {(options: { force: boolean }) => SharedApps | null | undefined} [options.shared]
 * @param {(saved: SaveBranch) => unknown} [options.mergeRecovery]
 * @param {(title: string, task: (report: Report) => unknown) => Promise<unknown>} options.progress
 */
export function connectLocalApps({page, open, close, windows, focus, shared, mergeRecovery, progress}) {
  /** @returns {PageElement} */
  const get = (/** @type {string} */ id) => /** @type {PageElement} */ (document.getElementById(id));
  const status = get('local-app-status');
  const shelf = get('app-copies');
  const saves = appSaves(page);

  let copy = 0, renderId = 0;
  function showError(/** @type {{ message: string }} */ error) {
    status.textContent = error.message;
  }
  async function refresh() {
    const id = ++renderId;
    try {
      // A copy of a shared save that has yet to settle is not a recovered edit
      const records = (await saves.list()).filter(record => !record.recovery?.pending);
      if (id !== renderId) return;
      shelf.replaceChildren();
      get('app-copies-group').hidden = !records.length;
      get('app-copy-count').textContent = String(records.length);
      for (const record of records) {
        const row = document.createElement('div');
        row.className = 'saved-app-row';
        const resume = document.createElement('button');
        resume.type = 'button';
        resume.dataset.resume = record.id;
        const label = document.createElement('strong');
        label.textContent = record.title ?? null;
        const step = document.createElement('small');
        step.textContent = record.entries.length + (record.entries.length === 1 ? ' point' : ' points') +
          ' · ' + new Date(record.updated).toLocaleTimeString([], { hour:'2-digit', minute:'2-digit' });
        resume.append(label, step);
        resume.title = 'Resume ' + record.title + ' · ' + /** @type {import('./app-saves.mjs').SaveEntry} a saved copy has a point */ (record.entries.at(-1)).label;
        resume.onclick = () => launch(/** @type {string} a saved copy names its app */ (record.app), record).catch(showError);
        const discard = document.createElement('button');
        discard.type = 'button';
        discard.textContent = '×';
        discard.title = 'Delete saved copy of ' + record.title;
        discard.setAttribute('aria-label', discard.title);
        discard.onclick = async () => {
          if (windows().some(w => w.branch?.id === record.id)) return showError(Error('Close this window before deleting its history.'));
          if (!confirm('Delete all saved points for ' + record.title + ' on this device?')) return;
          try { await saves.remove(record); await refresh(); } catch (error) { showError(/** @type {Error} */ (error)); }
        };
        row.append(resume);
        if (record.recovery && record.recovery.format !== null && mergeRecovery) {
          const merge = document.createElement('button');
          merge.type = 'button';
          merge.textContent = 'Merge into shared';
          merge.onclick = async () => {
            merge.disabled = true;
            status.textContent = 'Checking the original shared checkpoint…';
            try {
              const saved = (await saves.list()).find(candidate => candidate.id === record.id);
              if (!saved) throw Error('This recovery is no longer available on this device.');
              await /** @type {NonNullable<typeof mergeRecovery>} the button shows only with it */ (mergeRecovery)(saved);
              status.textContent = 'Recovered edit merged into the shared window.';
            } catch (error) { showError(/** @type {Error} */ (error)); }
            finally { merge.disabled = false; }
          };
          row.append(merge);
        }
        row.append(discard);
        shelf.append(row);
      }
    } catch { showError(Error('Browser storage is unavailable. Checkpoints cannot be saved.')); }
  }
  /** @type {Map<string, Promise<unknown>>} */
  const pending = new Map();
  // `replaces` names a window, the Puzzles picker, that the app takes over. `options.seed` opens
  // it with recorded steps (desktop-scenes.mjs); `options.privately` keeps it in this browser. `tour`
  // is true for the guided first open, or the moves a replay link plays.
  /**
   * @param {string} id
   * @param {SaveBranch | null} [record]
   * @param {{ branch: SaveBranch, index: number } | null} [source]
   * @param {boolean | number[]} [tour]
   * @param {string} [replaces]
   * @param {LaunchOptions} [options]
   * @returns {Promise<unknown>}
   */
  function launch(id, record, source, tour = false, replaces, options = {}) {
    if (pending.has(id)) return /** @type {Promise<unknown>} */ (pending.get(id));
    const title = catalog.find(app=>app.id===id)?.title ?? id;
    const start = performance.now();
    const cached = builtinIsReady(id);
    const run = progress(title, report => openApp(id, record, source, tour, replaces, options, report, () => {
      performance.mark('desktop.app-ready', {detail: {id, cached, elapsedMs: performance.now() - start}});
    }));
    pending.set(id,run);
    return run.finally(()=>pending.delete(id));
  }
  /**
   * @param {string} id
   * @param {SaveBranch | null | undefined} record
   * @param {{ branch: SaveBranch, index: number } | null | undefined} source
   * @param {boolean | number[]} tour
   * @param {string | undefined} replaces
   * @param {LaunchOptions} options
   * @param {Report} report
   * @param {() => void} onReady
   */
  async function openApp(id, record, source, tour, replaces, {seed = null, privately = false}, report, onReady) {
    // Open shared when the desktop is in Shared mode; in Private mode every app (including
    // multi-seat games/simulations) runs locally in a usable private persisted instance.
    const room = !source && !record && !privately && shared?.({force: false});
    if (room) {
      const current = windows().filter(w=>!w.isLocal && w.kind==='gui' && w.appName===id)
        .sort((a,b)=>(b.points?.length ?? 0)-(a.points?.length ?? 0))[0];
      if (current && !tour) { focus(current); if (replaces) close(replaces); return; }
      const app = await builtin(id,report);
      report('Opening shared window…');
      const opened = await room.launch(app,tour,undefined,{seed});
      if (replaces) close(replaces);
      return opened;
    }
    const existing = windows().find(w => w.isLocal && w.kind === 'local-app' &&
      (record ? /** @type {SaveBranch} a local app window has its copy */ (w.branch).id === record.id : !source && /** @type {NonNullable<AppWindow['app']>} and its app */ (w.app).id === id && !w.source));
    if (existing && !tour) { focus(existing); if (replaces) close(replaces); return; }
    const app = await builtin(id,report);
    if (record && app.build !== record.build) throw Error('This copy needs its original build.');
    const soloTitle = app.title;
    const branch = record || {
      id: (!source && !tour && preparedBranch(app)) || crypto.randomUUID(), app: id, build: app.build, entries: [],
      title: source ? soloTitle + ' · fork ' + (++copy) : tour ? 'Fifteen · guided replay' : soloTitle,
    };
    const fork = (/** @type {SaveBranch} */ parent, /** @type {number} */ index) => launch(id, null, {branch: parent, index}).catch(showError);
    open('local-app-' + branch.id, /** @type {string} a new or saved copy is titled */ (branch.title), 'local-app', {app, branch, source, saves, refresh, fork, tour, seed, onReady, replaces});
    get('sidebar').classList.remove('dock-open');
    get('dock-toggle').setAttribute('aria-expanded', 'false');
    get('computer-section').scrollIntoView({block:'start', behavior:'smooth'});
  }
  // Drawer launchers name their app by id and stay hidden until it is bundled.
  for (const button of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('#sidebar button[data-app]'))) {
    const spec = catalog.find(app => app.id === button.dataset.app);
    if (!spec) continue;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let hover;
    button.onpointerenter = () => { hover = setTimeout(()=>warmLocalApp(spec.id),180); };
    button.onpointerleave = () => clearTimeout(hover);
    button.onfocus = () => warmLocalApp(spec.id);
    /** @type {Element} each launcher has its name */ (button.querySelector('.app-name')).textContent = spec.title;
    if (spec.seats) {
      button.classList.add('sim-launch');
      button.title = 'Play solo in your Private VM, or multiplayer in a Shared VM.';
    }
    button.onclick=()=>launch(spec.id).catch(showError);
    button.hidden = button.disabled = false;
  }
  function openPuzzles() {
    const picker = windows().find(w => w.id === PICKER);
    if (picker) { focus(picker); return; }
    open(PICKER, 'Puzzles', 'puzzles', {
      choose: (/** @type {string} */ id) => launch(id, null, null, false, PICKER),
      warm: warmLocalApp,
    });
  }
  const puzzles = get('open-puzzles');
  puzzles.dataset.keywords = puzzleGames.map(game => game.title).join(' ');
  puzzles.onclick = openPuzzles;
  puzzles.disabled = false;
  // The Puzzles card opens the picker, which is not an app: every game in it is
  for (const card of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('[data-picker="puzzles"]'))) {
    card.hidden = card.disabled = false;
    card.onclick = openPuzzles;
  }
  for (const card of /** @type {NodeListOf<HTMLButtonElement>} */ (document.querySelectorAll('[data-studio]'))) {
    const id = card.dataset.studio;
    if (!catalog.some(app => app.id === id)) continue;
    card.hidden = card.disabled = false;
    card.onclick = async () => {
      card.disabled = true;
      card.setAttribute('aria-busy','true');
      const detail = /** @type {HTMLElement} each studio card has one */ (card.querySelector('small'));
      const caption = detail.textContent;
      detail.textContent = 'Opening…';
      try {
        await launch(/** @type {string} the catalog has it */ (id));
        detail.textContent = caption;
      } catch (error) {
        detail.textContent = /** @type {Error} */ (error).message;
        showError(/** @type {Error} */ (error));
      } finally {
        card.disabled = false;
        card.removeAttribute('aria-busy');
      }
    };
  }
  // Fifteen with three recorded moves: rewind or fork from the first click
  const demo = () => launch('fifteen', null, null, false, undefined, {seed: FIFTEEN_SEED}).catch(showError);
  // Play `moves` from the starting board. A replay link plays privately (desktop-links.mjs).
  const watch = (/** @type {readonly number[]} */ moves = FIFTEEN_REPLAY, /** @type {LaunchOptions} */ options = {}) => launch('fifteen', null, null, [...moves], undefined, options).catch(showError);
  get('watch-history').onclick = () => watch();
  get('watch-history').disabled = false;
  get('try-history').onclick = demo;
  get('try-history').disabled = false;
  get('app-copies-group').ontoggle = () => { if (get('app-copies-group').open) void refresh(); };
  get('sidebar').addEventListener('drawer:open', () => void refresh());
  void refresh();
  /**
   * Open a private fork's copy of a shared app window at its last point (private-fork.mjs). `saves` keeps
   * its points in this tab.
   * @param {{ app: string, build?: string, title: string, entries: import('./app-saves.mjs').SaveEntry[] }} from
   * @param {Pick<ReturnType<typeof appSaves>, 'list' | 'verdict'> & { load: Function, save: Function }} forked
   */
  async function openForked(from, forked) {
    const app = await builtin(from.app, () => {});
    if (app.build !== from.build) throw Error(`${from.title} needs the version of the app it was saved with.`);
    const copyOf = (/** @type {SaveBranch} */ record) => {
      const branch = { ...record, id: crypto.randomUUID(), head: record.entries.at(-1)?.id ?? null };
      open('local-app-' + branch.id, /** @type {string} a copy keeps its title */ (branch.title), 'local-app', { app, branch, source: null, saves: forked, refresh() {},
        fork: (/** @type {SaveBranch} */ parent, /** @type {number} */ index) => copyOf({ ...parent, title: app.title + ' · fork ' + (++copy), entries: parent.entries.slice(0, index + 1) }),
        tour: false, seed: null, onReady() {} });
    };
    copyOf({ id: '', app: from.app, build: app.build, title: from.title, entries: from.entries });
  }
  return {demo,watch,openPuzzles,openForked,resume: (/** @type {SaveBranch} */ record) => launch(/** @type {string} a saved copy names its app */ (record.app), record),
    open: /** @type {(id: string, options?: LaunchOptions) => ReturnType<typeof launch>} */ ((id, options) => launch(id, null, null, false, undefined, options)),
    setMergeRecovery(/** @type {typeof mergeRecovery} */ merge) { mergeRecovery = merge; void refresh(); },
  };
}

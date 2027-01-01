import { prepareAppFrame, preparedBranch } from './app-frame.ts';
import { builtin, builtinIsReady, type BuiltinApp } from './app-assets.ts';
import { appSaves, type SaveBranch, type SaveEntry } from './app-saves.ts';
export { mountLocalApp } from './app-timeline.ts';
export { mountPuzzlePicker } from './puzzle-picker.ts';

import { catalog, puzzleGames, type CatalogApp } from './gui-catalog.ts';
import { openDialog } from './desktop-design.ts';
import { liveGame, type LiveGame } from './live-games.ts';
import type { DesktopWindow } from './desktop-store.ts';

import { processTreeTopic } from '@chronolog/wasm-os/jobs';
import { canWarm } from './startup.ts';
import { FIFTEEN_REPLAY } from './desktop-links.ts';
import { FIFTEEN_SEED } from './desktop-scenes.ts';

const PICKER = 'local-puzzles';

interface TendrilPublicationGlobal {
  __TENDRIL__?: {
    publication?: {
      assets?: { path: string; size: number }[];
    };
  };
}

// Warm a single small document at a time. Hover intent and keyboard focus
// can nominate the next one. Never speculate on multi-part apps or engines.
let warming = false;
export function warmLocalApp(id: string): void {
  const spec = catalog.find(app => app.id === id);
  if (!spec || spec.parts || spec.runtime === 'live' || warming || builtinIsReady(id)) return;
  const manifest = (globalThis as unknown as TendrilPublicationGlobal).__TENDRIL__?.publication?.assets;
  const size = manifest?.find(asset => asset.path === id + '.json')?.size ?? (!manifest && id === 'fifteen' ? 180000 : 0);
  const eligible = () => canWarm({ size, visible: !document.hidden, connection: navigator.connection });
  if (!eligible()) return;
  const warm = () => {
    if (warming || !eligible() || builtinIsReady(id)) return;
    warming = true;
    void builtin(id).then(app => { if (eligible()) prepareAppFrame(app); }).catch(() => {}).finally(() => { warming = false; });
  };
  if (typeof requestIdleCallback === 'function') requestIdleCallback(warm);
  else setTimeout(warm, 50);
}

export type { SaveBranch };

/** A window with what an app copy adds to it. */
export type AppWindow = DesktopWindow & {
  branch?: SaveBranch;
  app?: CatalogApp;
  source?: unknown;
};

export type Report = (text: string) => unknown;

/** Opens an app in the Shared VM. */
export interface SharedApps {
  launch(app: BuiltinApp, tour: boolean | number[] | undefined, extra: undefined, options: { seed: unknown }): unknown;
}

export interface LaunchOptions {
  seed?: unknown;
  privately?: boolean;
  /** The process of a private game that was open before a reload. */
  pid?: string;
}

export interface ConnectLocalAppsOptions {
  /** The page id saves are kept under. */
  page: string | Promise<string>;
  open: (id: string, title: string, kind: string, props: Record<string, unknown>) => unknown;
  close: (id: string) => unknown;
  windows: () => AppWindow[];
  focus: (win: AppWindow) => unknown;
  shared?: (options: { force: boolean }) => SharedApps | null | undefined;
  /** Open a live game's window in the Shared VM; its id. */
  openSharedGame?: (game: LiveGame) => Promise<string>;
  mergeRecovery?: (saved: SaveBranch) => unknown;
  progress: (title: string, task: (report: Report) => unknown) => Promise<unknown>;
}

export function connectLocalApps({ page, open, close, windows, focus, shared, openSharedGame, mergeRecovery, progress }: ConnectLocalAppsOptions) {
  const get = (id: string): PageElement => document.getElementById(id) as PageElement;
  const status = get('local-app-status');
  const shelf = get('app-copies');
  const saves = appSaves(page);

  let copy = 0, renderId = 0;
  function showError(error: { message: string }) {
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
          ' · ' + new Date(record.updated).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        resume.append(label, step);
        // A saved copy has a point
        resume.title = 'Resume ' + record.title + ' · ' + (record.entries.at(-1) as SaveEntry).label;
        // A saved copy names its app
        resume.onclick = () => launch(record.app as string, record).catch(showError);
        const discard = document.createElement('button');
        discard.type = 'button';
        discard.textContent = '×';
        discard.title = 'Delete saved copy of ' + record.title;
        discard.setAttribute('aria-label', discard.title);
        discard.onclick = async () => {
          if (windows().some(w => w.branch?.id === record.id)) return showError(Error('Close this window before deleting its history.'));
          const msg = document.createElement('p');
          msg.textContent = 'Delete all saved points for ' + record.title + ' on this device?';
          const { closed } = openDialog({
            title: 'Delete saved history?',
            body: [msg],
            actions: [
              { text: 'Cancel', value: 'cancel' },
              { text: 'Delete', variant: 'danger', value: 'confirm' },
            ],
          });
          if ((await closed) !== 'confirm') return;
          try { await saves.remove(record); await refresh(); } catch (error) { showError(error as Error); }
        };
        row.append(resume);
        if (record.recovery && record.recovery.format !== null && mergeRecovery) {
          const mergeFn = mergeRecovery;
          const merge = document.createElement('button');
          merge.type = 'button';
          merge.textContent = 'Merge into shared';
          merge.onclick = async () => {
            merge.disabled = true;
            status.textContent = 'Checking the original shared checkpoint…';
            try {
              const saved = (await saves.list()).find(candidate => candidate.id === record.id);
              if (!saved) throw Error('This recovery is no longer available on this device.');
              await mergeFn(saved);
              status.textContent = 'Recovered edit merged into the shared window.';
            } catch (error) { showError(error as Error); }
            finally { merge.disabled = false; }
          };
          row.append(merge);
        }
        row.append(discard);
        shelf.append(row);
      }
    } catch { showError(Error('Browser storage is unavailable. Checkpoints cannot be saved.')); }
  }
  const pending = new Map<string, Promise<unknown>>();
  // `replaces` names a window, the Puzzles picker, that the app takes over. `options.seed` opens
  // it with recorded steps (desktop-scenes.ts); `options.privately` keeps it in this browser. `tour`
  // is true for the guided first open, or the moves a replay link plays.
  function launch(
    id: string,
    record?: SaveBranch | null,
    source?: { branch: SaveBranch; index: number } | null,
    tour: boolean | number[] = false,
    replaces?: string,
    options: LaunchOptions = {},
  ): Promise<unknown> {
    if (pending.has(id)) return pending.get(id) as Promise<unknown>;
    const title = catalog.find(app => app.id === id)?.title ?? id;
    const start = performance.now();
    const cached = builtinIsReady(id);
    const run = progress(title, report => openApp(id, record, source, tour, replaces, options, report, () => {
      performance.mark('desktop.app-ready', { detail: { id, cached, elapsedMs: performance.now() - start } });
    }));
    pending.set(id, run);
    return run.finally(() => pending.delete(id));
  }
  async function openApp(
    id: string,
    record: SaveBranch | null | undefined,
    source: { branch: SaveBranch; index: number } | null | undefined,
    tour: boolean | number[],
    replaces: string | undefined,
    { seed = null, privately = false, pid }: LaunchOptions,
    report: Report,
    onReady: () => void,
  ) {
    // Open shared when the desktop is in Shared mode; in Private mode every app (including
    // the games) runs locally in a usable private persisted instance.
    const room = !source && !record && !privately && shared?.({ force: false });
    const game = liveGame(id);
    if (game) {
      // A process of the computer, not a document: live-view.ts starts it in the window
      const current = windows().find(w => w.appName === id && (room ? !w.isLocal && w.kind === 'canvas' : w.isLocal && w.kind === 'local-app'));
      if (replaces) close(replaces);
      if (current) return focus(current);
      if (room && openSharedGame) return openSharedGame(game);
      open(`local-app-${id}-${crypto.randomUUID().slice(0, 8)}`, game.title, 'local-app', {
        app: catalog.find(app => app.id === id), appName: id, onReady, ...(pid ? { pid, procTopic: processTreeTopic(pid) } : {}),
      });
      return;
    }
    if (room) {
      const current = windows().filter(w => !w.isLocal && w.kind === 'gui' && w.appName === id)
        .sort((a, b) => (b.points?.length ?? 0) - (a.points?.length ?? 0))[0];
      if (current && !tour) { focus(current); if (replaces) close(replaces); return; }
      const app = await builtin(id, report);
      report('Opening shared window…');
      const opened = await room.launch(app, tour, undefined, { seed });
      if (replaces) close(replaces);
      return opened;
    }
    const existing = windows().find(w => w.isLocal && w.kind === 'local-app' &&
      (record ? w.branch?.id === record.id : !source && w.app?.id === id && !w.source));
    if (existing && !tour) { focus(existing); if (replaces) close(replaces); return; }
    const app = await builtin(id, report);
    if (record && app.build !== record.build) throw Error('This copy needs its original build.');
    const soloTitle = app.title;
    const branch = record || {
      id: (!source && !tour && preparedBranch(app)) || crypto.randomUUID(), app: id, build: app.build, entries: [],
      title: source ? soloTitle + ' · fork ' + (++copy) : tour ? 'Fifteen · guided replay' : soloTitle,
    };
    const fork = (parent: SaveBranch, index: number) => launch(id, null, { branch: parent, index }).catch(showError);
    open('local-app-' + branch.id, branch.title as string, 'local-app', { app, branch, source, saves, refresh, fork, tour, seed, onReady, replaces });
    get('sidebar').classList.remove('dock-open');
    get('dock-toggle').setAttribute('aria-expanded', 'false');
    get('computer-section').scrollIntoView({ block: 'start', behavior: 'smooth' });
  }
  // Drawer launchers name their app by id and stay hidden until it is bundled.
  for (const button of document.querySelectorAll<HTMLButtonElement>('#sidebar button[data-app]')) {
    const spec = catalog.find(app => app.id === button.dataset.app);
    if (!spec) continue;
    let hover: ReturnType<typeof setTimeout> | undefined;
    button.onpointerenter = () => { hover = setTimeout(() => warmLocalApp(spec.id), 180); };
    button.onpointerleave = () => clearTimeout(hover);
    button.onfocus = () => warmLocalApp(spec.id);
    // Each launcher has its name
    (button.querySelector('.app-name') as Element).textContent = spec.title;
    if (spec.seats) {
      button.classList.add('sim-launch');
      button.title = 'Play solo in this browser, or multiplayer in a Public or Invite-only Shared VM.';
    }
    button.onclick = () => launch(spec.id).catch(showError);
    button.hidden = button.disabled = false;
  }
  function openPuzzles() {
    const picker = windows().find(w => w.id === PICKER);
    if (picker) { focus(picker); return; }
    open(PICKER, 'Puzzles', 'puzzles', {
      choose: (id: string) => launch(id, null, null, false, PICKER),
      warm: warmLocalApp,
    });
  }
  const puzzles = get('open-puzzles');
  puzzles.dataset.keywords = puzzleGames.map(game => game.title).join(' ');
  puzzles.onclick = openPuzzles;
  puzzles.disabled = false;
  // The Puzzles card opens the picker, which is not an app: every game in it is
  for (const card of document.querySelectorAll<HTMLButtonElement>('[data-picker="puzzles"]')) {
    card.hidden = card.disabled = false;
    card.onclick = openPuzzles;
  }
  for (const card of document.querySelectorAll<HTMLButtonElement>('[data-studio]')) {
    const id = card.dataset.studio;
    if (!catalog.some(app => app.id === id)) continue;
    card.hidden = card.disabled = false;
    card.onclick = async () => {
      card.disabled = true;
      card.setAttribute('aria-busy', 'true');
      // Each studio card has one
      const detail = card.querySelector('small') as HTMLElement;
      const caption = detail.textContent;
      detail.textContent = 'Opening…';
      try {
        await launch(id as string);
        detail.textContent = caption;
      } catch (error) {
        detail.textContent = (error as Error).message;
        showError(error as Error);
      } finally {
        card.disabled = false;
        card.removeAttribute('aria-busy');
      }
    };
  }
  // Fifteen with three recorded moves: rewind or fork from the first click
  const demo = () => launch('fifteen', null, null, false, undefined, { seed: FIFTEEN_SEED }).catch(showError);
  // Play `moves` from the starting board. A replay link plays privately (desktop-links.ts).
  const watch = (moves: readonly number[] = FIFTEEN_REPLAY, options: LaunchOptions = {}) => launch('fifteen', null, null, [...moves], undefined, options).catch(showError);
  get('watch-history').onclick = () => watch();
  get('watch-history').disabled = false;
  get('try-history').onclick = demo;
  get('try-history').disabled = false;
  get('app-copies-group').ontoggle = () => { if (get('app-copies-group').open) void refresh(); };
  get('sidebar').addEventListener('drawer:open', () => void refresh());
  void refresh();
  /** Open a private fork's copy of a shared app window at its last point (private-fork.ts). `forked` keeps its points in this tab. */
  async function openForked(
    from: { app: string; build?: string; title: string; entries: SaveEntry[] },
    forked: ReturnType<typeof import('./private-fork.ts').forkSaves>,
  ) {
    const app = await builtin(from.app, () => {});
    if (app.build !== from.build) throw Error(`${from.title} needs the version of the app it was saved with.`);
    const copyOf = (record: SaveBranch) => {
      const branch: SaveBranch = { ...record, id: crypto.randomUUID(), head: record.entries.at(-1)?.id ?? null };
      open('local-app-' + branch.id, branch.title as string, 'local-app', {
        app, branch, source: null, saves: forked, refresh() {},
        fork: (parent: SaveBranch, index: number) => copyOf({ ...parent, title: app.title + ' · fork ' + (++copy), entries: parent.entries.slice(0, index + 1) }),
        tour: false, seed: null, onReady() {},
      });
    };
    copyOf({ id: '', app: from.app, build: app.build, title: from.title, entries: from.entries });
  }
  return {
    demo,
    watch,
    openPuzzles,
    openForked,
    resume: (record: SaveBranch) => launch(record.app as string, record),
    open: (id: string, options?: LaunchOptions) => launch(id, null, null, false, undefined, options),
    setMergeRecovery(merge: ((saved: SaveBranch) => unknown) | undefined) { mergeRecovery = merge; void refresh(); },
  };
}

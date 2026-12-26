import { probesAvailable, planAction, verifyAction, reconstruct, tilePath } from './app-actions.mjs';
import { mountJournal } from './app-journal.mjs';
import { createAppFrame } from './app-frame.mjs';
import { frameHistory } from './frame-history.mjs';
import { keyName } from './trust-ui.mjs';
import { addWindowMenuItem } from './window-menu.mjs';
import { keyLabel } from './desktop-keys.mjs';
import { guiReplayPlan, replayGuiCommand, guiFingerprint, guiRestoreReply } from '@tendriller/kit/helpers/gui-runtime';
import { policyPicks, verifyPolicy } from '@tendriller/kit/helpers/demand';
import { validPreview } from '@tendriller/kit/helpers/previews';
import { guiCheckpointFormat, guiSameCheckpoint } from '@tendriller/kit/helpers/gui-reconcile';

/** @typedef {import('./app-saves.mjs').SaveBranch} SaveBranch */
/** @typedef {import('./app-saves.mjs').SaveEntry} SaveEntry */
/** @typedef {import('./app-saves.mjs').SaveAction} SaveAction */
/** @typedef {import('./app-frame.mjs').AppFrame} AppFrame */
/** @typedef {import('./gui-catalog.mjs').CatalogApp & import('./app-frame.mjs').FrameApp & { id: string }} TimelineApp */
/**
 * What a save answers: the branch itself, a preview held back (`staged`), or the branch with what
 * the frame should reopen.
 * @typedef {Partial<SaveBranch> & { saved?: SaveBranch, staged?: boolean, reopen?: Uint8Array, notice?: string }} SaveResult
 */
/**
 * Where a window keeps its points: this device (app-saves.mjs) or the Shared VM (shared-gui.mjs).
 * @typedef {object} TimelineSaves
 * @property {(branch: SaveBranch, entry: SaveEntry, app: TimelineApp) => Promise<Uint8Array>} load
 * @property {(branch: SaveBranch, bytes: Uint8Array, label: string, parent: string | undefined, path: string, action: SaveAction, inverse?: boolean, options?: { preview: ReturnType<typeof validPreview>, stage: boolean, done: boolean, beforeRecovery: (() => Promise<Snapshot | undefined>) | null }) => Promise<SaveResult>} save
 * @property {(branch: SaveBranch, entry: SaveEntry, verdict: string, evidence?: unknown) => Promise<unknown>} verdict
 * @property {(recovered: SaveBranch) => Promise<SaveResult>} [mergeRecovered]
 * @property {(branch: SaveBranch) => Promise<SaveResult>} [undo]
 * @property {(branch: SaveBranch) => unknown} [undoTarget]
 */
/** What a frame's `save` answers. @typedef {{ bytes: Uint8Array<ArrayBuffer>, label: string, action?: import('./app-actions.mjs').ActionInfo & { observed?: string }, preview?: unknown }} Snapshot */
/**
 * What `mountLocalApp` mounts.
 * @typedef {object} TimelineWindow
 * @property {TimelineApp} app
 * @property {SaveBranch} branch
 * @property {TimelineSaves} saves
 * @property {() => unknown} refresh
 * @property {(branch: SaveBranch, index: number) => unknown} fork
 * @property {{ branch: SaveBranch, index: number } | null} [source]
 * @property {unknown} [previewUntilDone]
 * @property {(() => unknown) | null} [onReady]
 * @property {unknown} [tour] the Fifteen replay's moves (`number[]`), or false
 * @property {unknown} [seed] commands to perform and save on open
 * @property {boolean} [shared]
 * @property {() => unknown} [canWrite] a shared window's
 * @property {Pick<import('@tendriller/kit/helpers/demand').DemandView, 'executes' | 'verify'> | null} [demand]
 * @property {() => { text: string, open: () => unknown } | null | undefined} [recovery]
 * @property {(action: { label: string, title: string, enabled: boolean, highlight: boolean, run: () => unknown }) => unknown} [setFork]
 * @property {(cell: number | string) => unknown} [link]
 * @property {(slot: number, join: boolean) => unknown} [takeSeat]
 * @property {() => unknown} [seats]
 * @property {import('./app-frame.mjs').FrameCallbacks['kernel']} [kernel]
 * @property {(pid: string) => unknown} [onKernelPid]
 * @property {string | null} [windowId]
 * @property {string | null} [id]
 */

/**
 * @param {HTMLElement} body
 * @param {TimelineWindow} win
 * @param {() => unknown} focus
 */
export function mountLocalApp(body, win, focus) {
  const { app, saves, refresh, fork, source } = win;
  const previewMode = win.previewUntilDone === true;
  let staged = false, staging = false, background = false;
  let branch = win.branch;
  let onReady = win.onReady;
  /** @type {AppFrame | null} */
  let current = null;
  /** @type {AppFrame | null} */
  let candidate = null;
  let selected = branch.entries.length - 1;
  let busy = false, disposed = false, waiting = false, unsaved = false;
  let ready = false, manual = false, warning = '', advice = '', version = 0, interacted = false;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timeout;
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let noticeTimer;
  // A cell link that arrived before the app was ready: revealed in the first frame that is
  /** @type {{ cell: number | string, resolve: (found: unknown) => unknown } | null} */
  let wantCell = null;
  const panel = document.createElement('div');
  panel.className = 'local-surface';
  panel.innerHTML = `
    <div class="fork-magic-banner" hidden>
      <span class="fork-magic-pill"></span>
      <span></span>
      <button type="button" aria-label="Dismiss fork banner">×</button>
    </div>
    <div class="local-main"><div class="local-viewport">
      <div class="local-notice" role="status" hidden></div>
    </div></div>
    <div class="local-history" hidden>
      <button data-step="back" aria-label="Previous checkpoint">↶</button>
      <input type="range" min="0" max="0" value="0" aria-label="Local history">
      <output></output>
      <button data-step="latest" hidden title="Return to the latest checkpoint">Back to now</button>
      <button data-step="history" title="Show each step, replay it or verify it">Steps</button>
      <button data-step="save" hidden title="Save a checkpoint in this browser">Save</button>
      <button data-step="recover" hidden>Open recovered copy</button>
      <button data-step="close-history" title="Hide history" aria-label="Hide history">×</button>
    </div>
    <div class="local-detail" role="status"></div>`;
  body.replaceChildren(panel);
  const el = (/** @type {string} in the markup above */ selector) => /** @type {HTMLElement} */ (panel.querySelector(selector));
  const forkBanner = el('.fork-magic-banner');
  const forkBannerPill = /** @type {HTMLElement} */ (forkBanner.querySelector('.fork-magic-pill'));
  const forkBannerText = /** @type {HTMLElement} */ (forkBanner.querySelector('span:nth-child(2)'));
  let forkBannerDismissed = false;
  const forkedFromStep = source ? (source.index + 1) : null;
  /** @type {HTMLButtonElement} */ (forkBanner.querySelector('button')).onclick = () => { forkBannerDismissed = true; forkBanner.hidden = true; };
  const stage = el('.local-viewport'), notice = el('.local-notice');
  const bar = el('.local-history'), detail = el('.local-detail');
  const range = /** @type {HTMLInputElement} */ (el('input')), counter = el('output');
  const action = (/** @type {string} */ name) => /** @type {HTMLButtonElement} */ (el('[data-step="' + name + '"]'));
  if (win.shared) {
    if (previewMode) action('save').textContent = 'Done';
    action('save').title = previewMode ? 'Share this preview as one checkpoint' : 'Commit to the shared workspace';
    range.setAttribute('aria-label','Shared history');
  }
  let playing = false, tour = !!win.tour, sequence = 0;
  /** @type {(() => void) | null | undefined} the running check's cancel */
  let checking;
  // Steps recorded on open (desktop-scenes.mjs `seed`): performed and saved one by one after the
  // first point, while the frame takes no input
  let seed = Array.isArray(win.seed) && win.seed.length ? win.seed : null, seeding = false;
  // Edits save on their own, so the history bar stays out of the way until the window's ⋯ menu
  // opens it (History), the window shows an earlier point, or something needs a hand: a recovered
  // copy, or a save only a click makes (a local preview's Done, a private app that saves by hand).
  // Fifteen and recorded demos are about rewinding, so they open with it.
  let historyOpen = app.id === 'fifteen' || tour || !!seed;
  /** @type {{ record: SaveBranch, entry: SaveEntry }[]} */
  const queue = [];
  /** @type {Set<() => void>} */
  const validations = new Set();
  const journal = mountJournal(panel, app, index => seek(branch, index), play, index => verifyAt(index));
  /** @typedef {Parameters<typeof policyPicks>[0]} PolicyPoint */
  // Whether this device runs someone else's step again: when its user acts on the window, or when
  // the verification policy picks the step (the window's demand view decides; else the policy).
  const executes = (/** @type {SaveEntry} */ point) => win.demand?.executes(point) ?? policyPicks(/** @type {PolicyPoint} */ (point), verifyPolicy());
  const delay = (/** @type {number} */ ms) => new Promise(resolve => setTimeout(resolve, ms));
  function verifyNext() {
    if (disposed || checking || !queue.length) return;
    const {record, entry} = /** @type {(typeof queue)[number]} not empty */ (queue.shift());
    checking = verifyAction(stage, app, record, entry, saves, async (verdict, evidence) => {
      try {
        await saves.verdict(record,entry,verdict,evidence);
        const target = branch.entries.find(e => e.id === entry.id);
        if (target) {
          const made = /** @type {SaveAction} only a point with one is queued */ (target.action);
          made.verdict = verdict;
          if (evidence) made.evidence = evidence;
        }
      } catch { warning = 'The replay result could not be stored.'; }
      checking = null;
      if (!disposed) { render(); verifyNext(); }
    });
  }
  // Verify, on demand: replay a point this device took from its signed checkpoint.
  function verifyAt(/** @type {number} */ index) {
    const entry = branch.entries[index];
    if (disposed || entry?.action?.verdict !== 'attested') return;
    entry.action.verdict = 'pending';
    render();
    check(branch, entry);
    // The session checks the claimed steps the window's state rests on, beside this replay
    void win.demand?.verify().catch(() => {});
  }
  function check(/** @type {SaveBranch} */ record, /** @type {SaveEntry | undefined} */ entry) {
    if (entry?.action?.verdict !== 'pending') return;
    // Bound the backlog on devices where a fresh app instance takes seconds.
    if (queue.length >= 3) {
      const dropped = /** @type {(typeof queue)[number]} */ (queue.shift());
      const point = record.entries.find(e => e.id === dropped.entry.id);
      if (point) /** @type {SaveAction} */ (point.action).verdict = 'saved';
      void saves.verdict(dropped.record, dropped.entry, 'saved').catch(() => {});
    }
    queue.push({record, entry});
    verifyNext();
  }
  let mode = '';
  /** @type {unknown} */
  let frameMode = '';
  function render() {
    const count = branch.entries.length;
    const position = previewIndex < 0 ? selected : previewIndex;
    const entry = branch.entries[position];
    const blocked = busy || !!candidate || playing || seeding;
    const locked = blocked || staged;
    journal.render(branch.entries, position, locked, playing);
    // A shared app hears who signed each step up to the point it shows (frame-history.mjs)
    if (win.shared) current?.history?.(frameHistory(branch.entries.slice(0, position + 1), keyName));
    tellSeats();
    const readOnly = !!win.shared && !(/** @type {() => unknown} a shared window has it */ (win.canWrite))();
    if (current && !candidate && !playing && win.shared) current.frame.inert = readOnly || (busy && !staging && !background);
    const past = position < count - 1;
    const historyShown = historyOpen || past || playing;
    // Autosave covers ordinary edits; a click is needed only to share a local preview or save a manual private app
    const needsSave = previewMode || (manual && !win.shared);
    for (const part of [action('back'), range, counter, action('history'), action('close-history')]) part.hidden = !historyShown;
    action('latest').hidden = !past;
    action('save').hidden = !needsSave;
    action('save').disabled = blocked || !ready || readOnly;
    action('back').textContent = playing ? 'Stop' : '↶';
    action('back').setAttribute('aria-label', playing ? 'Stop playback' : 'Previous checkpoint');
    const forkEntry = branch.entries[selected];
    win.setFork?.({
      label: forkEntry && selected < count - 1 ? 'Fork step ' + (selected + 1) : 'Fork',
      title: forkEntry ? 'Open a separate copy at ' + (forkEntry.action?.summary || forkEntry.label) : '',
      enabled: !locked && !!forkEntry && !readOnly,
      highlight: Boolean(forkEntry && selected < count - 1),
      run: () => {
        const wasEarlier = !win.shared && selected < count - 1;
        const launched = fork(branch, selected);
        if (wasEarlier) {
          setTimeout(() => { if (!disposed && selected < branch.entries.length - 1) void seek(branch, branch.entries.length - 1); }, 350);
        }
        return launched;
      },
    });
    if (forkedFromStep && !forkBannerDismissed) {
      const divergedMoves = Math.max(0, count - 1);
      forkBanner.hidden = false;
      forkBanner.dataset.diverged = String(divergedMoves > 0);
      if (divergedMoves > 0) {
        forkBannerPill.textContent = `✓ Diverged (+${divergedMoves})`;
        forkBannerText.textContent = `Two live futures! This fork branched from step ${forkedFromStep} while the original kept its own timeline.`;
      } else {
        forkBannerPill.textContent = `⑂ Forked at step ${forkedFromStep}`;
        forkBannerText.textContent = 'Try a different move here — the original window stays untouched on its own timeline.';
      }
    }
    const recovery = win.recovery?.();
    action('recover').hidden = !recovery;
    bar.hidden = (!ready && !count) || !(historyShown || needsSave || recovery);
    action('back').disabled = !playing && (locked || selected <= 0);
    action('latest').disabled = locked || selected === count - 1;
    range.disabled = locked || count < 2;
    range.max = String(Math.max(0,count - 1));
    range.value = String(Math.max(0,position));
    // The slider announces what the history shows for a save: its action's summary, else its label
    range.setAttribute('aria-valuetext', entry ? (entry.action?.summary || entry.label) + ' · ' + (position+1) + ' of ' + count : 'No saves');
    counter.textContent = count ? (position+1) + ' / ' + count : '0';
    detail.classList.toggle('is-error', !!(warning || recovery));
    const label = entry ? (entry.action?.summary || entry.label) + ' · ' + new Date(entry.time).toLocaleTimeString() : '';
    const activeDetail = warning || (seeding ? 'Recording the first steps…' : playing ? (tour ? 'Live demo · ' : 'Playing · ') + (entry?.action?.summary || 'Starting') :
      !ready && !candidate ? 'Waiting for the app' :
      candidate ? 'Restoring into a fresh window…' :
      background ? (waiting ? 'Sharing · changes queued' : 'Sharing · keep editing') :
      staging ? 'Saving local preview…' :
      staged && !busy ? 'Local preview saved on this device · Done to share' :
      busy ? (win.shared ? 'Sharing checkpoint…' : 'Saving on this device…') :
      advice || recovery?.text || (previewMode && !readOnly ? 'Preview locally · Done to share' : '') || (selected < count - 1 ? [mode, label, 'Earlier point'].filter(Boolean).join(' · ') : ''));
    detail.textContent = activeDetail;
    detail.hidden = !activeDetail;
    detail.title = activeDetail;
  }
  async function applySave(/** @type {SaveResult} */ result) {
    const next = result.saved ?? /** @type {SaveBranch} unless held back, the branch */ (result);
    if (next.head !== branch.head && !disposed) {
      check(next,next.entries.at(-1));
    }
    branch = next;
    selected = next.entries.length - 1;
    unsaved = false;
    refresh();
    if (result.reopen && !disposed) {
      advice = result.notice ?? '';
      const headEntry = next.entries.at(-1);
      if (current && ready && !candidate && frameMode === 'project' && headEntry && current.path === headEntry.path) {
        try {
          await current.request('restore', new Uint8Array(result.reopen), headEntry.action?.observed);
          if (!disposed) {
            selected = next.entries.length - 1;
            unsaved = false;
            interacted = false;
          }
        } catch {
          if (!disposed) start(next, headEntry, new Uint8Array(result.reopen));
        }
      } else {
        start(next, headEntry, new Uint8Array(result.reopen));
      }
    }
    if (!disposed) render();
  }
  async function capture(explicit = false, /** @type {Snapshot | undefined} */ snapshot = undefined, publish = false, coalesced = false) {
    if ((win.shared && !(/** @type {() => unknown} */ (win.canWrite))()) || disposed || !ready || candidate || (manual && !explicit)) return;
    if (busy) {
      if (!waiting) {
        waiting = true;
        if (background) render();
      }
      return;
    }
    busy = true;
    warning = '';
    advice = '';
    const epoch = version;
    const view = /** @type {AppFrame} ready only with a frame */ (current);
    const previous = branch.entries[selected];
    const local = previewMode && !!previous && !seeding && !playing;
    staging = local && !publish;
    // Keep auto-saving editors interactive while the previous write settles.
    // History and explicit operations still lock against the in-flight head.
    const editable = !!win.shared && !!previous && !explicit && !local && !win.seats && !seeding && !playing;
    background = editable;
    render();
    try {
      const {bytes, label, action: info, preview} = snapshot ?? /** @type {Snapshot} */ (await view.request('save'));
      if (disposed || epoch !== version || view !== current) return;
      if (manual && win.shared && !staged && info?.observed && info.observed === previous?.action?.observed && !info.command) {
        unsaved = false;
        return;
      }
      const samePage = previous?.path === view.path;
      // A sequence of local edits is one complete snapshot. Its last input
      // alone would be incorrect to replay against the original shared head.
      /** @type {SaveAction} */
      const plan = local || coalesced
        ? { kind:'snapshot', summary:label, scope:info?.scope, observed:info?.observed, verdict:'saved', command:null }
        : await planAction(app, info, label, bytes, samePage && previous || null, () => saves.load(branch, previous, app));
      if (disposed || epoch !== version || view !== current) return;
      // An app may hand back a small picture of itself, which others see before they open it
      const result = await saves.save(branch, bytes, label, previous?.id, /** @type {string} a ready frame has its route */ (view.path), plan, false, {
        preview: validPreview(preview), stage:staging, done:local && publish,
        // A conflict may replace this frame. Include even the changes whose
        // debounced notification has not arrived before permitting a restore.
        beforeRecovery: background ? async () => {
          background = false;
          if (disposed) return;
          render();
          const latest = /** @type {Snapshot} */ (await view.request('save'));
          if (epoch !== version || view !== current) throw Error('The open page changed.');
          if (latest.action?.observed && info?.observed
            ? latest.action.observed === info.observed
            : (bytes.length === latest.bytes.length && bytes.every((byte,i) => byte === latest.bytes[i])) ||
              await guiSameCheckpoint(bytes, latest.bytes)) return;
          return latest;
        } : null,
      });
      staged = Boolean(result.staged);
      if (staged) unsaved = false;
      else await applySave(result);
    } catch (error) {
      if (!disposed && epoch === version) {
        warning = /** @type {Error} */ (error).message;
        unsaved = true;
      }
    } finally {
      // Reconciliation captured the final frame after locking it. A delayed
      // change notification cannot be retried against the replacement head.
      if (editable && (!background || warning)) waiting = false;
      busy = staging = background = false;
      render();
      if (waiting) { waiting = false; void capture(manual && win.shared, undefined, false, editable); }
      else if (tour && !playing && !disposed && selected === 0 && !warning) void play();
      else if (seed && !playing && !disposed && selected === 0 && !warning) void applySeed();
    }
  }
  function failed(/** @type {AppFrame} */ view, /** @type {unknown} */ error) {
    if (disposed || candidate !== view) return;
    clearTimeout(timeout);
    clearTimeout(noticeTimer);
    view.destroy();
    candidate = null;
    if (current) current.frame.inert = false;
    notice.hidden = !!current;
    notice.textContent = 'Could not open this checkpoint.';
    warning = /** @type {Error} */ (error).message;
    render();
  }
  function start(/** @type {SaveBranch | null} */ record, /** @type {SaveEntry | null | undefined} */ entry, /** @type {Uint8Array | null} */ bytes) {
    const restoring = !!entry;
    if (current) current.frame.inert = true;
    clearTimeout(noticeTimer);
    notice.hidden = true;
    const noticeText = restoring ? 'Restoring ' + app.title + '…' : 'Opening ' + app.title + '…';
    noticeTimer = setTimeout(() => {
      if (!disposed && !ready) {
        notice.hidden = false;
        notice.textContent = noticeText;
      }
    }, 120);
    /** @type {AppFrame} */
    const view = createAppFrame(stage, app, branch.id, entry?.path, {
      focus: () => { if (!disposed && view === current) { interacted = true; focus(); } },
      // The live frame may take or leave a seat of a turn-based window (turn-seats.mjs)
      seat: win.takeSeat ? (slot, join) => {
        if (disposed || view !== current) throw Error('This window changed.');
        return /** @type {NonNullable<typeof win.takeSeat>} */ (win.takeSeat)(slot, join);
      } : undefined,
      // The app asks for a link to one of its cells: the Desktop copies one (win.link)
      link: cell => { if (!disposed && view === current) win.link?.(cell); },
      // Only the live frame runs kernel requests; replay and check frames have none.
      kernel: win.kernel ? (request, options) => {
        if (disposed || (view !== current && view !== candidate)) throw Error('This window changed.');
        return /** @type {NonNullable<typeof win.kernel>} */ (win.kernel)(request, options);
      } : undefined,
      onKernelPid: win.onKernelPid,
      navigate() {
        if (view === current) { version++; ready = false; render(); }
      },
      idle: win.shared ? () => {
        if (manual && current === view && ready && !playing && !candidate && selected === branch.entries.length-1) {
          unsaved = true;
          void capture(true);
        }
      } : undefined,
      changed() {
        if (current === view && ready && !playing && !seeding) { unsaved = true; void capture(); }
      },
      async ready(info) {
        if (disposed || (current !== view && candidate !== view)) return;
        try {
          const resuming = candidate === view;
          if (resuming) {
            // A candidate restores a point of a branch
            const point = /** @type {SaveEntry} */ (entry), from = /** @type {SaveBranch} */ (record);
            if (view.path !== point.path) throw Error('The saved application route is unavailable.');
            await view.request('restore', bytes, point.action?.observed);
            if (disposed || candidate !== view) return;
            if (from.id !== branch.id) {
              // Give the fork its own independent retained bytes.
              const original = await saves.load(from, point, app);
              // Only a device copy forks this way, and its save answers the branch
              branch = /** @type {SaveBranch} */ (await saves.save(branch, original, point.label, point.id, point.path, {summary:'Forked · ' + (point.action?.summary || point.label), scope:point.action?.scope, observed:point.action?.observed, start:app.id === 'fifteen' ? /** @type {number[]} */ (tilePath(from.entries,from.entries.indexOf(point))) || point.action?.start : null, verdict:'saved'}));
              selected = 0;
              refresh();
            } else selected = branch.entries.findIndex(other => other.id === point.id);
            if (disposed || candidate !== view) return;
            unsaved = false;
            current?.destroy();
            current = view;
            interacted = false;
            candidate = null;
            view.frame.style.opacity = '';
            view.frame.inert = false;
            version++;
          }
          clearTimeout(timeout);
          clearTimeout(noticeTimer);
          notice.hidden = true;
          warning = '';
          ready = true;
          frameMode = info.mode ?? '';
          manual = !!info.manual;
          mode = info.mode === 'controls' ? 'Control history' : info.mode === 'replay' ? 'Control replay' : info.mode === 'text' ? 'GTK text' : manual ? (win.shared ? 'Shares after an idle turn' : 'Manual save') :
            info.mode === 'wasm' ? 'Wasm checkpoint' : win.shared ? 'Shared history' : 'Local history';
          render();
          onReady?.();
          onReady = null;
          if (wantCell) { const want = wantCell; wantCell = null; void view.reveal(want.cell).then(want.resolve); }
          if (!resuming && !manual) void capture();
          if (resuming && !playing && /** @type {SaveBranch} a restored window names its point */ (record).id === branch.id && !checking) {
            // Checkpoint-first: a restored window shows the points their authors signed. Running
            // them again is Verify's work, or the policy's; the journal offers Verify on each.
            const restored = /** @type {SaveEntry} */ (entry);
            if (restored.action?.verdict === 'pending' && !executes(restored)) { restored.action.verdict = 'attested'; render(); }
            else check(branch,restored);
          }
        } catch (error) { failed(view, error); }
      },
    });
    if (restoring) {
      candidate = view;
      view.frame.inert = true;
      view.frame.style.opacity = '0';
      timeout = setTimeout(() => failed(view, Error('Restore timed out. The original is unchanged.')), 45000);
    } else {
      current = view;
      view.frame.onload = () => { if (!disposed && !candidate) notice.hidden = true; };
    }
    render();
  }
  async function seek(/** @type {SaveBranch} */ record, /** @type {number} */ index) {
    if (playing || candidate || busy || disposed) return;
    const entry = record.entries[index];
    if (!entry || (current && index === selected && ready)) return;
    if (unsaved && !confirm('Leave the current unsaved changes and restore the selected checkpoint?')) return render();
    warning = '';
    busy = true;
    render();
    try {
      const bytes = await saves.load(record, entry, app);
      if (disposed) return;
      if (current && ready && !candidate && frameMode === 'project' && record.id === branch.id && entry.path === current.path) {
        try {
          await current.request('restore', bytes, entry.action?.observed);
          if (!disposed) {
            selected = index;
            unsaved = false;
          }
          return;
        } catch { /* Fall back to clean remount below. */ }
      }
      if (!disposed) start(record, entry, bytes);
    } catch (error) {
      warning = /** @type {Error} */ (error).message;
      if (!current) notice.textContent = 'Could not restore this copy.';
    } finally { busy = false; render(); }
  }
  async function applySeed() {
    // Applied once, after the first point of the live frame
    const commands = /** @type {unknown[]} */ (seed), live = () => /** @type {AppFrame} */ (current);
    seed = null;
    seeding = true;
    live().frame.inert = true;
    render();
    try {
      for (const command of commands) {
        if (disposed) return;
        await live().request('perform', null, null, command);
        if (disposed) return;
        await capture(true);
        if (warning) break;
      }
    } catch (error) {
      if (!disposed) warning = /** @type {Error} */ (error).message;
    } finally {
      seeding = false;
      if (!disposed) { live().frame.inert = false; render(); }
    }
  }
  // Playback runs in a disposable copy. The live app stays mounted throughout.
  /** @type {AppFrame | null | undefined} */
  let preview;
  /** @type {(() => void) | null | undefined} */
  let abortOpen;
  let previewIndex = -1;
  function openPreview(/** @type {SaveEntry} */ point, /** @type {Uint8Array} */ bytes, /** @type {number} */ token) {
    return new Promise(/** @param {(value?: void) => void} resolve */ (resolve,reject) => {
      const timer = setTimeout(() => abortOpen?.(), 35000);
      abortOpen = () => { clearTimeout(timer); reject(Error('Playback interrupted.')); };
      const view = createAppFrame(stage, app, crypto.randomUUID(), point.path, {
        focus() {}, navigate() {}, changed() {},
        async ready() {
          try {
            if (view.path !== point.path) throw Error('Playback route changed.');
            await view.request('restore',bytes,point.action?.observed);
            if (sequence !== token) return;
            view.frame.style.opacity = '';
            resolve();
          } catch (error) { reject(error); }
          finally { clearTimeout(timer); }
        },
      });
      preview = view;
      view.frame.title = 'Replaying ' + app.title;
      view.frame.inert = true;
      view.frame.style.opacity = '0';
    });
  }
  async function play() {
    if (playing) { sequence++; abortOpen?.(); preview?.destroy(); return; }
    if (busy || candidate || !current || disposed) return;
    const token = ++sequence;
    const active = () => token === sequence && !disposed;
    // Play starts from a live frame, which stays mounted throughout
    const live = () => /** @type {AppFrame} */ (current);
    live().frame.inert = true;
    playing = true;
    warning = '';
    render();
    try {
      if (tour) {
        for (const tile of /** @type {number[]} */ (win.tour)) {
          await delay(850);
          if (!active()) break;
          await live().request('perform', null, null, ['slide',tile]);
          if (disposed) return;
          await capture(true);
          if (warning || !active()) break;
        }
        return;
      }
      /** @type {number[]} */
      const path = [];
      const entries = branch.entries;
      for (let i = selected; i >= 0 && !path.includes(i); i = entries.findIndex((/** @type {SaveEntry} */ e) => e.id === entries[i].parent)) {
        path.unshift(i);
      }
      for (const i of path) {
        if (!active()) break;
        const point = entries[i], a = point.action;
        let advanced = false;
        const replay = preview && a?.verdict === 'matched' && guiReplayPlan(entries[previewIndex], point);
        if (replay) {
          try {
            await replayGuiCommand(/** @type {AppFrame} */ (preview), replay);
            advanced = true;
          } catch { /* Reopen the retained point instead of showing divergent state. */ }
        }
        if (!active()) break;
        if (!advanced) {
          let bytes;
          if (preview && a?.kind === 'edit') {
            try {
              const base = await saves.load(branch, entries[previewIndex], app);
              bytes = await reconstruct(base,/** @type {unknown[]} an edit keeps its command */ (a.command),point.digest);
            } catch { /* Retained bytes are independent of the edit. */ }
          }
          bytes ||= await saves.load(branch, point, app);
          if (!active()) break;
          preview?.destroy();
          await openPreview(point,bytes,token);
        }
        if (!active()) break;
        previewIndex = i;
        render();
        await delay(950);
      }
    } catch (error) {
      if (active()) warning = /** @type {Error} */ (error).message;
    } finally {
      preview?.destroy();
      preview = abortOpen = null;
      previewIndex = -1;
      playing = tour = false;
      if (!disposed) { live().frame.inert = false; render(); }
    }
  }
  range.oninput = () => {
    const i = Number(range.value);
    const entry = branch.entries[i];
    if (!entry) return;
    counter.textContent = (i+1) + ' / ' + branch.entries.length;
    detail.textContent = (entry.action?.summary || entry.label) + ' · ' + new Date(entry.time).toLocaleTimeString();
  };
  range.onchange = () => void seek(branch, Number(range.value));
  action('back').onclick = () => playing ? void play() : void seek(branch, selected - 1);
  action('latest').onclick = () => void seek(branch, branch.entries.length - 1);
  action('save').onclick = () => void capture(true, undefined, true);
  action('recover').onclick = () => /** @type {Promise<unknown> | undefined} resuming is asynchronous */ (win.recovery?.()?.open())?.catch(error => { warning = error.message; render(); });
  function setHistory(/** @type {boolean} */ open) {
    historyOpen = open;
    render();
    // The step list (Steps) closes with the bar
    const steps = action('history');
    if (!open && steps.getAttribute('aria-expanded') === 'true') steps.click();
    if (open) (range.disabled ? action('close-history') : range).focus({ preventScroll: true });
  }
  // Hiding history while an earlier point shows returns to the latest one first
  action('close-history').onclick = () => {
    if (selected < branch.entries.length - 1 && !playing) void seek(branch, branch.entries.length - 1);
    setHistory(false);
  };
  // Undo my edit: in the window's ⋯ menu, and Ctrl/⌘+Z while focus is on the window's own chrome.
  // Inside the app's frame (an editor, CodeMirror, a canvas) the app keeps Ctrl/⌘+Z for itself.
  const canUndo = () => Boolean(saves.undo && saves.undoTarget?.(branch)) && !(win.shared && !(/** @type {() => unknown} */ (win.canWrite))())
    && ready && selected === branch.entries.length - 1;
  async function undoMyEdit() {
    if (!saves.undo || busy || !ready || !(/** @type {() => unknown} only shared saves undo */ (win.canWrite))() || selected !== branch.entries.length - 1) return;
    busy = true;
    warning = advice = '';
    render();
    try { await applySave(await saves.undo(branch)); }
    catch (error) { warning = /** @type {Error} */ (error).message; }
    finally { busy = false; if (!disposed) render(); }
  }
  const windowId = win.windowId ?? win.id ?? null;
  const menuItems = windowId ? [
    addWindowMenuItem(w => w?.id !== windowId || disposed ? null : {
      id: 'history', text: historyOpen ? 'Hide history' : 'History', run: () => setHistory(!historyOpen) }),
    addWindowMenuItem(w => w?.id !== windowId || disposed || !canUndo() ? null : {
      id: 'undo-edit', text: 'Undo my edit', run: undoMyEdit,
      shortcut: { label: keyLabel('Mod+z'), aria: 'Control+Z Meta+Z' } }),
  ] : [];
  const keyHost = body.closest?.('.wm-window') ?? panel;
  const onUndoKey = (/** @type {Event} */ raw) => {
    const event = /** @type {KeyboardEvent} */ (raw);
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key?.toLowerCase() !== 'z') return;
    if (/** @type {Element | null} */ (event.target)?.closest?.('input, textarea, select, [contenteditable], .cm-editor, .xterm') || !canUndo()) return;
    event.preventDefault();
    void undoMyEdit();
  };
  keyHost.addEventListener('keydown', onUndoKey);
  if (source) void seek(source.branch, source.index);
  else if (selected >= 0) void seek(branch, selected);
  else start(null, null, null);
  async function validateCheckpoint(/** @type {Uint8Array} */ bytes, /** @type {string} */ path, /** @type {string | undefined} */ expectedObservation = undefined) {
      if (disposed) throw Error('The shared window closed.');
      // Canonical format-lens documents (Excalidraw, Notebook, etc.) are already parsed, merged,
      // and validated structurally by reconcileGuiCheckpoint; verifying them directly avoids
      // spawning a redundant multi-megabyte hidden iframe on every concurrent merge or undo.
      if (!expectedObservation && frameMode === 'project' && guiCheckpointFormat(bytes) === 'json') {
        const parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (parsed && typeof parsed === 'object' && parsed.keyed && typeof parsed.keyed === 'object') {
          return undefined;
        }
      }
      const proxy = document.createElement('div');
      proxy.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none';
      proxy.style.width = Math.max(640,stage.clientWidth) + 'px';
      proxy.style.height = Math.max(400,stage.clientHeight) + 'px';
      document.body.append(proxy);
      return new Promise(/** @param {(observed: string | undefined) => void} resolve */ (resolve,reject) => {
        /** @type {AppFrame | undefined} */
        let view;
        let closed = false;
        const cancel = () => finish(Error('Checkpoint validation interrupted.'));
        const timer = setTimeout(() => finish(Error('The application did not finish checking the merged checkpoint.')),35000);
        function finish(/** @type {unknown} */ error, /** @type {string | undefined} */ observed = undefined) {
          if (closed) return;
          closed = true;
          clearTimeout(timer);
          validations.delete(cancel);
          view?.destroy();
          proxy.remove();
          if (error) reject(error);
          else resolve(observed);
        }
        validations.add(cancel);
        try {
          view = createAppFrame(proxy,app,crypto.randomUUID(),path,{
            focus() {}, navigate() {}, changed() {}, async ready() {
              // The frame answers after `createAppFrame` returned it
              const checked = /** @type {AppFrame} */ (view);
              try {
                if (checked.path !== path) throw Error('The merged checkpoint uses a different application route.');
                const restored = await checked.request('restore',new Uint8Array(bytes),expectedObservation);
                const saved = /** @type {Snapshot} */ (await checked.request('save'));
                // Command snapshots may include allocator layout or native save metadata.
                // For an ordered replay require the same observation on restore AND resave.
                // Document merges still require complete structural and pixel equality.
                if ((!expectedObservation && !await guiSameCheckpoint(bytes,saved.bytes)) ||
                    restored.observed !== (saved.action?.observed ?? undefined))
                  throw Error('The application changed the merged checkpoint when it reopened.');
                finish(null,restored.observed);
              } catch (error) { finish(error); }
            },
          });
          view.frame.style.cssText = 'width:100%;height:100%;border:0';
          view.frame.inert = true;
          view.frame.title = 'Checking merged checkpoint';
        } catch (error) { finish(error); }
      });
  }
  // A turn-based window's seats, for the app to show and to gate its own moves (turn-seats.mjs)
  function tellSeats() {
    const seats = win.seats?.();
    if (seats) current?.seats?.(seats);
  }
  return {
    seatsChanged: tellSeats,
    settling: () => busy || playing || !!candidate,
    validateCheckpoint,
    async mergeRecovery(/** @type {SaveBranch} */ recovered) {
      if (staged || !saves.mergeRecovered) throw Error('This window cannot take a recovered copy.');
      const settled = () => ready && current && !busy && !playing && !candidate;
      // The shared app may still be opening behind the recovered copy
      for (let tries = 80; tries && !disposed && !settled(); tries--) await delay(250);
      if (disposed || !settled()) throw Error('The shared app is still opening. Try merging again in a moment.');
      if (selected !== branch.entries.length - 1) throw Error('Go to the latest step of the shared window before merging.');
      const live = /** @type {AppFrame} */ (current); // settled
      const active = interacted || document.activeElement === live.frame;
      const epoch = version;
      busy = true;
      render();
      try {
        if (manual && unsaved) return null;
      if (unsaved || (active && await frameChanged(/** @type {Snapshot} */ (await live.request('save')))))
          throw Error('Save the open shared edit before merging this recovered copy.');
        if (disposed || version !== epoch) throw Error('The shared window changed while checking the recovered copy.');
        await applySave(await saves.mergeRecovered(recovered));
      } finally { busy = false; if (!disposed) render(); }
    },
    // Advance a caught-up replica in its existing Wasm instance. If the
    // observed result differs, the caller replaces it from the durable save.
    async advance(/** @type {SaveBranch} */ next) {
      // A shared window moved: it has a newest point
      const point = /** @type {SaveEntry} */ (next.entries.at(-1)), action = point?.action;
      if (busy || playing || candidate) return null;
      if (!current || !ready || disposed) return false;
      if ((interacted || document.activeElement === current.frame) && !manual && /** @type {() => unknown} only a shared window advances */ (win.canWrite)()) {
        // The child's change message is debounced. Read the actual settled
        // state before replacing a frame that could already hold a new stroke.
        // For in-place format-lens apps (`frameMode === 'project'`), avoid
        // toggling `frame.inert` during the read check so focus and pointer
        // strokes inside the iframe are never dropped.
        /** @type {Snapshot} */
        let snapshot;
        let edited;
        const epoch = version;
        busy = true;
        if (frameMode !== 'project') render();
        try {
          snapshot = /** @type {Snapshot} */ (await current.request('save'));
          edited = await frameChanged(snapshot);
        } catch { return null; }
        finally { busy = false; if (!disposed && frameMode !== 'project') render(); }
        if (disposed) return false;
        if (version !== epoch) return null;
        if (edited) { await capture(true,snapshot); return null; }
        unsaved = false;
      }
      if (manual && unsaved) return null;
      if (unsaved ||
          selected !== branch.entries.length-1 || next.id !== branch.id || next.build !== branch.build ||
          next.app !== branch.app || point?.path !== current.path) return false;
      const replay = point?.parent === branch.head ? guiReplayPlan(branch.entries[selected], point) : null;
      // Format-lens / project document apps (Excalidraw, Notebook, etc.) support live in-place
      // snapshot restore without tearing down & re-parsing the iframe or losing local viewport/tool state.
      const inPlaceSnapshot = !replay && frameMode === 'project';
      if (!replay && !inPlaceSnapshot) return false;
      // Offscreen frames can indefinitely suspend animation callbacks.
      // Use the saved drawing surfaces and status text in that case.
      const bounds = current.frame.getBoundingClientRect();
      // Off screen or in a background tab: wait until shown, never remount for a point nobody sees.
      if (!bounds.height || bounds.top >= innerHeight || bounds.bottom <= 0 || document.hidden) return 'later';
      busy = true;
      if (!inPlaceSnapshot) current.frame.inert = true;
      try {
        if (inPlaceSnapshot) {
          const bytes = await saves.load(next, point, app);
          if (disposed) return false;
          guiRestoreReply(await current.request('restore', bytes, action?.observed), action?.observed);
          if (disposed) return false;
          for (const entry of next.entries) {
            const prior = branch.entries.find(p => p.id === entry.id);
            if (prior) entry.action = prior.action;
          }
          branch = next;
          selected = next.entries.length - 1;
          interacted = false;
          return true;
        }
        // Checkpoint-first: show the point its author saved and signed. Replaying the step (an
        // engine's search, say) here is Verify's work, or a sampled audit's.
        const here = executes(point);
        if (here) await replayGuiCommand(current, /** @type {NonNullable<typeof replay>} only an in-place restore has none */ (replay));
        else guiRestoreReply(await current.request('restore', await saves.load(next, point, app), /** @type {SaveAction} */ (action).observed), /** @type {SaveAction} */ (action).observed);
        if (disposed) return false;
        for (const entry of next.entries) {
          const prior = branch.entries.find(p=>p.id===entry.id);
          if (prior) entry.action = prior.action;
        }
        const probe = here && probesAvailable(app);
        /** @type {SaveAction} a replayed or restored point says how it came about */ (action).verdict = !here ? 'attested' : probe ? 'pending' : 'matched';
        branch = next;
        selected = next.entries.length-1;
        if (probe) check(branch,point);
        return true;
      } catch { return false; }
      finally {
        busy = false;
        if (!disposed) render();
      }
    },
    /** Scroll the app to `cell` and mark it (a cell link): resolves whether the app found it. */
    reveal(/** @type {number | string} */ cell) {
      if (disposed) return Promise.resolve(false);
      if (current && ready && !candidate) return current.reveal(cell);
      wantCell?.resolve(false);
      return new Promise(resolve => { wantCell = { cell, resolve }; });
    },
    kernelStatus(/** @type {unknown} */ status) {
      if (!disposed) current?.kernelStatus?.(status);
    },
    applySave,
    render() {
      if (!disposed) render();
    },
    async flush({ requireSaved = false } = {}) {
      if (!win.shared || !(/** @type {() => unknown} */ (win.canWrite))()) return;
      while (busy && !disposed) await delay(20);
      if (!manual && ready && !candidate && !playing && !disposed) {
        // Closing can beat the app's debounced change notice.
        if (previewMode && requireSaved && (interacted || staged)) await capture(true);
        else if (unsaved) await capture();
      }
      while (busy && !disposed) await delay(20);
      if (previewMode && requireSaved && unsaved) throw Error(warning || 'Finish saving the local preview before closing.');
    },
    destroy() {
      disposed = true;
      for (const off of menuItems) off();
      keyHost.removeEventListener('keydown', onUndoKey);
      wantCell?.resolve(false);
      wantCell = null;
      for (const cancel of validations) cancel();
      sequence++;
      abortOpen?.();
      preview?.destroy();
      checking?.();
      journal.destroy();
      clearTimeout(timeout);
      clearTimeout(noticeTimer);
      candidate?.destroy();
      current?.destroy();
    },
  };

  async function frameChanged(/** @type {Snapshot} */ snapshot) {
    const previous = branch.entries[selected];
    const observed = snapshot.action?.observed;
    if (observed && previous?.action?.observed) return observed !== previous.action.observed;
    if (await guiFingerprint(snapshot.bytes) === previous?.digest) return false;
    if (previous && (previous.action?.reconcile || guiCheckpointFormat(snapshot.bytes))) {
      try { return !await guiSameCheckpoint(await saves.load(branch,previous,app),snapshot.bytes); }
      catch { /* An unverifiable open edit is kept as a recovery candidate. */ }
    }
    return true;
  }
}

import { intervening } from './rebase.mjs';
import { replayAtHead } from './gui-replay.mjs';
import {readStep} from './step-program.mjs';
import { mountPackage } from './package-view.mjs';
import { mountSimulation } from './simulation-view.mjs';
import { builtin } from './app-frame.mjs';
import { builtinIsReady } from './app-assets.mjs';
import { record, readPoint, writePoint } from './shared-points.mjs';
import { mountLocalApp } from './app-timeline.mjs';
import { frameSeats } from './turn-seats.mjs';
import { seatClaimRetryMs, turnSeatClaim } from './sim-lobby.mjs';
import { keyName } from './trust-ui.mjs';
import { appSaves, encode } from './app-saves.mjs';
import { guiCheckpointFormat, guiRecoveryBasis, reconcileGuiCheckpoint } from '@tendriller/kit/helpers/gui-reconcile';
import { operation } from '@tendriller/kit/helpers/operation';
import { rebasePlan } from '@tendriller/kit/helpers/interaction';

/** @typedef {import('./desktop-store.mjs').DesktopWindow} DesktopWindow */
/** @typedef {import('./app-assets.mjs').BuiltinApp} BuiltinApp */
/** @typedef {import('./app-saves.mjs').SaveAction} SaveAction */
/** @typedef {import('./app-saves.mjs').SaveEntry} SaveEntry */
/** @typedef {import('./shared-points.mjs').SharedPoint} SharedPoint */
/** A shared window's checkpoints as `record` reads them off a gui window, which has its app and build. @typedef {ReturnType<typeof record> & { app: string, build: string }} WindowBranch */
/** @typedef {import('./app-saves.mjs').SaveBranch} DeviceCopy a save this device keeps */
/** A shared app window: the `wm` topic opens it with its app, build and points. @typedef {DesktopWindow & { appName: string, build: string, points: SharedPoint[] }} GuiWindow */
/** @typedef {Awaited<ReturnType<typeof encode>>} Packed */
/** @typedef {import('./sim-lobby.mjs').Places[number]} Seat */
/** What the window's status line shows (null: nothing). @typedef {(state: { phase: string, text: string } | null) => unknown} SetStatus */
/** What a new window opens with: a tour, or a saved state to start from. @typedef {{ tour?: unknown, seed?: unknown }} Opening */
/** A save this tab submitted that canonical order may still refuse. @typedef {{ op: import('./shared-points.mjs').PointOperation & { inspect?: () => Promise<{ materialized?: { outcome?: string, conflictRecorded?: unknown } | null }> }, point: SharedPoint, branch: WindowBranch, bytes: Uint8Array, label: string, parent: string | null | undefined, route: string, action: SaveAction, format: string | null | undefined, marked: Promise<DeviceCopy | null>, inspectRetries?: number }} PendingSave */
/** An edit kept on this device after the shared checkpoint moved on. @typedef {{ record: DeviceCopy, text: string, phase: string, open: () => unknown }} Recovery */
/** An error as a refused save carries it. @typedef {Error & { code?: string, rejected?: boolean }} Refusal */
/** What a save answers: the branch, or the branch with what to reopen. @typedef {Awaited<ReturnType<import('./app-timeline.mjs').TimelineSaves['save']>>} SaveResult */
/**
 * What shows in the window: the app's frame (app-timeline.mjs), a package or a simulation. Only an
 * app's frame has all of it; a member a caller may lack is called with `?.`.
 * @typedef {object} Controller
 * @property {() => void} destroy
 * @property {(options?: { requireSaved?: boolean }) => Promise<unknown>} flush
 * @property {(w: DesktopWindow) => unknown} [update]
 * @property {(visible: boolean) => unknown} [visibility]
 * @property {() => unknown} [machinePoint] passed on to the desktop unread
 * @property {() => unknown} [render]
 * @property {() => unknown} [seatsChanged]
 * @property {() => unknown} [settling]
 * @property {(cell: number | string) => Promise<unknown>} [reveal]
 * @property {(status: unknown) => unknown} [kernelStatus]
 * @property {(result: { saved: import('./app-saves.mjs').SaveBranch, reopen: Uint8Array, notice: string }) => Promise<unknown>} [applySave]
 * @property {(recovered: DeviceCopy) => Promise<unknown>} [mergeRecovery]
 * @property {(bytes: Uint8Array, route: string, observed?: string) => Promise<string | undefined>} validateCheckpoint an app's frame has it: only an app merges
 * @property {(next: WindowBranch) => Promise<boolean | 'later' | null>} advance an app's frame has it: only an app is advanced
 */

// A format that keeps both versions where two edits changed the same place (a
// notebook cell) says so, rather than calling the edits independent.
const mergedNotice = (/** @type {{ decision?: string }} */ merged) => merged.decision === 'kept'
  ? 'Edits merged · where both changed the same place, both versions are kept.' : 'Independent edits merged.';

// The WM orders edits. Small checkpoints and their parent check are one log
// operation. Larger immutable data is staged before the head becomes visible.
/**
 * @param {object} options
 * @param {ReturnType<typeof import('@tendriller/core/os-bridge').createOsBridge>} options.os
 * @param {import('@tendriller/core/browser-owner').BrowserPageSession} options.session
 * @param {string} options.tabId
 * @param {() => boolean} options.canWrite
 * @param {() => Promise<unknown>} options.refresh
 * @param {(claim: { id: string, client: string, join: boolean, slot?: number, epoch?: number }) => unknown} options.setSeat
 * @param {(args: { kind: 'gui', id: string, appName: string, build: string, title: string, source?: unknown, recording?: unknown }) => unknown} options.open
 * @param {(win: DesktopWindow) => unknown} options.focus
 * @param {string} options.page
 * @param {(record: DeviceCopy) => unknown} options.resumeRecovery
 * @param {{ viewId?: string, storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, persistent?: boolean } | null} [options.processStorage]
 * @param {() => unknown} [options.allowOrdered]
 * @param {() => boolean} [options.previewUntilDone]
 * @param {(id: string, report: (text: string) => unknown) => Promise<BuiltinApp>} [options.loadApp]
 * @param {typeof mountLocalApp} [options.mountTimeline]
 * @param {((win: DesktopWindow, mode: 'shared') => import('./app-frame.mjs').FrameCallbacks['kernel']) | null} [options.kernelFor]
 * @param {((mode: 'shared', which: { pid: string | null, winId: string }, listener: (status: unknown) => unknown) => (() => void) | null | undefined) | null} [options.subscribeKernelStatus]
 * @param {(id: string) => DesktopWindow | null | undefined} [options.windowOf]
 * @param {boolean} [options.pictures]
 * @param {string | null} [options.contentVisibility]
 * @param {{ start: (label: string, options: { detail: string }) => { update: (detail: string) => unknown, done: () => unknown }, track: <T>(label: string, run: (report: (detail: string) => unknown) => T, options: { detail: string }) => T } | null} [options.activity]
 */
export function sharedGui({
  os,
  session,
  tabId,
  canWrite,
  refresh,
  setSeat,
  open,
  focus,
  page,
  resumeRecovery,
  processStorage,
  allowOrdered=()=>false,
  previewUntilDone=()=>false,
  loadApp = builtin,
  // The window's History bar and app frame (app-timeline.mjs); a test hands in its own
  mountTimeline = mountLocalApp,
  kernelFor = null,
  subscribeKernelStatus = null,
  // Another shared window's record in the log's window list, by id (null: not there)
  windowOf = () => null,
  // Sign a picture of the window into each save. Chronolog takes one on a public domain only:
  // anyone may read a preview, so a private page's saves carry none (PREVIEW_PRIVATE_DOMAIN).
  pictures = true,
  contentVisibility = null,
  activity = null,
}) {
  /** @type {Map<string, Opening>} */
  const openings = new Map();
  /** @type {Map<string, (recovered: DeviceCopy) => Promise<unknown>>} */
  const reconcilers = new Map();
  /** @type {Set<string>} */
  const authored = new Set();
  const deviceSaves = appSaves(page);

  /**
   * Open a new shared window of `app`; resolves to its id.
   * @param {{ id: string, build: string, title: string }} app
   * @param {unknown} [tour]
   * @param {unknown} [source] what it forks
   * @param {{ seed?: unknown, recording?: unknown }} [options]
   */
  async function launch(app, tour, source, { seed = null, recording = null } = {}) {
    const id = 'gui-' + crypto.randomUUID();
    openings.set(id, { tour, seed });
    try {
      await open({
        kind: /** @type {const} */ ('gui'),
        id,
        appName: app.id,
        build: app.build,
        title: app.title + (source ? ' · fork' : recording ? ' · from a recording' : ''),
        ...(source ? { source } : {}),
        // A recording's match taken over (sim-tape.mjs adoptRecording)
        ...(recording ? { recording } : {}),
      });
      return id;
    } catch (error) {
      openings.delete(id);
      throw error;
    }
  }
  /**
   * @param {HTMLElement} body
   * @param {DesktopWindow} win
   * @param {SetStatus} status
   * @param {(action: Parameters<NonNullable<import('./app-timeline.mjs').TimelineWindow['setFork']>>[0] | null) => unknown} [setFork] the History bar's fork button (null: none)
   * @param {{ visible?: boolean, demand?: import('./app-timeline.mjs').TimelineWindow['demand'], link?: import('./app-timeline.mjs').TimelineWindow['link'] | null }} [options]
   */
  function mount(body, win, status, setFork = () => {}, { visible = true, demand = null, link = null } = {}) {
    // A window keeps the sharing mode it opened with. Simulations, packages
    // and turn-based games have their own operation boundaries.
    const previewMode = !win.pkg && !win.sim && !win.seats && previewUntilDone();
    /** @type {{ id: string, copy: DeviceCopy } | null} the unshared edit of a previewing window */
    let draft = null;
    /** @type {{ cell: number | string, resolve: (value: unknown) => void } | null} a cell link that came before the app mounted */
    let wantCell = null;
    const lifetime=new AbortController();
    /** @type {ReturnType<typeof mountSimulation> | undefined} */
    let simulation;
    /** @type {Controller | undefined} */
    let controller;
    /** @type {BuiltinApp | undefined} */
    let app;
    /** @type {string | null | undefined} the checkpoint the window shows */
    let applied;
    /** @type {string | null | undefined} */
    let awaitingBase;
    /** @type {Recovery | undefined} */
    let recovery;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let retryTimer;
    let advancing = false,
      latest = /** @type {GuiWindow} */ (win),
      closed = false,
      writing = false,
      error = /** @type {boolean | null} */ (false),
      hold = false,
      // Lazy by default: off stage, the window neither replays nor reloads; it catches up when shown.
      shown = visible,
      // A merge of a recovered edit needs the app open, on stage or not
      wanted = false;
    // White and Black (Chess): a writer takes a free side by itself when the board opens, or when it
    // gains write access with the board open; never after it left its side, and never later for
    // someone who already watched with write access (sim-lobby `turnSeatClaim`)
    let couldWrite = /** @type {boolean | null} */ (null), explicitlyLeftSeat = false, seatTries = 0;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let seatRetry;
    function ensureTurnSeat() {
      if (closed || !latest.seats || latest.sim) return;
      const can = canWrite();
      const claim = turnSeatClaim({ seats: latest.seats, me: /** @type {{ id?: string, publicKey?: string } | undefined} */ (session.identity)?.id ?? session.identity?.publicKey, canWrite: can, could: couldWrite,
        stopped: explicitlyLeftSeat });
      couldWrite = can;
      if (claim) claimTurnSeat();
    }
    // Any free side, picked by the log in its order: people who open the board together each sit.
    // A claim that never reached the log (the workspace still opening) is made again; the log's
    // refusal (a guest in a watch-only window) is its answer
    function claimTurnSeat() {
      clearTimeout(seatRetry);
      if (closed || explicitlyLeftSeat) return;
      void Promise.resolve(setSeat({ id: latest.id, client: tabId, join: true }))
        .then(() => { seatTries = 0; }, error => {
          const retryMs = seatClaimRetryMs(error, seatTries++);
          if (retryMs !== null && !closed) seatRetry = setTimeout(claimTurnSeat, retryMs);
        });
    }
    let opening = openings.get(win.id);
    const points = /** @type {import('./shared-points.mjs').PointSession} the page session: its `content.get` is typed over any buffer */ (/** @type {unknown} */ (session));
    openings.delete(win.id);
    /** @type {Map<string, PendingSave>} */
    const pendingSaves = new Map();
    /** @type {Set<string>} */
    const supersededIds = new Set();
    function markSuperseded(/** @type {string} */ pointId) {
      pendingSaves.delete(pointId);
      supersededIds.add(pointId);
      if (supersededIds.size > 64) supersededIds.delete(/** @type {string} not empty */ (supersededIds.values().next().value));
    }
    // A shared save shows at once; its device copy stays until the save settles, marked with the
    // save's operation so Resume leaves it out. Accepted: drop the copy. Refused later: an ordinary
    // rejection, and the copy is offered back (Apps -> Resume). If canonical log order already
    // superseded the save before finality, `reconcileSuperseded` has already auto-merged or offered it.
    async function settledHeld(/** @type {DeviceCopy} */ held, /** @type {unknown} */ final, /** @type {string | null} */ pointId = null) {
      if (pointId) pendingSaves.delete(pointId);
      if (pointId && supersededIds.delete(pointId)) {
        await deviceSaves.remove(held).catch(() => {});
        return;
      }
      if (/** @type {{ outcome?: string } | null | undefined} */ (final)?.outcome === 'accepted') { await deviceSaves.remove(held).catch(() => {}); return; }
      const offered = /** @type {DeviceCopy | null} */ (await deviceSaves.pending(held, null).catch(() => null));
      if (closed || !offered) return;
      recovery = { record:offered, text:'The shared checkpoint changed. Your edit is saved on this device.',
        phase:'conflict', open:() => resumeRecovery(offered) };
      error = true;
      status({ phase:'conflict', text:'Edit kept in Apps → Resume' });
      controller?.render?.();
    }
    // A reload drops the settlement listeners. The signed operations persist, so the copies of this
    // window's unsettled saves find theirs again.
    void deviceSaves.list().then(records => Promise.all(records
      .filter(copy => copy.recovery?.window === win.id && copy.recovery.pending)
      .map(async copy => {
        const operation = await session.operations?.get(/** @type {{ pending: string }} filtered on above */ (copy.recovery).pending);
        if (operation && !closed) await operation.finalized().then(final => settledHeld(copy, final));
      }))).catch(() => {});
    function recoverDraft(/** @type {DeviceCopy} */ copy, /** @type {string} */ message) {
      draft = null;
      recovery = { record:copy, text:message + ' Your edit is saved on this device.',
        phase:'conflict', open:() => resumeRecovery(copy) };
      error = true;
      status({ phase:'conflict', text:'Edit kept in Apps → Resume' });
    }
    const winLabel = () => app?.title || latest?.title || win.appName || 'App';
    const trackGui = (/** @type {string} */ detail, /** @type {(report: (detail: string) => unknown) => Promise<Uint8Array>} */ fn) => (activity ? activity.track(winLabel(), fn, { detail }) : fn(() => {}));
    const saves = {
      async verdict() {}, // Verification is independent on each replica.
      load: (/** @type {{ id: string, build?: string }} */ branch, /** @type {SharedPoint} */ point) => trackGui('Loading checkpoint…', () =>
        (win.pkg ? readStep(/** @type {import('./step-program.mjs').StepSession & { identity: { publicKey: string } }} */ (/** @type {unknown} */ (session)),branch,/** @type {SharedPoint & { digest: string }} */ (point)) : readPoint(win.build, branch, point, points))),
      /**
       * @param {WindowBranch} branch
       * @param {Uint8Array} bytes
       * @param {string} label
       * @param {string | null | undefined} parent
       * @param {string} route
       * @param {SaveAction} action
       * @param {boolean} [inverse]
       * @param {{ preview?: object | null, stage?: boolean, done?: boolean, beforeRecovery?: () => Promise<{ bytes: Uint8Array, label: string, action?: SaveAction } | null | undefined> }} [options]
       * @returns {Promise<SaveResult>}
       */
      async save(branch, bytes, label, parent, route, action, inverse = false, { preview = null, stage = false, done = false, beforeRecovery } = {}) {
        const saveActivity = (!stage && activity) ? activity.start(winLabel(), { detail: inverse ? 'Undoing edit…' : 'Saving…' }) : null;
        writing = true;
        hold = false;
        if (!stage) status({ phase: 'provisional', text: 'Sharing…' });
        const term = latest.epoch;
        // Reuse a single recovery branch and its still-unsent operation ID
        // through all local steps. A retry after submission gets a separate copy.
        const prior = stage || done ? draft : null;
        const id = prior ? prior.id : crypto.randomUUID();
        /** @type {DeviceCopy | null | undefined} */
        let held;
        /** @type {Promise<DeviceCopy> | null} */
        let heldPromise = null;
        /** @type {Packed | undefined} */
        let captured;
        /** @type {Refusal | null | undefined} */
        let failure;
        /** @type {string | null | undefined} */
        let format;
        let submittedOp = /** @type {PendingSave['op'] | null} */ (null);
        const recoverable = Boolean(app && app.runtime !== 'fixed' && !win.pkg);
        const savePoint = (/** @type {WindowBranch} */ record, /** @type {Uint8Array} */ payload, /** @type {string} */ title, /** @type {string | null | undefined} */ ancestor, /** @type {SaveAction} */ proposal, /** @type {string} */ pointId, /** @type {Packed | undefined} */ packed = undefined) => writePoint({
          session: points, win, branch:record, bytes:payload, label:title, parent:ancestor,
          route, action:proposal, tabId, term, closed:() => closed, id:pointId, packed, preview: pictures ? preview : null,
          visibility: contentVisibility,
          onSubmitted: (/** @type {PendingSave['op']} */ op) => { submittedOp = op; },
          onSettled: recoverable ? final => void marked.then(copy => copy && settledHeld(copy, final, pointId)) : null,
        });
        // The copy names the shared save once the session folds it, until that save settles.
        // IndexedDB persistence runs in parallel with submission so normal edits never wait on disk.
        /** @type {(copy: DeviceCopy | null | undefined) => void} */
        let markCopy;
        /** @type {Promise<DeviceCopy | null>} */
        const marked = new Promise(resolve => { markCopy = copy => resolve(copy ?? null); });
        async function accepted(/** @type {WindowBranch} */ record, /** @type {SharedPoint | null | undefined} */ point, /** @type {Pick<PendingSave, 'bytes' | 'label' | 'parent' | 'route' | 'action' | 'format'> | null} */ pendingMeta = null) {
          if (heldPromise || held) {
            const copyReady = held ? Promise.resolve(held) : /** @type {Promise<DeviceCopy>} one of the two is set */ (heldPromise).catch(() => null);
            void copyReady.then(copy => {
              if (!copy) return null;
              // Nothing new was written: the device copy has nothing left to cover
              if (!point) return deviceSaves.remove(copy).then(() => null, () => null);
              return deviceSaves.pending(copy, 'gui.' + point.id).then(next => /** @type {DeviceCopy} */ (next ?? copy), () => copy);
            }).then(markCopy);
          } else {
            markCopy(null);
          }
          error = false;
          if (!point) return record;
          if (recoverable && submittedOp && pendingMeta && !inverse && !done) {
            pendingSaves.set(point.id, {
              op: submittedOp,
              point,
              branch: record,
              bytes: pendingMeta.bytes,
              label: pendingMeta.label,
              parent: pendingMeta.parent,
              route: pendingMeta.route,
              action: pendingMeta.action,
              format: pendingMeta.format,
              marked,
            });
          }
          applied = point.id;
          awaitingBase = record.head;
          authored.add(point.id);
          point.time = Date.now();
          await refresh().catch(() => {});
          return { ...record, head:point.id, entries:[...record.entries.slice(-47),point] };
        }
        function keepCopy(/** @type {Uint8Array} */ bytes, /** @type {string} */ label, /** @type {SaveAction} */ action, /** @type {Packed} */ captured, /** @type {string | null | undefined} */ format, /** @type {string | null | undefined} */ head, /** @type {string} */ taskId) {
          const key = 'gui:' + win.id;
          const task = operation({ id:'gui.' + taskId, scope:page, basis:{ build:win.build, point:parent ?? null },
            intent:{ checkpoint:captured.digest, route, label }, reads:{[key]:parent ?? null}, writes:[key] });
          const known = /** @type {BuiltinApp} only an app's edit is recoverable */ (app);
          return /** @type {Promise<DeviceCopy>} */ (deviceSaves.save({ id:'recovery-' + id, head, app:known.id, build:known.build,
            title:known.title + ' · recovered edit', entries:[], recovery:{task, window:win.id, format} },
          bytes,label,parent,route,{ ...action, kind:'snapshot', verdict:'saved', command:null },false,{ packed:captured }));
        }
        try {
          const packed = captured = await encode(bytes);
          if (stage && branch.entries.at(-1)?.digest === captured.digest) {
            if (prior) await deviceSaves.remove(prior.copy);
            draft = null;
            return branch;
          }
          if (recoverable) {
            format = guiCheckpointFormat(bytes);
            if (format) action = {...action,reconcile:format};
            heldPromise = keepCopy(bytes,label,action,packed,format,prior?.copy.head,id);
            if (stage) held = await heldPromise;
            else heldPromise.catch(() => {});
          }
          if (stage) {
            draft = { id, copy:/** @type {DeviceCopy} a recoverable edit was just kept */ (held) };
            return { staged:true };
          }
          if (done) draft = null;
          if (!canWrite()) throw Error('Shared writing is unavailable.');
          if (recoverable && ((parent ?? null) !== branch.head || (done && (latest.points.at(-1)?.id ?? null) !== branch.head)))
            throw Object.assign(Error('The edit was made at an earlier checkpoint.'), {code:'wm:gui_stale',rejected:true});
          const point = await savePoint(branch,bytes,label,parent,action,id,packed);
          const saved = await accepted(branch,point,{ bytes, label, parent, route, action, format });
          return inverse ? {saved,reopen:bytes,notice:'Your edit was undone.'} : saved;
        } catch (cause) {
          failure = /** @type {Refusal} */ (cause);
          const refused = failure;
          if (!held && heldPromise) {
            held = await heldPromise.catch(() => null);
          }
          if (!held) {
            // The iframe is the remaining copy if the browser could not persist it.
            hold = recoverable;
            throw cause;
          }
          await refresh().catch(() => {});
          // The person may have typed on since this save left. A replay of the first edit alone
          // would discard that input: the complete newer snapshot replaces the recovery copy at
          // once, and it is the one merged below. It rests on the same parent checkpoint.
          let newer = /** @type {{ bytes: Uint8Array, label: string, action?: SaveAction, format: string | null | undefined } | null} */ (null);
          if (beforeRecovery && !closed) {
            try {
              const typed = await beforeRecovery() ?? null;
              if (typed) {
                const format = guiCheckpointFormat(typed.bytes);
                newer = { ...typed, format };
                held = await keepCopy(typed.bytes,typed.label,/** @type {SaveAction} `keepCopy` sets the verdict */ ({observed:typed.action?.observed,scope:typed.action?.scope,
                  summary:typed.label}),await encode(typed.bytes),format,held.head,crypto.randomUUID());
              }
            } catch (reason) {
              hold = true;
              throw reason;
            }
          }
          const mine = newer
            ? { bytes:newer.bytes, label:newer.label, scope:newer.action?.scope ?? action.scope, format:newer.format }
            : { bytes, label, scope:action.scope, format };
          const current = /** @type {WindowBranch} */ (record(latest));
          const base = branch.entries.find(point => point.id === parent && point.path === route);
          const head = current.entries.at(-1);
          const path=intervening(current.entries,parent);
          const ordered=allowOrdered() && path && parent===branch.head &&
            path.every(p=>p.path===route) && latest.build===win.build && latest.epoch===term;
          // Strict mode replays the input at the head only when the app's
          // commutation profile says it commutes with every intervening input.
          // The profile skips holding it for review, never a check: the copy
          // must still restore and resave, and the WM admits it as any save.
          // A newer snapshot holds later input than this save's one command: only its format merges.
          const commutes=!newer && !ordered && path && parent===branch.head && path.every(p=>p.path===route) &&
            latest.build===win.build && latest.epoch===term && action.kind==='input' && action.command &&
            rebasePlan(/** @type {Parameters<typeof rebasePlan>[0]} the catalog entry's commutation profile */ (/** @type {unknown} builtin() puts the loaded profile here, not the catalog's asset name */ (app?.profile)),/** @type {string} only an app's frame saves a command */ (app?.build),path.map(p=>p.action?.command),action.command).decision==='skip';
          const replay=!newer && (ordered || commutes) && action.kind==='input' && action.command;
          if (!done && !inverse && refused.rejected && refused.code==='wm:gui_stale' && canWrite() && !closed &&
              (mine.format || replay) && base && head?.path===route && head.id!==base.id) {
            try {
              saveActivity?.update('Merging concurrent edit…');
              const theirs=await saves.load(current,head);
              const shownApp = /** @type {BuiltinApp} a recoverable edit is an app's */ (app), frame = /** @type {Controller} */ (controller);
              const merged=/** @type {import('@tendriller/kit/helpers/gui-reconcile').Reconciled & { observed?: string }} a replay captures its state, so it has bytes */ (replay
                ? await replayAtHead(shownApp,/** @type {HTMLElement} the app's frame */ (body.querySelector('.local-viewport')),head,theirs,action,
                    AbortSignal.any([lifetime.signal,AbortSignal.timeout(60000)]))
                : await reconcileGuiCheckpoint(await saves.load(branch,base),mine.bytes,theirs,{ordered:!!ordered}));
              if (merged.bytes) {
                const observed=await frame.validateCheckpoint(merged.bytes,route,replay ? merged.observed : undefined);
                if(replay && observed!==merged.observed)throw Error('The replay changed on restore.');
                if(closed || !canWrite() || (ordered && !allowOrdered()) || latest.points.at(-1)?.id!==head.id)
                  throw Error('Shared window changed again.');
                const summary=(ordered?'Applied in order · ':'Merged · ')+mine.label;
                const proposal=/** @type {SaveAction} */ (replay ? {...action,observed,summary,basis:base.id,verdict:'pending'} :
                  {kind:'merge',summary,scope:mine.scope,verdict:'saved',basis:base.id,reconcile:mine.format,observed});
                const mergeId = crypto.randomUUID();
                const point=await savePoint(current,merged.bytes,summary,head.id,proposal,mergeId);
                const saved=await accepted(current,point,{ bytes:merged.bytes, label:summary, parent:head.id, route, action:proposal, format:mine.format });
                if(!point)applied=head.id;
                failure=null;
                return {saved,reopen:merged.bytes,notice:ordered?'High trust · Applied to the latest checkpoint.':mergedNotice(merged)};
              }
              failure=Error('Concurrent edit · '+merged.conflicts.slice(0,2).join(', '));
            } catch(reason){failure=/** @type {Refusal} */ (reason)}
          }
          const text = failure === cause && newer ? 'Could not share the queued edits.' :
            /** @type {Refusal} set by this catch */ (failure).code === 'wm:gui_stale' ? 'The shared checkpoint changed.' : /** @type {Refusal} */ (failure).message;
          recoverDraft(held, text);
          throw Error(/** @type {Recovery} set by recoverDraft */ (/** @type {unknown} */ (recovery)).text);
        } finally {
          saveActivity?.done();
          writing = false;
          status(draft && !hold ? {phase:'provisional',text:'Local preview · Done to share'} : recovery && failure ? {phase:recovery.phase, text:'Edit kept in Apps → Resume'} : hold ?
            {phase:'conflict',text:'Recovery storage unavailable · edit still open'} : null);
          setTimeout(sync, 0);
        }
      },
      undoTarget(/** @type {WindowBranch} */ branch) {
        if (!app) return null;
        const own = branch.entries.filter(point => point.tabId === tabId && authored.has(point.id));
        const undone = new Set(own.map(point => point.action?.undoOf).filter(Boolean));
        return own.findLast(point => point.parent && point.action?.reconcile && !point.action.undoOf && !undone.has(point.id) &&
          branch.entries.some(parent => parent.id === point.parent));
      },
      async undo(/** @type {WindowBranch} */ branch) {
        const point = saves.undoTarget(branch);
        const base = branch.entries.find(entry => entry.id === point?.parent);
        const head = branch.entries.at(-1);
        if (!base || !head || !point || point.path !== head.path || point.path !== base.path)
          throw Error('There is no retained edit from this tab to undo.');
        const [after,before,current] = await Promise.all([point,base,head].map(entry => saves.load(branch,entry)));
        const inverse = await reconcileGuiCheckpoint(after,before,current);
        // An undo that would keep a second version beside a newer edit changes that edit too.
        if (!inverse.bytes || inverse.decision === 'kept')
          throw Error('Undo would change a newer edit · ' + (inverse.conflicts?.slice(0,2).join(', ') || 'it changed the same place'));
        const observed = await /** @type {Controller} undo is a button of the app's frame */ (controller).validateCheckpoint(inverse.bytes,head.path);
        const summary = 'Undo my edit · ' + point.label;
        return saves.save(branch,inverse.bytes,summary,head.id,head.path,{
          kind:'undo',summary,scope:/** @type {SaveAction} `undoTarget` picks a point with one */ (point.action).scope,verdict:'saved',undoOf:point.id,observed,
        },true);
      },
      async mergeRecovered(/** @type {DeviceCopy} */ recovered) {
        if (!canWrite()) throw Error('Shared writing is unavailable.');
        await refresh();
        const current = /** @type {WindowBranch} */ (record(latest));
        // `keepCopy` wrote the task's basis and route, which the operation types leave open
        const {base,head,mine} = guiRecoveryBasis(/** @type {import('@tendriller/kit/helpers/gui-reconcile').RecoveredWindow<SaveEntry>} */ (/** @type {unknown} */ (recovered)),current,page);
        const [before,myBytes,theirs] = await Promise.all([
          saves.load(current,base),deviceSaves.load(recovered,mine,/** @type {BuiltinApp} the merge was asked of its open app */ (app)),saves.load(current,head),
        ]);
        const merged = await reconcileGuiCheckpoint(before,myBytes,theirs);
        if (!merged.bytes) throw Error('Recovered edit conflicts · ' + merged.conflicts.slice(0,2).join(', '));
        const observed = await /** @type {Controller} the app's frame asked for this merge */ (controller).validateCheckpoint(merged.bytes,head.path);
        const summary = 'Merged recovered edit · ' + mine.label;
        const saved = await saves.save(current,merged.bytes,summary,head.id,head.path,{
          kind:'merge',summary,scope:mine.action?.scope ?? 'Recovered checkpoint',verdict:'saved',basis:base.id,observed,
        });
        return { saved:saved.saved ?? saved, reopen:saved.reopen ?? merged.bytes, notice:'Recovered edit merged.' };
      },
    };
    /** @type {boolean | undefined} */
    let waitingForStart;
    let loading = false;
    let kernelStatusUnsub = /** @type {(() => void) | null | undefined} */ (null), kernelStatusPid = /** @type {string | null} */ (null);
    function followKernel(/** @type {unknown} */ pid = kernelStatusPid) {
      if (closed || !app?.kernel || typeof subscribeKernelStatus !== 'function') return;
      const nextPid = typeof pid === 'string' && pid ? pid : null;
      if (nextPid === kernelStatusPid && Boolean(kernelStatusUnsub) === Boolean(shown)) return;
      kernelStatusUnsub?.();
      kernelStatusPid = nextPid;
      kernelStatusUnsub = shown
        ? subscribeKernelStatus('shared', { pid: nextPid, winId: win.id }, status => controller?.kernelStatus?.(status))
        : null;
    }
    function findSupersededSave(/** @type {string | null} */ head) {
      if (!pendingSaves.size || !head) return null;
      for (const [pointId, entry] of pendingSaves) {
        if (latest.points.some(p => p.id === pointId)) continue;
        if (head !== entry.parent && (!entry.parent || latest.points.some(p => p.id === entry.parent))) {
          return /** @type {[string, PendingSave]} */ ([pointId, entry]);
        }
      }
      return null;
    }
    // When two peers save concurrently on the same base checkpoint, both initially fold as
    // provisional `accepted` locally; milliseconds later canonical order rejects the second peer's
    // save (`wm:gui_stale`). Reconcile it immediately via 3-way merge (or surface recovery UI)
    // instead of waiting minutes for finality or silently discarding the edit.
    async function reconcileSuperseded(/** @type {string} */ pointId, /** @type {PendingSave} */ entry) {
      advancing = true;
      let retryLater = false;
      try {
        const inspection = typeof entry.op?.inspect === 'function'
          ? await entry.op.inspect().catch(() => null)
          : null;
        if (closed) return;
        if (latest.points.some(p => p.id === pointId)) return;
        const mat = inspection?.materialized;
        const refused = mat?.outcome === 'rejected' || mat?.outcome === 'excluded' || Boolean(mat?.conflictRecorded);
        if (!refused) {
          entry.inspectRetries = (entry.inspectRetries ?? 0) + 1;
          if (entry.inspectRetries >= 4) pendingSaves.delete(pointId);
          else retryLater = true;
          return;
        }
        markSuperseded(pointId);
        let conflictMsg = 'The shared checkpoint changed.';
        if (entry.format && entry.parent && canWrite() && !closed && controller) {
          const current = /** @type {WindowBranch} */ (record(latest));
          const base = current.entries.find(p => p.id === entry.parent && p.path === entry.route)
            ?? entry.branch.entries.find(p => p.id === entry.parent && p.path === entry.route);
          const headPoint = current.entries.at(-1);
          if (base && headPoint && headPoint.path === entry.route && headPoint.id !== base.id) {
            try {
              const [baseBytes, theirs] = await Promise.all([
                saves.load(current, base).catch(() => saves.load(entry.branch, base)),
                saves.load(current, headPoint),
              ]);
              const merged = await reconcileGuiCheckpoint(baseBytes, entry.bytes, theirs, { ordered: false });
              if (merged.bytes && !closed && canWrite()) {
                const observed = await controller.validateCheckpoint(merged.bytes, entry.route);
                const summary = 'Merged · ' + entry.label;
                /** @type {SaveAction} */
                const proposal = {
                  kind: 'merge',
                  summary,
                  scope: entry.action?.scope,
                  verdict: 'saved',
                  basis: base.id,
                  reconcile: entry.format,
                  observed,
                };
                const res = await saves.save(current, merged.bytes, summary, headPoint.id, entry.route, proposal);
                void entry.marked.then(copy => copy && deviceSaves.remove(copy).catch(() => {}));
                if (!closed && controller?.applySave) {
                  await controller.applySave({
                    saved: /** @type {import('./app-saves.mjs').SaveBranch} a save answers the branch */ (res.saved ?? res),
                    reopen: res.reopen ?? merged.bytes,
                    notice: res.notice ?? mergedNotice(merged),
                  });
                }
                return;
              }
              if (merged.conflicts?.length) {
                conflictMsg = 'Concurrent edit · ' + merged.conflicts.slice(0, 2).join(', ');
              }
            } catch (reason) {
              conflictMsg = /** @type {Error | null | undefined} */ (reason)?.message || conflictMsg;
            }
          }
        }
        const copy = await entry.marked.catch(() => null);
        const offered = /** @type {DeviceCopy | null | undefined} */ (copy ? await deviceSaves.pending(copy, null).catch(() => copy) : null);
        if (!closed && offered) {
          recoverDraft(offered, conflictMsg);
          controller?.render?.();
        }
      } finally {
        advancing = false;
        if (!closed) {
          if (retryLater) retrySync();
          else setTimeout(sync, 0);
        }
      }
    }
    function sync() {
      if (closed) return;
      if (!app) return shown || wanted ? ensureApp() : undefined;
      if (!shown && !wanted && app.runtime !== 'fixed') return;
      if (app.runtime === 'fixed') {
        const updateSimFork = () => {
          const sim = /** @type {{ sealed?: number, start?: number, segment?: number } | null | undefined} */ (latest.sim);
          if (!sim || !canWrite()) { setFork(null); return; }
          const seg = Math.max(1, Number(sim.segment ?? 1));
          const tick = Math.max(Number(sim.sealed ?? 0), Number(sim.start ?? 0)) * seg;
          setFork({
            label: '⑂ Fork live',
            title: 'Fork this live simulation side-by-side at its latest sealed state — diverge independently',
            enabled: canWrite(),
            highlight: true,
            run: () => launch(/** @type {BuiltinApp} */ (app), null, { id: latest.id, tick }),
          });
        };
        if (!simulation) {
          // Take over: a new shared window continues the match from a sealed tick
          const running = app;
          const fork = (/** @type {number} */ tick) => launch(running, null, { id: latest.id, tick });
          updateSimFork();
          simulation = mountSimulation(body, {
            app: /** @type {import('./simulation-view.mjs').SimApp} a fixed app is a simulation */ (/** @type {unknown} */ (running)),
            win: /** @type {import('./sim-tape.mjs').SimWindow} */ (/** @type {unknown} */ (latest)),
            os,
            session,
            tabId,
            canWrite,
            setSeat,
            fork,
            adopt: recording => launch(running, null, null, { recording }),
            windowOf,
            visible: shown,
            contentVisibility,
          });
          controller = /** @type {Controller} a simulation is never merged or advanced */ (/** @type {unknown} */ (simulation));
        } else {
          updateSimFork();
          simulation.update(/** @type {import('./sim-tape.mjs').SimWindow} */ (/** @type {unknown} */ (latest)));
        }
        return;
      }
      if (writing || advancing || hold) return;
      const head = latest.points.at(-1)?.id ?? null;
      if (awaitingBase !== undefined && head === awaitingBase && head !== applied) return;
      awaitingBase = undefined;
      const superseded = findSupersededSave(head);
      if (superseded && controller) {
        void reconcileSuperseded(superseded[0], superseded[1]);
        return;
      }
      if (controller?.settling?.()) { retrySync(); return; }
      if (draft && head !== applied) {
        // Save once more before switching. The frame may have newer input
        // than its last debounced change notification.
        advancing = true;
        /** @type {Controller} a draft is an app frame's */ (controller).flush({ requireSaved:true }).then(() => {
          if (!closed && draft && (latest.points.at(-1)?.id ?? null) !== applied)
            recoverDraft(draft.copy, 'Someone else saved a newer version.');
        }, () => {
          hold = true;
          status({ phase:'conflict', text:'Recovery storage unavailable · edit still open' });
        }).finally(() => { advancing = false; sync(); });
        return;
      }
      if (!controller || !head || error) return restore();
      if (head === applied) return;
      const replica = controller;
      advancing = true;
      replica.advance(/** @type {WindowBranch} */ (record(latest))).catch(() => false).then((ok) => {
        advancing = false;
        if (closed || controller !== replica) return;
        if (ok === null) retrySync();
        // Not on screen: the point waits until the window is shown (`visibility`, the tab, a scroll)
        else if (ok === 'later') laterSync();
        else if (ok) {
          applied = head;
          sync();
        } else restore();
      });
    }
    function retrySync() {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(sync,180);
    }
    // A slow look while the frame is off screen (scrolled away, background tab): cheap, no remount.
    function laterSync() {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(sync, document.hidden ? 5000 : 1500);
    }
    function restore() {
      if (!app || closed || writing || hold) return;
      const head = latest.points.at(-1)?.id ?? null;
      if (controller && head === applied) return;
      controller?.destroy();
      applied = head;
      const branch = /** @type {WindowBranch} */ (record(latest));
      const shownApp = app;
      const fork = (/** @type {import('./app-saves.mjs').SaveBranch} */ r, /** @type {number} */ i) =>
        launch(shownApp, null, { id: r.id, point: r.entries[i].id }).catch((e) =>
          status({ phase: 'conflict', text: e.message })
        );
      controller = mountTimeline(
        body,
        { app, branch, refresh() {}, fork, setFork,
          // The timeline hands back the branches this window gave it, which have their app and build
          saves: /** @type {import('./app-timeline.mjs').TimelineSaves} */ (/** @type {unknown} */ (saves)), shared: true, canWrite, previewUntilDone:previewMode, recovery:() => recovery, demand, link: link ?? undefined,
          // History and Undo my edit go in this window's ⋯ menu (window-menu.mjs)
          windowId: latest.id,
          tour: !head && opening?.tour, seed: !head && opening?.seed,
          // White and Black in a turn-based window (Chess): auto-claimed seamlessly for writers, still switchable
          ...(latest.seats && !latest.sim && {
            seats: () => frameSeats(latest.seats, session.identity?.publicKey, keyName),
            takeSeat: (/** @type {number} */ slot, /** @type {boolean} */ join) => {
              if (!join) explicitlyLeftSeat = true;
              else explicitlyLeftSeat = false;
              return setSeat({ id: latest.id, slot, client: tabId, join, epoch: latest.epoch });
            },
          }),
          // A notebook runs its cells in the window's shared kernel process (notebook-host.mjs).
          kernel: app.kernel && kernelFor ? kernelFor(latest, 'shared') : undefined,
          onKernelPid: app.kernel && typeof subscribeKernelStatus === 'function' ? followKernel : undefined },
        () => focus(latest)
      );
      if (wantCell) { const want = wantCell; wantCell = null; void /** @type {Required<Controller>} an app's frame */ (controller).reveal(want.cell).then(want.resolve); }
      followKernel(kernelStatusPid);
      if (error) {
        status({ phase:/** @type {Recovery} set with `error` */ (recovery).phase, text:'Edit kept in Apps → Resume' });
        error = null;
      }
      ensureTurnSeat();
    }
    if (win.pkg) {
      const packaged = /** @type {import('./package-view.mjs').PackageWindow} */ (latest);
      const view = mountPackage(body, {
        processStorage,
        allowOrdered,
        win: packaged,
        session: /** @type {import('./step-program.mjs').StepSession & { identity: { publicKey: string } }} */ (/** @type {unknown} */ (session)),
        os,
        tabId,
        canWrite,
        record,
        saves,
        opening,
        visible: shown,
        fork: (source) => launch({ id: packaged.appName ?? '', build: packaged.build, title: packaged.pkg.title }, false, source),
      });
      controller = /** @type {Controller} a package saves through `saves`, never merged or advanced */ (/** @type {unknown} */ (view));
      const mountedPackage = controller;
      return {
        update(/** @type {GuiWindow} */ w) {
          latest = w;
          view.update(/** @type {import('./package-view.mjs').PackageWindow} */ (w));
        },
        visibility: (/** @type {boolean} */ visible) => mountedPackage.visibility?.(visible),
        flush: mountedPackage.flush,
        machinePoint: mountedPackage.machinePoint,
        destroy() {
          lifetime.abort();
          closed = true;
          mountedPackage.destroy();
        },
      };
    }
    function ensureApp() {
      if (loading) return;
      if (!latest.points.length && !opening && !latest.sim) {
        if (waitingForStart === canWrite()) return;
        waitingForStart = canWrite();
        body.textContent = latest.appName === 'nethack'
          ? 'Waiting for character creation. The dungeon will appear here after the first turn.'
          : 'Waiting for the first shared save…';
        if (canWrite()) {
          const start = document.createElement('button');
          start.type = 'button';
          start.textContent = 'Start in this window';
          start.onclick = () => { opening = {}; sync(); };
          body.append(start);
        }
        return;
      }
      loading = true;
      const appName = /** @type {string} a gui window has one */ (win.appName);
      /** @type {ReturnType<typeof setTimeout> | null} */
      let loadingTimer = null;
      const showLoading = (/** @type {string} */ text) => {
        if (closed || app) return;
        const pad = document.createElement('div');
        pad.className = 'pane-pad';
        pad.textContent = text;
        body.replaceChildren(pad);
      };
      if (!builtinIsReady(appName)) {
        loadingTimer = setTimeout(() => {
          loadingTimer = null;
          showLoading('Loading ' + (win.title || appName) + '…');
        }, 120);
      }
      loadApp(appName, text => {
        if (closed || app) return;
        if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; }
        showLoading(win.title + ' · ' + text);
      })
        .then((value) => {
          if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; }
          if (value.build !== win.build) throw Error('This window needs its original build.');
          app = value;
          sync();
        })
        .catch((e) => {
          if (loadingTimer) { clearTimeout(loadingTimer); loadingTimer = null; }
          if (closed) return;
          body.textContent = e.message;
          const retry = document.createElement('button');
          retry.textContent = 'Retry';
          retry.onclick = () => { loading = false; sync(); };
          body.append(retry);
        });
    }
    sync();
    async function reconcile(/** @type {DeviceCopy} */ recovered) {
      wanted = true;
      try {
        sync();
        for (let tries = 80; tries && !closed && !(controller && app); tries--) await new Promise(resolve => setTimeout(resolve, 250));
        if (!controller?.mergeRecovery || !app || closed) throw Error('The original shared app did not open. The recovered copy is still available in Apps.');
        return await controller.mergeRecovery(recovered);
      } finally { wanted = false; }
    }
    reconcilers.set(win.id,reconcile);
    return {
      update(/** @type {GuiWindow} */ w) {
        latest = w;
        sync();
        controller?.seatsChanged?.();
        // Write access can arrive with the board open (an admitted visitor): it sits as an opener does
        if (couldWrite !== null) ensureTurnSeat();
      },
      visibility(/** @type {boolean} */ visible) {
        if (shown === visible) return;
        shown = visible;
        followKernel(kernelStatusPid);
        if (simulation) simulation.visibility?.(visible);
        else if (visible) sync();
      },
      // No view has one today, so a caller hears nothing rather than a TypeError
      machinePoint: () => controller?.machinePoint?.(),
      // A cell link: the app as it is mounted now (a restore remounts it), or false
      reveal(/** @type {number | string} */ cell) {
        if (controller?.reveal) return controller.reveal(cell);
        if (closed) return Promise.resolve(false);
        wantCell?.resolve(false);
        return new Promise(resolve => { wantCell = { cell, resolve }; });
      },
      flush: (/** @type {{ requireSaved?: boolean } | undefined} */ options) => controller?.flush?.(options) || Promise.resolve(),
      destroy() {
        lifetime.abort();
        closed = true;
        clearTimeout(retryTimer);
        clearTimeout(seatRetry);
        pendingSaves.clear();
        supersededIds.clear();
        kernelStatusUnsub?.();
        kernelStatusUnsub = null;
        kernelStatusPid = null;
        if (reconcilers.get(win.id) === reconcile) reconcilers.delete(win.id);
        controller?.destroy();
      },
    };
  }
  return { launch, mount, reconcileRecovery(/** @type {DeviceCopy} */ recovered) {
    const target = reconcilers.get(recovered.recovery?.window ?? '');
    if (!target) throw Error('The original shared window is unavailable. The recovered copy is still available in Apps.');
    return target(recovered);
  } };
}

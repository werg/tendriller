import { guiCheckpointFormat, guiRecoveryBasis, reconcileGuiCheckpoint, type Reconciled, type RecoveredWindow } from '@tendriller/kit/helpers/gui-reconcile';
import { operation } from '@tendriller/kit/helpers/operation';
import { rebasePlan } from '@tendriller/kit/helpers/interaction';
import type { createOsBridge } from '@tendriller/core/os-bridge';
import type { BrowserPageSession } from '@tendriller/core/browser-owner';
import { intervening } from './rebase.ts';
import { replayAtHead } from './gui-replay.ts';
import { readStep, type StepSession } from './step-program.ts';
import { mountPackage, type PackageWindow } from './package-view.ts';
import { mountSimulation, type SimApp } from './simulation-view.ts';
import { builtin } from './app-frame.ts';
import type { FrameCallbacks } from './app-frame.ts';
import { builtinIsReady, type BuiltinApp } from './app-assets.ts';
import { record, readPoint, writePoint, type PointOperation, type PointSession, type SharedPoint } from './shared-points.ts';
import { mountLocalApp, type TimelineSaves, type TimelineWindow } from './app-timeline.ts';
import { frameSeats } from './turn-seats.ts';
import { seatClaimRetryMs, turnSeatClaim, type Places } from './sim-lobby.ts';
import { keyName } from './trust-ui.ts';
import { appSaves, encode, type SaveAction, type SaveBranch, type SaveEntry } from './app-saves.ts';
import type { DesktopWindow } from './desktop-store.ts';
import type { SimWindow } from './sim-tape.ts';

export type { DesktopWindow, BuiltinApp, SaveAction, SaveEntry, SharedPoint };
/** A shared window's checkpoints as `record` reads them off a gui window, which has its app and build. */
export type WindowBranch = ReturnType<typeof record> & { app: string; build: string };
/** A save this device keeps. */
export type DeviceCopy = SaveBranch;
/** A shared app window: the `wm` topic opens it with its app, build and points. */
export type GuiWindow = DesktopWindow & { appName: string; build: string; points: SharedPoint[] };
export type Packed = Awaited<ReturnType<typeof encode>>;
export type Seat = Places[number];
/** What the window's status line shows (null: nothing). */
export type SetStatus = (state: { phase: string; text: string } | null) => unknown;
/** What a new window opens with: a tour, or a saved state to start from. */
export interface Opening {
  tour?: unknown;
  seed?: unknown;
}
/** A save this tab submitted that canonical order may still refuse. */
export interface PendingSave {
  op: PointOperation & { inspect?: () => Promise<{ materialized?: { outcome?: string; conflictRecorded?: unknown } | null }> };
  point: SharedPoint;
  branch: WindowBranch;
  bytes: Uint8Array;
  label: string;
  parent: string | null | undefined;
  route: string;
  action: SaveAction;
  format: string | null | undefined;
  marked: Promise<DeviceCopy | null>;
  inspectRetries?: number;
}
/** An edit kept on this device after the shared checkpoint moved on. */
export interface Recovery {
  record: DeviceCopy;
  text: string;
  phase: string;
  open: () => unknown;
}
/** An error as a refused save carries it. */
export type Refusal = Error & { code?: string; rejected?: boolean };
/** What a save answers: the branch, or the branch with what to reopen. */
export type SaveResult = Awaited<ReturnType<TimelineSaves['save']>>;

/**
 * What shows in the window: the app's frame (app-timeline.mjs), a package or a simulation. Only an
 * app's frame has all of it; a member a caller may lack is called with `?.`.
 */
export interface Controller {
  destroy: () => void;
  flush: (options?: { requireSaved?: boolean }) => Promise<unknown>;
  update?: (w: DesktopWindow) => unknown;
  visibility?: (visible: boolean) => unknown;
  /** Passed on to the desktop unread. */
  machinePoint?: () => unknown;
  render?: () => unknown;
  seatsChanged?: () => unknown;
  settling?: () => unknown;
  reveal?: (cell: number | string) => Promise<unknown>;
  kernelStatus?: (status: unknown) => unknown;
  applySave?: (result: { saved: SaveBranch; reopen: Uint8Array; notice: string }) => Promise<unknown>;
  mergeRecovery?: (recovered: DeviceCopy) => Promise<unknown>;
  /** An app's frame has it: only an app merges. */
  validateCheckpoint: (bytes: Uint8Array, route: string, observed?: string) => Promise<string | undefined>;
  /** An app's frame has it: only an app is advanced. */
  advance: (next: WindowBranch) => Promise<boolean | 'later' | null>;
}

// A format that keeps both versions where two edits changed the same place (a
// notebook cell) says so, rather than calling the edits independent.
const mergedNotice = (merged: { decision?: string }) => merged.decision === 'kept'
  ? 'Edits merged · where both changed the same place, both versions are kept.' : 'Independent edits merged.';

export interface SharedGuiOptions {
  os: ReturnType<typeof createOsBridge>;
  session: BrowserPageSession;
  tabId: string;
  canWrite: () => boolean;
  refresh: () => Promise<unknown>;
  setSeat: (claim: { id: string; client: string; join: boolean; slot?: number; epoch?: number }) => unknown;
  open: (args: { kind: 'gui'; id: string; appName: string; build: string; title: string; source?: unknown; recording?: unknown }) => unknown;
  focus: (win: DesktopWindow) => unknown;
  page: string;
  resumeRecovery: (record: DeviceCopy) => unknown;
  processStorage?: { viewId?: string; storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>; persistent?: boolean } | null;
  allowOrdered?: () => unknown;
  previewUntilDone?: () => boolean;
  loadApp?: (id: string, report: (text: string) => unknown) => Promise<BuiltinApp>;
  mountTimeline?: typeof mountLocalApp;
  kernelFor?: ((win: DesktopWindow, mode: 'shared') => FrameCallbacks['kernel']) | null;
  subscribeKernelStatus?: ((mode: 'shared', which: { pid: string | null; winId: string }, listener: (status: unknown) => unknown) => (() => void) | null | undefined) | null;
  windowOf?: (id: string) => DesktopWindow | null | undefined;
  pictures?: boolean;
  contentVisibility?: string | null;
  activity?: {
    start: (label: string, options: { detail: string }) => { update: (detail: string) => unknown; done: () => unknown };
    track: <T>(label: string, run: (report: (detail: string) => unknown) => T, options: { detail: string }) => T;
  } | null;
}

// The WM orders edits. Small checkpoints and their parent check are one log
// operation. Larger immutable data is staged before the head becomes visible.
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
  allowOrdered = () => false,
  previewUntilDone = () => false,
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
}: SharedGuiOptions) {
  const openings = new Map<string, Opening>();
  const reconcilers = new Map<string, (recovered: DeviceCopy) => Promise<unknown>>();
  const authored = new Set<string>();
  const deviceSaves = appSaves(page);

  /** Open a new shared window of `app`; resolves to its id. */
  async function launch(
    app: { id: string; build: string; title: string },
    tour?: unknown,
    source?: unknown,
    { seed = null, recording = null }: { seed?: unknown; recording?: unknown } = {},
  ) {
    const id = 'gui-' + crypto.randomUUID();
    openings.set(id, { tour, seed });
    try {
      await open({
        kind: 'gui',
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

  function mount(
    body: HTMLElement,
    win: DesktopWindow,
    status: SetStatus,
    /** The History bar's fork button (null: none). */
    setFork: (action: Parameters<NonNullable<TimelineWindow['setFork']>>[0] | null) => unknown = () => {},
    { visible = true, demand = null, link = null }: {
      visible?: boolean;
      demand?: TimelineWindow['demand'];
      link?: TimelineWindow['link'] | null;
    } = {},
  ) {
    // A window keeps the sharing mode it opened with. Simulations, packages
    // and turn-based games have their own operation boundaries.
    const previewMode = !win.pkg && !win.sim && !win.seats && previewUntilDone();
    /** The unshared edit of a previewing window. */
    let draft: { id: string; copy: DeviceCopy } | null = null;
    /** A cell link that came before the app mounted. */
    let wantCell: { cell: number | string; resolve: (value: unknown) => void } | null = null;
    const lifetime = new AbortController();
    let simulation: ReturnType<typeof mountSimulation> | undefined;
    let controller: Controller | undefined;
    let app: BuiltinApp | undefined;
    /** The checkpoint the window shows. */
    let applied: string | null | undefined;
    let awaitingBase: string | null | undefined;
    let recovery: Recovery | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let advancing = false,
      latest = win as GuiWindow,
      closed = false,
      writing = false,
      error: boolean | null = false,
      hold = false,
      // Lazy by default: off stage, the window neither replays nor reloads; it catches up when shown.
      shown = visible,
      // A merge of a recovered edit needs the app open, on stage or not
      wanted = false;
    // White and Black (Chess): a writer takes a free side by itself when the board opens, or when it
    // gains write access with the board open; never after it left its side, and never later for
    // someone who already watched with write access (sim-lobby `turnSeatClaim`)
    let couldWrite: boolean | null = null, explicitlyLeftSeat = false, seatTries = 0;
    let seatRetry: ReturnType<typeof setTimeout> | undefined;
    function ensureTurnSeat() {
      if (closed || !latest.seats || latest.sim) return;
      const can = canWrite();
      const claim = turnSeatClaim({
        seats: latest.seats,
        me: (session.identity as { id?: string; publicKey?: string } | undefined)?.id ?? session.identity?.publicKey,
        canWrite: can,
        could: couldWrite,
        stopped: explicitlyLeftSeat,
      });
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
    const points = session as unknown as PointSession;
    openings.delete(win.id);
    const pendingSaves = new Map<string, PendingSave>();
    const supersededIds = new Set<string>();
    function markSuperseded(pointId: string) {
      pendingSaves.delete(pointId);
      supersededIds.add(pointId);
      if (supersededIds.size > 64) {
        const oldest = supersededIds.values().next().value;
        if (oldest !== undefined) supersededIds.delete(oldest);
      }
    }
    // A shared save shows at once; its device copy stays until the save settles, marked with the
    // save's operation so Resume leaves it out. Accepted: drop the copy. Refused later: an ordinary
    // rejection, and the copy is offered back (Apps -> Resume). If canonical log order already
    // superseded the save before finality, `reconcileSuperseded` has already auto-merged or offered it.
    async function settledHeld(held: DeviceCopy, final: unknown, pointId: string | null = null) {
      if (pointId) pendingSaves.delete(pointId);
      if (pointId && supersededIds.delete(pointId)) {
        await deviceSaves.remove(held).catch(() => {});
        return;
      }
      if ((final as { outcome?: string } | null | undefined)?.outcome === 'accepted') { await deviceSaves.remove(held).catch(() => {}); return; }
      const offered = await deviceSaves.pending(held, null).catch(() => null) as DeviceCopy | null;
      if (closed || !offered) return;
      recovery = {
        record: offered,
        text: 'The shared checkpoint changed. Your edit is saved on this device.',
        phase: 'conflict',
        open: () => resumeRecovery(offered),
      };
      error = true;
      status({ phase: 'conflict', text: 'Edit kept in Apps → Resume' });
      controller?.render?.();
    }
    // A reload drops the settlement listeners. The signed operations persist, so the copies of this
    // window's unsettled saves find theirs again.
    void deviceSaves.list().then(records => Promise.all(records
      .filter(copy => copy.recovery?.window === win.id && copy.recovery.pending)
      .map(async copy => {
        const operation = await session.operations?.get((copy.recovery as { pending: string }).pending);
        if (operation && !closed) await operation.finalized().then(final => settledHeld(copy, final));
      }))).catch(() => {});
    function recoverDraft(copy: DeviceCopy, message: string) {
      draft = null;
      recovery = {
        record: copy,
        text: message + ' Your edit is saved on this device.',
        phase: 'conflict',
        open: () => resumeRecovery(copy),
      };
      error = true;
      status({ phase: 'conflict', text: 'Edit kept in Apps → Resume' });
    }
    const winLabel = () => app?.title || latest?.title || win.appName || 'App';
    const trackGui = (detail: string, fn: (report: (detail: string) => unknown) => Promise<Uint8Array>) => (activity ? activity.track(winLabel(), fn, { detail }) : fn(() => {}));
    const saves = {
      async verdict() {}, // Verification is independent on each replica.
      load: (branch: { id: string; build?: string }, point: SharedPoint) => trackGui('Loading checkpoint…', () =>
        (win.pkg
          ? readStep(session as unknown as StepSession & { identity: { publicKey: string } }, branch, point as SharedPoint & { digest: string })
          : readPoint(win.build, branch, point, points))),
      async save(
        branch: WindowBranch,
        bytes: Uint8Array,
        label: string,
        parent: string | null | undefined,
        route: string,
        action: SaveAction,
        inverse = false,
        { preview = null, stage = false, done = false, beforeRecovery }: {
          preview?: object | null;
          stage?: boolean;
          done?: boolean;
          beforeRecovery?: () => Promise<{ bytes: Uint8Array; label: string; action?: SaveAction } | null | undefined>;
        } = {},
      ): Promise<SaveResult> {
        const saveActivity = (!stage && activity) ? activity.start(winLabel(), { detail: inverse ? 'Undoing edit…' : 'Saving…' }) : null;
        writing = true;
        hold = false;
        if (!stage) status({ phase: 'provisional', text: 'Sharing…' });
        const term = latest.epoch;
        // Reuse a single recovery branch and its still-unsent operation ID
        // through all local steps. A retry after submission gets a separate copy.
        const prior = stage || done ? draft : null;
        const id = prior ? prior.id : crypto.randomUUID();
        let held: DeviceCopy | null | undefined;
        let heldPromise: Promise<DeviceCopy> | null = null;
        let captured: Packed | undefined;
        let failure: Refusal | null | undefined;
        let format: string | null | undefined;
        let submittedOp: PendingSave['op'] | null = null;
        const recoverable = Boolean(app && app.runtime !== 'fixed' && !win.pkg);
        const savePoint = (
          record: WindowBranch,
          payload: Uint8Array,
          title: string,
          ancestor: string | null | undefined,
          proposal: SaveAction,
          pointId: string,
          packed: Packed | undefined = undefined,
        ) => writePoint({
          session: points, win, branch: record, bytes: payload, label: title, parent: ancestor,
          route, action: proposal, tabId, term, closed: () => closed, id: pointId, packed, preview: pictures ? preview : null,
          visibility: contentVisibility,
          onSubmitted: (op: PendingSave['op']) => { submittedOp = op; },
          onSettled: recoverable ? final => void marked.then(copy => copy && settledHeld(copy, final, pointId)) : null,
        });
        // The copy names the shared save once the session folds it, until that save settles.
        // IndexedDB persistence runs in parallel with submission so normal edits never wait on disk.
        let markCopy!: (copy: DeviceCopy | null | undefined) => void;
        const marked = new Promise<DeviceCopy | null>(resolve => { markCopy = copy => resolve(copy ?? null); });
        async function accepted(
          record: WindowBranch,
          point: SharedPoint | null | undefined,
          pendingMeta: Pick<PendingSave, 'bytes' | 'label' | 'parent' | 'route' | 'action' | 'format'> | null = null,
        ) {
          if (heldPromise || held) {
            const copyReady = held ? Promise.resolve(held) : (heldPromise as Promise<DeviceCopy>).catch(() => null);
            void copyReady.then(copy => {
              if (!copy) return null;
              // Nothing new was written: the device copy has nothing left to cover
              if (!point) return deviceSaves.remove(copy).then(() => null, () => null);
              return deviceSaves.pending(copy, 'gui.' + point.id).then(next => (next ?? copy) as DeviceCopy, () => copy);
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
          return { ...record, head: point.id, entries: [...record.entries.slice(-47), point] };
        }
        function keepCopy(
          bytes: Uint8Array,
          label: string,
          action: SaveAction,
          captured: Packed,
          format: string | null | undefined,
          head: string | null | undefined,
          taskId: string,
        ) {
          const key = 'gui:' + win.id;
          const task = operation({
            id: 'gui.' + taskId,
            scope: page,
            basis: { build: win.build, point: parent ?? null },
            intent: { checkpoint: captured.digest, route, label },
            reads: { [key]: parent ?? null },
            writes: [key],
          });
          const known = app as BuiltinApp;
          return deviceSaves.save(
            {
              id: 'recovery-' + id,
              head,
              app: known.id,
              build: known.build,
              title: known.title + ' · recovered edit',
              entries: [],
              recovery: { task, window: win.id, format },
            },
            bytes,
            label,
            parent,
            route,
            { ...action, kind: 'snapshot', verdict: 'saved', command: null },
            false,
            { packed: captured },
          ) as Promise<DeviceCopy>;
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
            if (format) action = { ...action, reconcile: format };
            heldPromise = keepCopy(bytes, label, action, packed, format, prior?.copy.head, id);
            if (stage) held = await heldPromise;
            else heldPromise.catch(() => {});
          }
          if (stage) {
            draft = { id, copy: held as DeviceCopy };
            return { staged: true };
          }
          if (done) draft = null;
          if (!canWrite()) throw Error('Shared writing is unavailable.');
          if (recoverable && ((parent ?? null) !== branch.head || (done && (latest.points.at(-1)?.id ?? null) !== branch.head)))
            throw Object.assign(Error('The edit was made at an earlier checkpoint.'), { code: 'wm:gui_stale', rejected: true });
          const point = await savePoint(branch, bytes, label, parent, action, id, packed);
          const saved = await accepted(branch, point, { bytes, label, parent, route, action, format });
          return inverse ? { saved, reopen: bytes, notice: 'Your edit was undone.' } : saved;
        } catch (cause) {
          failure = cause as Refusal;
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
          let newer: { bytes: Uint8Array; label: string; action?: SaveAction; format: string | null | undefined } | null = null;
          if (beforeRecovery && !closed) {
            try {
              const typed = await beforeRecovery() ?? null;
              if (typed) {
                const format = guiCheckpointFormat(typed.bytes);
                newer = { ...typed, format };
                held = await keepCopy(
                  typed.bytes,
                  typed.label,
                  { observed: typed.action?.observed, scope: typed.action?.scope, summary: typed.label } as SaveAction,
                  await encode(typed.bytes),
                  format,
                  held.head,
                  crypto.randomUUID(),
                );
              }
            } catch (reason) {
              hold = true;
              throw reason;
            }
          }
          const mine = newer
            ? { bytes: newer.bytes, label: newer.label, scope: newer.action?.scope ?? action.scope, format: newer.format }
            : { bytes, label, scope: action.scope, format };
          const current = record(latest) as WindowBranch;
          const base = branch.entries.find(point => point.id === parent && point.path === route);
          const head = current.entries.at(-1);
          const path = intervening(current.entries, parent);
          const ordered = allowOrdered() && path && parent === branch.head &&
            path.every(p => p.path === route) && latest.build === win.build && latest.epoch === term;
          // Strict mode replays the input at the head only when the app's
          // commutation profile says it commutes with every intervening input.
          // The profile skips holding it for review, never a check: the copy
          // must still restore and resave, and the WM admits it as any save.
          // A newer snapshot holds later input than this save's one command: only its format merges.
          const commutes = !newer && !ordered && path && parent === branch.head && path.every(p => p.path === route) &&
            latest.build === win.build && latest.epoch === term && action.kind === 'input' && action.command &&
            rebasePlan(
              app?.profile as unknown as Parameters<typeof rebasePlan>[0],
              app?.build as string,
              path.map(p => p.action?.command),
              action.command,
            ).decision === 'skip';
          const replay = !newer && (ordered || commutes) && action.kind === 'input' && action.command;
          if (!done && !inverse && refused.rejected && refused.code === 'wm:gui_stale' && canWrite() && !closed &&
              (mine.format || replay) && base && head?.path === route && head.id !== base.id) {
            try {
              saveActivity?.update('Merging concurrent edit…');
              const theirs = await saves.load(current, head);
              const shownApp = app as BuiltinApp, frame = controller as Controller;
              const merged = (replay
                ? await replayAtHead(
                  shownApp,
                  body.querySelector('.local-viewport') as HTMLElement,
                  head,
                  theirs,
                  action,
                  AbortSignal.any([lifetime.signal, AbortSignal.timeout(60000)]),
                )
                : await reconcileGuiCheckpoint(await saves.load(branch, base), mine.bytes, theirs, { ordered: !!ordered })) as Reconciled & { observed?: string };
              if (merged.bytes) {
                const observed = await frame.validateCheckpoint(merged.bytes, route, replay ? merged.observed : undefined);
                if (replay && observed !== merged.observed) throw Error('The replay changed on restore.');
                if (closed || !canWrite() || (ordered && !allowOrdered()) || latest.points.at(-1)?.id !== head.id)
                  throw Error('Shared window changed again.');
                const summary = (ordered ? 'Applied in order · ' : 'Merged · ') + mine.label;
                const proposal = (replay
                  ? { ...action, observed, summary, basis: base.id, verdict: 'pending' }
                  : { kind: 'merge', summary, scope: mine.scope, verdict: 'saved', basis: base.id, reconcile: mine.format, observed }) as SaveAction;
                const mergeId = crypto.randomUUID();
                const point = await savePoint(current, merged.bytes, summary, head.id, proposal, mergeId);
                const saved = await accepted(current, point, { bytes: merged.bytes, label: summary, parent: head.id, route, action: proposal, format: mine.format });
                if (!point) applied = head.id;
                failure = null;
                return { saved, reopen: merged.bytes, notice: ordered ? 'High trust · Applied to the latest checkpoint.' : mergedNotice(merged) };
              }
              failure = Error('Concurrent edit · ' + merged.conflicts.slice(0, 2).join(', '));
            } catch (reason) { failure = reason as Refusal; }
          }
          const text = failure === cause && newer ? 'Could not share the queued edits.' :
            (failure as Refusal).code === 'wm:gui_stale' ? 'The shared checkpoint changed.' : (failure as Refusal).message;
          recoverDraft(held, text);
          throw Error((recovery as Recovery).text);
        } finally {
          saveActivity?.done();
          writing = false;
          status(draft && !hold ? { phase: 'provisional', text: 'Local preview · Done to share' } : recovery && failure ? { phase: recovery.phase, text: 'Edit kept in Apps → Resume' } : hold ?
            { phase: 'conflict', text: 'Recovery storage unavailable · edit still open' } : null);
          setTimeout(sync, 0);
        }
      },
      undoTarget(branch: WindowBranch) {
        if (!app) return null;
        const own = branch.entries.filter(point => point.tabId === tabId && authored.has(point.id));
        const undone = new Set(own.map(point => point.action?.undoOf).filter(Boolean));
        return own.findLast(point => point.parent && point.action?.reconcile && !point.action.undoOf && !undone.has(point.id) &&
          branch.entries.some(parent => parent.id === point.parent));
      },
      async undo(branch: WindowBranch) {
        const point = saves.undoTarget(branch);
        const base = branch.entries.find(entry => entry.id === point?.parent);
        const head = branch.entries.at(-1);
        if (!base || !head || !point || point.path !== head.path || point.path !== base.path)
          throw Error('There is no retained edit from this tab to undo.');
        const [after, before, current] = await Promise.all([point, base, head].map(entry => saves.load(branch, entry)));
        if (!after || !before || !current) throw Error('Undo could not load retained checkpoints.');
        const inverse = await reconcileGuiCheckpoint(after, before, current);
        // An undo that would keep a second version beside a newer edit changes that edit too.
        if (!inverse.bytes || inverse.decision === 'kept')
          throw Error('Undo would change a newer edit · ' + (inverse.conflicts?.slice(0, 2).join(', ') || 'it changed the same place'));
        const observed = await (controller as Controller).validateCheckpoint(inverse.bytes, head.path);
        const summary = 'Undo my edit · ' + point.label;
        return saves.save(branch, inverse.bytes, summary, head.id, head.path, {
          kind: 'undo',
          summary,
          scope: (point.action as SaveAction).scope,
          verdict: 'saved',
          undoOf: point.id,
          observed,
        }, true);
      },
      async mergeRecovered(recovered: DeviceCopy) {
        if (!canWrite()) throw Error('Shared writing is unavailable.');
        await refresh();
        const current = record(latest) as WindowBranch;
        // `keepCopy` wrote the task's basis and route, which the operation types leave open
        const { base, head, mine } = guiRecoveryBasis(recovered as unknown as RecoveredWindow<SaveEntry>, current, page);
        const [before, myBytes, theirs] = await Promise.all([
          saves.load(current, base),
          deviceSaves.load(recovered, mine, app as BuiltinApp),
          saves.load(current, head),
        ]);
        const merged = await reconcileGuiCheckpoint(before, myBytes, theirs);
        if (!merged.bytes) throw Error('Recovered edit conflicts · ' + merged.conflicts.slice(0, 2).join(', '));
        const observed = await (controller as Controller).validateCheckpoint(merged.bytes, head.path);
        const summary = 'Merged recovered edit · ' + mine.label;
        const saved = await saves.save(current, merged.bytes, summary, head.id, head.path, {
          kind: 'merge',
          summary,
          scope: mine.action?.scope ?? 'Recovered checkpoint',
          verdict: 'saved',
          basis: base.id,
          observed,
        });
        return { saved: saved.saved ?? saved, reopen: saved.reopen ?? merged.bytes, notice: 'Recovered edit merged.' };
      },
    };
    let waitingForStart: boolean | undefined;
    let loading = false;
    let kernelStatusUnsub: (() => void) | null | undefined = null, kernelStatusPid: string | null = null;
    function followKernel(pid: unknown = kernelStatusPid) {
      if (closed || !app?.kernel || typeof subscribeKernelStatus !== 'function') return;
      const nextPid = typeof pid === 'string' && pid ? pid : null;
      if (nextPid === kernelStatusPid && Boolean(kernelStatusUnsub) === Boolean(shown)) return;
      kernelStatusUnsub?.();
      kernelStatusPid = nextPid;
      kernelStatusUnsub = shown
        ? subscribeKernelStatus('shared', { pid: nextPid, winId: win.id }, status => controller?.kernelStatus?.(status))
        : null;
    }
    function findSupersededSave(head: string | null): [string, PendingSave] | null {
      if (!pendingSaves.size || !head) return null;
      for (const [pointId, entry] of pendingSaves) {
        if (latest.points.some(p => p.id === pointId)) continue;
        if (head !== entry.parent && (!entry.parent || latest.points.some(p => p.id === entry.parent))) {
          return [pointId, entry];
        }
      }
      return null;
    }
    // When two peers save concurrently on the same base checkpoint, both initially fold as
    // provisional `accepted` locally; milliseconds later canonical order rejects the second peer's
    // save (`wm:gui_stale`). Reconcile it immediately via 3-way merge (or surface recovery UI)
    // instead of waiting minutes for finality or silently discarding the edit.
    async function reconcileSuperseded(pointId: string, entry: PendingSave) {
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
          const current = record(latest) as WindowBranch;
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
                const proposal: SaveAction = {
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
                    saved: (res.saved ?? res) as SaveBranch,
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
              conflictMsg = (reason as Error | null | undefined)?.message || conflictMsg;
            }
          }
        }
        const copy = await entry.marked.catch(() => null);
        const offered = (copy ? await deviceSaves.pending(copy, null).catch(() => copy) : null) as DeviceCopy | null | undefined;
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
          const sim = latest.sim as { sealed?: number; start?: number; segment?: number } | null | undefined;
          if (!sim || !canWrite()) { setFork(null); return; }
          const seg = Math.max(1, Number(sim.segment ?? 1));
          const tick = Math.max(Number(sim.sealed ?? 0), Number(sim.start ?? 0)) * seg;
          setFork({
            label: '⑂ Fork live',
            title: 'Fork this live simulation side-by-side at its latest sealed state — diverge independently',
            enabled: canWrite(),
            highlight: true,
            run: () => launch(app as BuiltinApp, null, { id: latest.id, tick }),
          });
        };
        if (!simulation) {
          // Take over: a new shared window continues the match from a sealed tick
          const running = app;
          const fork = (tick: number) => launch(running, null, { id: latest.id, tick });
          updateSimFork();
          simulation = mountSimulation(body, {
            app: running as unknown as SimApp,
            win: latest as unknown as SimWindow,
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
          controller = simulation as unknown as Controller;
        } else {
          updateSimFork();
          simulation.update(latest as unknown as SimWindow);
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
        (controller as Controller).flush({ requireSaved: true }).then(() => {
          if (!closed && draft && (latest.points.at(-1)?.id ?? null) !== applied)
            recoverDraft(draft.copy, 'Someone else saved a newer version.');
        }, () => {
          hold = true;
          status({ phase: 'conflict', text: 'Recovery storage unavailable · edit still open' });
        }).finally(() => { advancing = false; sync(); });
        return;
      }
      if (!controller || !head || error) return restore();
      if (head === applied) return;
      const replica = controller;
      advancing = true;
      replica.advance(record(latest) as WindowBranch).catch(() => false).then((ok) => {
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
      retryTimer = setTimeout(sync, 180);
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
      const branch = record(latest) as WindowBranch;
      const shownApp = app;
      const fork = (r: SaveBranch, i: number) => {
        const entry = r.entries[i];
        if (!entry) return Promise.resolve();
        return launch(shownApp, null, { id: r.id, point: entry.id }).catch((e) =>
          status({ phase: 'conflict', text: e.message })
        );
      };
      controller = mountTimeline(
        body,
        {
          app,
          branch,
          refresh() {},
          fork,
          setFork,
          // The timeline hands back the branches this window gave it, which have their app and build
          saves: saves as unknown as TimelineSaves,
          shared: true,
          canWrite,
          previewUntilDone: previewMode,
          recovery: () => recovery,
          demand,
          link: link ?? undefined,
          // History and Undo my edit go in this window's ⋯ menu (window-menu.mjs)
          windowId: latest.id,
          tour: !head && opening?.tour,
          seed: !head && opening?.seed,
          // White and Black in a turn-based window (Chess): auto-claimed seamlessly for writers, still switchable
          ...(latest.seats && !latest.sim && {
            seats: () => frameSeats(latest.seats, session.identity?.publicKey, keyName),
            takeSeat: (slot: number, join: boolean) => {
              if (!join) explicitlyLeftSeat = true;
              else explicitlyLeftSeat = false;
              return setSeat({ id: latest.id, slot, client: tabId, join, epoch: latest.epoch });
            },
          }),
          // A notebook runs its cells in the window's shared kernel process (notebook-host.mjs).
          kernel: app.kernel && kernelFor ? kernelFor(latest, 'shared') : undefined,
          onKernelPid: app.kernel && typeof subscribeKernelStatus === 'function' ? followKernel : undefined,
        },
        () => focus(latest),
      );
      if (wantCell) {
        const want = wantCell;
        wantCell = null;
        void (controller as Required<Controller>).reveal(want.cell).then(want.resolve);
      }
      followKernel(kernelStatusPid);
      if (error) {
        status({ phase: (recovery as Recovery).phase, text: 'Edit kept in Apps → Resume' });
        error = null;
      }
      ensureTurnSeat();
    }
    if (win.pkg) {
      const packaged = latest as PackageWindow;
      const view = mountPackage(body, {
        processStorage,
        allowOrdered,
        win: packaged,
        session: session as unknown as StepSession & { identity: { publicKey: string } },
        os,
        tabId,
        canWrite,
        record,
        saves,
        opening,
        visible: shown,
        fork: (source) => launch({ id: packaged.appName ?? '', build: packaged.build, title: packaged.pkg.title }, false, source),
      });
      controller = view as unknown as Controller;
      const mountedPackage = controller;
      return {
        update(w: GuiWindow) {
          latest = w;
          view.update(w as PackageWindow);
        },
        visibility: (visible: boolean) => mountedPackage.visibility?.(visible),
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
      const appName = win.appName as string;
      let loadingTimer: ReturnType<typeof setTimeout> | null = null;
      const showLoading = (text: string) => {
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
    async function reconcile(recovered: DeviceCopy) {
      wanted = true;
      try {
        sync();
        for (let tries = 80; tries && !closed && !(controller && app); tries--) await new Promise(resolve => setTimeout(resolve, 250));
        if (!controller?.mergeRecovery || !app || closed) throw Error('The original shared app did not open. The recovered copy is still available in Apps.');
        return await controller.mergeRecovery(recovered);
      } finally { wanted = false; }
    }
    reconcilers.set(win.id, reconcile);
    return {
      update(w: GuiWindow) {
        latest = w;
        sync();
        controller?.seatsChanged?.();
        // Write access can arrive with the board open (an admitted visitor): it sits as an opener does
        if (couldWrite !== null) ensureTurnSeat();
      },
      visibility(visible: boolean) {
        if (shown === visible) return;
        shown = visible;
        followKernel(kernelStatusPid);
        if (simulation) simulation.visibility?.(visible);
        else if (visible) sync();
      },
      // No view has one today, so a caller hears nothing rather than a TypeError
      machinePoint: () => controller?.machinePoint?.(),
      // A cell link: the app as it is mounted now (a restore remounts it), or false
      reveal(cell: number | string) {
        if (controller?.reveal) return controller.reveal(cell);
        if (closed) return Promise.resolve(false);
        wantCell?.resolve(false);
        return new Promise(resolve => { wantCell = { cell, resolve }; });
      },
      flush: (options?: { requireSaved?: boolean }) => controller?.flush?.(options) || Promise.resolve(),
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
  return {
    launch,
    mount,
    reconcileRecovery(recovered: DeviceCopy) {
      const target = reconcilers.get(recovered.recovery?.window ?? '');
      if (!target) throw Error('The original shared window is unavailable. The recovered copy is still available in Apps.');
      return target(recovered);
    },
  };
}

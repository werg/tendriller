import { intervening } from './rebase.mjs';
import { replayAtHead } from './gui-replay.mjs';
import {readStep} from './step-program.mjs';
import { mountPackage } from './package-view.mjs';
import { mountSimulation } from './simulation-view.mjs';
import { builtin } from './app-frame.mjs';
import { record, readPoint, writePoint } from './shared-points.mjs';
import { mountLocalApp } from './app-timeline.mjs';
import { frameSeats } from './turn-seats.mjs';
import { seatClaimRetryMs, turnSeatClaim } from './sim-lobby.mjs';
import { keyName } from './trust-ui.mjs';
import { appSaves, encode } from './app-saves.mjs';
import { guiCheckpointFormat, guiRecoveryBasis, reconcileGuiCheckpoint } from '@tendriller/kit/helpers/gui-reconcile';
import { operation } from '@tendriller/kit/helpers/operation';
import { rebasePlan } from '@tendriller/kit/helpers/interaction';

// A format that keeps both versions where two edits changed the same place (a
// notebook cell) says so, rather than calling the edits independent.
const mergedNotice = merged => merged.decision === 'kept'
  ? 'Edits merged · where both changed the same place, both versions are kept.' : 'Independent edits merged.';

// The WM orders edits. Small checkpoints and their parent check are one log
// operation. Larger immutable data is staged before the head becomes visible.
/**
 * @param {{ os?: any, session?: any, tabId?: any, canWrite?: any, refresh?: any, setSeat?: any, open?: any, focus?: any, page?: any, resumeRecovery?: any, processStorage?: any, allowOrdered?: (...args: any[]) => any, previewUntilDone?: (...args: any[]) => any, loadApp?: any, mountTimeline?: any, kernelFor?: any, subscribeKernelStatus?: any, windowOf?: (id: string) => any, pictures?: boolean, contentVisibility?: any, activity?: any }} options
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
  const openings = new Map();
  const reconcilers = new Map();
  const authored = new Set();
  const deviceSaves = appSaves(page);

  async function launch(app, tour, source, { seed = null, recording = null } = {}) {
    const id = 'gui-' + crypto.randomUUID();
    openings.set(id, { tour, seed });
    try {
      await open({
        kind: 'gui',
        id,
        appName: app.id,
        build: app.build,
        title: app.title + (source ? ' · fork' : recording ? ' · from a recording' : ''),
        ...(source && { source }),
        // A recording's match taken over (sim-tape.mjs adoptRecording)
        ...(recording && { recording }),
      });
      return id;
    } catch (error) {
      openings.delete(id);
      throw error;
    }
  }
  /**
   * @param {any} body
   * @param {any} win
   * @param {any} status
   * @param {(...args: any[]) => any} [setFork]
   * @param {{ visible?: boolean, demand?: any, link?: any }} [options]
   */
  function mount(body, win, status, setFork = () => {}, { visible = true, demand = null, link = null } = {}) {
    // A window keeps the sharing mode it opened with. Simulations, packages
    // and turn-based games have their own operation boundaries.
    const previewMode = !win.pkg && !win.sim && !win.seats && previewUntilDone();
    let draft = null;
    let wantCell = null; // a cell link that came before the app mounted
    const lifetime=new AbortController();
    let simulation,
      advancing = false,
      latest = win,
      controller,
      app,
      closed = false,
      writing = false,
      applied,
      awaitingBase,
      error,
      hold = false,
      recovery,
      retryTimer,
      // Lazy by default: off stage, the window neither replays nor reloads; it catches up when shown.
      shown = visible,
      // A merge of a recovered edit needs the app open, on stage or not
      wanted = false;
    // White and Black (Chess): a writer takes a free side by itself when the board opens, or when it
    // gains write access with the board open; never after it left its side, and never later for
    // someone who already watched with write access (sim-lobby `turnSeatClaim`)
    let couldWrite = null, explicitlyLeftSeat = false, seatRetry = null, seatTries = 0;
    function ensureTurnSeat() {
      if (closed || !latest.seats || latest.sim) return;
      const can = canWrite();
      const claim = turnSeatClaim({ seats: latest.seats, me: session.identity?.publicKey, canWrite: can, could: couldWrite,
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
    openings.delete(win.id);
    const pendingSaves = new Map();
    const supersededIds = new Set();
    function markSuperseded(pointId) {
      pendingSaves.delete(pointId);
      supersededIds.add(pointId);
      if (supersededIds.size > 64) supersededIds.delete(supersededIds.values().next().value);
    }
    // A shared save shows at once; its device copy stays until the save settles, marked with the
    // save's operation so Resume leaves it out. Accepted: drop the copy. Refused later: an ordinary
    // rejection, and the copy is offered back (Apps -> Resume). If canonical log order already
    // superseded the save before finality, `reconcileSuperseded` has already auto-merged or offered it.
    async function settledHeld(held, final, pointId = null) {
      if (pointId) pendingSaves.delete(pointId);
      if (pointId && supersededIds.delete(pointId)) {
        await deviceSaves.remove(held).catch(() => {});
        return;
      }
      if (final?.outcome === 'accepted') { await deviceSaves.remove(held).catch(() => {}); return; }
      const offered = await deviceSaves.pending(held, null).catch(() => null);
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
        const operation = await session.operations?.get(copy.recovery.pending);
        if (operation && !closed) await operation.finalized().then(final => settledHeld(copy, final));
      }))).catch(() => {});
    function recoverDraft(copy, message) {
      draft = null;
      recovery = { record:copy, text:message + ' Your edit is saved on this device.',
        phase:'conflict', open:() => resumeRecovery(copy) };
      error = true;
      status({ phase:'conflict', text:'Edit kept in Apps → Resume' });
    }
    const winLabel = () => app?.title || latest?.title || win.appName || 'App';
    const trackGui = (detail, fn) => (activity ? activity.track(winLabel(), fn, { detail }) : fn(() => {}));
    const saves = {
      async verdict() {}, // Verification is independent on each replica.
      load: (branch, point) => trackGui('Loading checkpoint…', () =>
        (win.pkg ? readStep(session,branch,point) : readPoint(win.build, branch, point, session))),
      /**
       * @param {any} branch
       * @param {any} bytes
       * @param {any} label
       * @param {any} parent
       * @param {any} route
       * @param {any} action
       * @param {boolean} [inverse]
       * @param {{ preview?: any, stage?: boolean, done?: boolean, beforeRecovery?: any }} [options]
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
        let held, heldPromise = null, captured, failure, format, submittedOp = null;
        const recoverable = Boolean(app && app.runtime !== 'fixed' && !win.pkg);
        const savePoint = (record, payload, title, ancestor, proposal, pointId, packed) => writePoint({
          session, win, branch:record, bytes:payload, label:title, parent:ancestor,
          route, action:proposal, tabId, term, closed:() => closed, id:pointId, packed, preview: pictures ? preview : null,
          visibility: contentVisibility,
          onSubmitted: (op) => { submittedOp = op; },
          onSettled: recoverable ? final => void marked.then(copy => copy && settledHeld(copy, final, pointId)) : null,
        });
        // The copy names the shared save once the session folds it, until that save settles.
        // IndexedDB persistence runs in parallel with submission so normal edits never wait on disk.
        let markCopy;
        const marked = new Promise(resolve => { markCopy = resolve; });
        async function accepted(record, point, pendingMeta = null) {
          if (heldPromise || held) {
            const copyReady = held ? Promise.resolve(held) : heldPromise.catch(() => null);
            void copyReady.then(copy => {
              if (!copy) return null;
              // Nothing new was written: the device copy has nothing left to cover
              if (!point) return deviceSaves.remove(copy).then(() => null, () => null);
              return deviceSaves.pending(copy, 'gui.' + point.id).then(next => next ?? copy, () => copy);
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
        function keepCopy(bytes,label,action,captured,format,head,taskId) {
          const key = 'gui:' + win.id;
          const task = operation({ id:'gui.' + taskId, scope:page, basis:{ build:win.build, point:parent ?? null },
            intent:{ checkpoint:captured.digest, route, label }, reads:{[key]:parent ?? null}, writes:[key] });
          return deviceSaves.save({ id:'recovery-' + id, head, app:app.id, build:app.build,
            title:app.title + ' · recovered edit', entries:[], recovery:{task, window:win.id, format} },
          bytes,label,parent,route,{ ...action, kind:'snapshot', verdict:'saved', command:null },false,{ packed:captured });
        }
        try {
          captured = await encode(bytes);
          if (stage && branch.entries.at(-1)?.digest === captured.digest) {
            if (prior) await deviceSaves.remove(prior.copy);
            draft = null;
            return branch;
          }
          if (recoverable) {
            format = guiCheckpointFormat(bytes);
            if (format) action = {...action,reconcile:format};
            heldPromise = keepCopy(bytes,label,action,captured,format,prior?.copy.head,id);
            if (stage) held = await heldPromise;
            else heldPromise.catch(() => {});
          }
          if (stage) {
            draft = { id, copy:held };
            return { staged:true };
          }
          if (done) draft = null;
          if (!canWrite()) throw Error('Shared writing is unavailable.');
          if (recoverable && ((parent ?? null) !== branch.head || (done && (latest.points.at(-1)?.id ?? null) !== branch.head)))
            throw Object.assign(Error('The edit was made at an earlier checkpoint.'), {code:'wm:gui_stale',rejected:true});
          const point = await savePoint(branch,bytes,label,parent,action,id,captured);
          const saved = await accepted(branch,point,{ bytes, label, parent, route, action, format });
          return inverse ? {saved,reopen:bytes,notice:'Your edit was undone.'} : saved;
        } catch (cause) {
          failure = cause;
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
          let newer = null;
          if (beforeRecovery && !closed) {
            try {
              newer = await beforeRecovery() ?? null;
              if (newer) {
                newer = { ...newer, format:guiCheckpointFormat(newer.bytes) };
                held = await keepCopy(newer.bytes,newer.label,{observed:newer.action?.observed,scope:newer.action?.scope,
                  summary:newer.label},await encode(newer.bytes),newer.format,held.head,crypto.randomUUID());
              }
            } catch (reason) {
              hold = true;
              throw reason;
            }
          }
          const mine = newer
            ? { bytes:newer.bytes, label:newer.label, scope:newer.action?.scope ?? action.scope, format:newer.format }
            : { bytes, label, scope:action.scope, format };
          const current = record(latest);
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
            rebasePlan(app?.profile,app?.build,path.map(p=>p.action?.command),action.command).decision==='skip';
          const replay=!newer && (ordered || commutes) && action.kind==='input' && action.command;
          if (!done && !inverse && cause.rejected && cause.code==='wm:gui_stale' && canWrite() && !closed &&
              (mine.format || replay) && base && head?.path===route && head.id!==base.id) {
            try {
              saveActivity?.update('Merging concurrent edit…');
              const theirs=await saves.load(current,head);
              const merged=replay
                ? await replayAtHead(app,body.querySelector('.local-viewport'),head,theirs,action,
                    AbortSignal.any([lifetime.signal,AbortSignal.timeout(60000)]))
                : await reconcileGuiCheckpoint(await saves.load(branch,base),mine.bytes,theirs,{ordered:!!ordered});
              if (merged.bytes) {
                const observed=await controller.validateCheckpoint(merged.bytes,route,replay ? merged.observed : undefined);
                if(replay && observed!==merged.observed)throw Error('The replay changed on restore.');
                if(closed || !canWrite() || (ordered && !allowOrdered()) || latest.points.at(-1)?.id!==head.id)
                  throw Error('Shared window changed again.');
                const summary=(ordered?'Applied in order · ':'Merged · ')+mine.label;
                const proposal=replay ? {...action,observed,summary,basis:base.id,verdict:'pending'} :
                  {kind:'merge',summary,scope:mine.scope,verdict:'saved',basis:base.id,reconcile:mine.format,observed};
                const mergeId = crypto.randomUUID();
                const point=await savePoint(current,merged.bytes,summary,head.id,proposal,mergeId);
                const saved=await accepted(current,point,{ bytes:merged.bytes, label:summary, parent:head.id, route, action:proposal, format:mine.format });
                if(!point)applied=head.id;
                failure=null;
                return {saved,reopen:merged.bytes,notice:ordered?'High trust · Applied to the latest checkpoint.':mergedNotice(merged)};
              }
              failure=Error('Concurrent edit · '+merged.conflicts.slice(0,2).join(', '));
            } catch(reason){failure=reason}
          }
          const text = failure === cause && newer ? 'Could not share the queued edits.' :
            failure.code === 'wm:gui_stale' ? 'The shared checkpoint changed.' : failure.message;
          recoverDraft(held, text);
          throw Error(recovery.text);
        } finally {
          saveActivity?.done();
          writing = false;
          status(draft && !hold ? {phase:'provisional',text:'Local preview · Done to share'} : recovery && failure ? {phase:recovery.phase, text:'Edit kept in Apps → Resume'} : hold ?
            {phase:'conflict',text:'Recovery storage unavailable · edit still open'} : null);
          setTimeout(sync, 0);
        }
      },
      undoTarget(branch) {
        if (!app) return null;
        const own = branch.entries.filter(point => point.tabId === tabId && authored.has(point.id));
        const undone = new Set(own.map(point => point.action?.undoOf).filter(Boolean));
        return own.findLast(point => point.parent && point.action?.reconcile && !point.action.undoOf && !undone.has(point.id) &&
          branch.entries.some(parent => parent.id === point.parent));
      },
      async undo(branch) {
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
        const observed = await controller.validateCheckpoint(inverse.bytes,head.path);
        const summary = 'Undo my edit · ' + point.label;
        return saves.save(branch,inverse.bytes,summary,head.id,head.path,{
          kind:'undo',summary,scope:point.action.scope,verdict:'saved',undoOf:point.id,observed,
        },true);
      },
      async mergeRecovered(recovered) {
        if (!canWrite()) throw Error('Shared writing is unavailable.');
        await refresh();
        const current = record(latest);
        const {base,head,mine} = guiRecoveryBasis(recovered,current,page);
        const [before,myBytes,theirs] = await Promise.all([
          saves.load(current,base),deviceSaves.load(recovered,mine,app),saves.load(current,head),
        ]);
        const merged = await reconcileGuiCheckpoint(before,myBytes,theirs);
        if (!merged.bytes) throw Error('Recovered edit conflicts · ' + merged.conflicts.slice(0,2).join(', '));
        const observed = await controller.validateCheckpoint(merged.bytes,head.path);
        const summary = 'Merged recovered edit · ' + mine.label;
        const saved = await saves.save(current,merged.bytes,summary,head.id,head.path,{
          kind:'merge',summary,scope:mine.action?.scope ?? 'Recovered checkpoint',verdict:'saved',basis:base.id,observed,
        });
        return { saved:saved.saved ?? saved, reopen:saved.reopen ?? merged.bytes, notice:'Recovered edit merged.' };
      },
    };
    let waitingForStart, loading = false;
    let kernelStatusUnsub = null, kernelStatusPid = null;
    function followKernel(pid = kernelStatusPid) {
      if (closed || !app?.kernel || typeof subscribeKernelStatus !== 'function') return;
      const nextPid = typeof pid === 'string' && pid ? pid : null;
      if (nextPid === kernelStatusPid && Boolean(kernelStatusUnsub) === Boolean(shown)) return;
      kernelStatusUnsub?.();
      kernelStatusPid = nextPid;
      kernelStatusUnsub = shown
        ? subscribeKernelStatus('shared', { pid: nextPid, winId: win.id }, status => controller?.kernelStatus?.(status))
        : null;
    }
    function findSupersededSave(head) {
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
    async function reconcileSuperseded(pointId, entry) {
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
          const current = record(latest);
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
                    saved: res.saved ?? res,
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
              conflictMsg = reason?.message || conflictMsg;
            }
          }
        }
        const copy = await entry.marked.catch(() => null);
        const offered = copy ? await deviceSaves.pending(copy, null).catch(() => copy) : null;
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
        if (!simulation) {
          // Take over: a new shared window continues the match from a sealed tick
          const fork = tick => launch(app, null, { id: latest.id, tick });
          setFork(null);
          simulation = mountSimulation(body, {
            app,
            win: latest,
            os,
            session,
            tabId,
            canWrite,
            setSeat,
            fork,
            adopt: recording => launch(app, null, null, { recording }),
            windowOf,
            visible: shown,
            contentVisibility,
          });
          controller = simulation;
        } else simulation.update(latest);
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
        controller.flush({ requireSaved:true }).then(() => {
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
      replica.advance(record(latest)).catch(() => false).then((ok) => {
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
      const branch = record(latest);
      const fork = (r, i) =>
        launch(app, null, { id: r.id, point: r.entries[i].id }).catch((e) =>
          status({ phase: 'conflict', text: e.message })
        );
      controller = mountTimeline(
        body,
        { app, saves, branch, refresh() {}, fork, setFork, shared: true, canWrite, previewUntilDone:previewMode, recovery:() => recovery, demand, link,
          // History and Undo my edit go in this window's ⋯ menu (window-menu.mjs)
          windowId: latest.id,
          tour: !head && opening?.tour, seed: !head && opening?.seed,
          // White and Black in a turn-based window (Chess): auto-claimed seamlessly for writers, still switchable
          ...(latest.seats && !latest.sim && {
            seats: () => frameSeats(latest.seats, session.identity?.publicKey, keyName),
            takeSeat: (slot, join) => {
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
      if (wantCell) { const want = wantCell; wantCell = null; void controller.reveal(want.cell).then(want.resolve); }
      followKernel(kernelStatusPid);
      if (error) {
        status({ phase:recovery.phase, text:'Edit kept in Apps → Resume' });
        error = null;
      }
      ensureTurnSeat();
    }
    if (win.pkg) {
      controller = mountPackage(body, {
        processStorage,
        allowOrdered,
        win,
        session,
        os,
        tabId,
        canWrite,
        record,
        saves,
        opening,
        visible: shown,
        fork: (source) => launch({ id: win.appName, build: win.build, title: win.pkg.title }, false, source),
      });
      return {
        update(w) {
          latest = w;
          controller.update(w);
        },
        visibility: visible => controller.visibility?.(visible),
        flush: controller.flush,
        machinePoint: controller.machinePoint,
        destroy() {
          lifetime.abort();
          closed = true;
          controller.destroy();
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
      body.textContent = 'Loading shared application…';
      loading = true;
      loadApp(win.appName, text => {
        if (!closed) body.textContent = win.title + ' · ' + text;
      })
        .then((value) => {
          if (value.build !== win.build) throw Error('This window needs its original build.');
          app = value;
          sync();
        })
        .catch((e) => {
          if (closed) return;
          body.textContent = e.message;
          const retry = document.createElement('button');
          retry.textContent = 'Retry';
          retry.onclick = () => { loading = false; sync(); };
          body.append(retry);
        });
    }
    sync();
    async function reconcile(recovered) {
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
      update(w) {
        latest = w;
        sync();
        controller?.seatsChanged?.();
        // Write access can arrive with the board open (an admitted visitor): it sits as an opener does
        if (couldWrite !== null) ensureTurnSeat();
      },
      visibility(visible) {
        if (shown === visible) return;
        shown = visible;
        followKernel(kernelStatusPid);
        if (simulation) simulation.visibility?.(visible);
        else if (visible) sync();
      },
      machinePoint: () => controller?.machinePoint(),
      // A cell link: the app as it is mounted now (a restore remounts it), or false
      reveal(cell) {
        if (controller?.reveal) return controller.reveal(cell);
        if (closed) return Promise.resolve(false);
        wantCell?.resolve(false);
        return new Promise(resolve => { wantCell = { cell, resolve }; });
      },
      flush: options => controller?.flush?.(options) || Promise.resolve(),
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
  return { launch, mount, reconcileRecovery(recovered) {
    const target = reconcilers.get(recovered.recovery?.window);
    if (!target) throw Error('The original shared window is unavailable. The recovered copy is still available in Apps.');
    return target(recovered);
  } };
}

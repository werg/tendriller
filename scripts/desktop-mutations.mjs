// Mutations of the Desktop's guards: each site changes one guard in a private copy and requires
// the named test to fail on the named assertion. Run: node scripts/desktop-mutations.mjs
// The copy lives below the repository so imports resolve to the same modules as the tests.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { owedVerdicts, runLedger, useInventory } from './lib/mutation-ledger.mjs';

const timeline = 'docs/tutorial/templates/desktop/machine-timeline.mjs';
const runtime = 'docs/tutorial/shared/helpers/simulation-runtime.mjs';
const runtimeTest = 'scripts/test/simulation-runtime.test.mjs';
const lobby = 'docs/tutorial/templates/desktop/sim-lobby.mjs';
const lobbyTest = 'scripts/test/sim-lobby.test.mjs';
const timelineTest = 'scripts/test/machine-timeline.test.mjs';
const forks = 'docs/tutorial/templates/desktop/machine-forks.mjs';
const forksTest = 'scripts/test/machine-forks.test.mjs';

const presence = 'docs/tutorial/shared/helpers/live-presence.mjs', presenceTest = 'scripts/test/live-presence.test.mjs';
const recording = 'docs/tutorial/templates/desktop/sim-recording.mjs', recordingTape = 'docs/tutorial/templates/desktop/sim-tape.mjs';
const recordingTest = 'scripts/test/sim-recording.test.mjs';

const net = 'docs/tutorial/shared/helpers/network-status.mjs', netTest = 'scripts/test/network-status.test.mjs';
const domain = 'docs/tutorial/templates/desktop/domain.mjs', journalTest = 'scripts/test/desktop-journal.test.mjs';

const scheduler = 'docs/tutorial/shared/helpers/process-scheduler.mjs', schedulerTest = 'scripts/test/provider-runtime.test.mjs';
const windowClose = 'docs/tutorial/templates/desktop/window-close.mjs', windowCloseTest = 'scripts/test/desktop-window-close.test.mjs';
const provisional = 'docs/tutorial/shared/helpers/provisional-proc.mjs', provisionalTest = 'scripts/test/provisional-process.test.mjs';
const sandbox = 'docs/tutorial/shared/helpers/local-sandbox.mjs', domainTest = 'scripts/test/desktop-domain.test.mjs';
const logPage = 'session/log-page.mjs', logPageTest = 'scripts/test/log-page.test.mjs';
const refusals = 'docs/tutorial/templates/desktop/refused-writes.mjs', refusalsTest = 'scripts/test/refused-writes.test.mjs';
const arrivals = 'docs/tutorial/templates/desktop/stage-arrivals.mjs', arrivalsTest = 'scripts/test/stage-arrivals.test.mjs';
const formatLens = 'docs/tutorial/shared/helpers/format-lens.mjs', ipynbLens = 'docs/tutorial/shared/helpers/ipynb-lens.mjs';
const ipynbTest = 'scripts/test/ipynb-lens.test.mjs';

/** [test file, test name, source file, [[from, to, assertion message that must fail]]] */
export const sites = [
  // The builds an OS image pins are outside its closure: the fill sends each as a root of its own
  ['scripts/test/shared-os-image.test.mjs', 'the fill sends the builds an OS image pins as roots of their own and the wait requires them; an image without builds fills as before',
    'scripts/fill-shared-images.mjs', [
      ["    const pending = (image.builds ?? []).filter(unfilled);", '    const pending = [];', 'each build is filled as its own root'],
    ]],
  ['scripts/test/shared-os-image.test.mjs', 'the builds an image pins go out several at a time, each root whole within the per-root caps, and the fill logs their count, bytes and time',
    'scripts/fill-shared-images.mjs', [
      ['Array.from({ length: Math.min(BUILD_FILL_CONCURRENCY, pending.length) }', 'Array.from({ length: 1 }', 'builds go out several at a time'],
    ]],
  ['scripts/test/shared-os-image.test.mjs', 'a build root whose calls fail is retried alone and logged by root and attempt; one that keeps failing fails alone, and the others are filled',
    'scripts/fill-shared-images.mjs', [
      ['        } catch (error) {\n          log(`${build}: a build', '        } catch (error) {\n          throw error;\n          log(`${build}: a build', 'SHARED_IMAGE_REFUSED'],
    ]],
  [windowCloseTest, 'a process another window still shows, or one that no longer runs, does not end with the window', windowClose, [
    ['  const ends = Boolean(win.pid) && running(procOf(win)) &&', '  const ends = Boolean(win.pid) &&', 'a process that ended is not signalled'],
    ['w.pid === win.pid && w.isLocal === win.isLocal);', 'w.pid === win.pid);', 'a private window never keeps a shared process alive'],
  ]],
  // The running index (domain.mjs `running`): a process is listed from spawn until it is seen to end,
  // through its window closing, within a bound; Process Manager lists the ones no window shows
  [domainTest, 'the running index keeps a shared process from spawn until it ends, through its window closing', domain, [
    ['      if (liveProc(spawned)) indexRunning(', '      if (false) indexRunning(', 'a spawned process is in the running index'],
    ['  if (Object.hasOwn(cur.running, key) && !liveProc(procIn(ctx, procTopic, pid))) delete cur.running[key];',
      '  if (Object.hasOwn(cur.running, key)) delete cur.running[key];', 'a process whose window closed stays in the index while it runs'],
    ['      if (existing.pid && existing.procTopic) forgetEnded(cur, ctx, existing.procTopic, existing.pid);', '',
      'a window closed with its process takes it off the index'],
    ['        forgetEnded(cur, ctx, existing.procTopic, existing.pid);\n      const appName', '        {}\n      const appName',
      'a window that leaves an ended process takes it off the index'],
    ["      if (liveProc(procIn(ctx, procTopic, pid))) return { ok: false, code: 'wm:process_running' };\n", '',
      'processEnded is refused while the process runs'],
    ['      delete cur.running[runKey(procTopic, pid)];\n', '', 'a killed process leaves the index'],
  ]],
  // Full, the index never refuses a spawn: it drops its oldest windowless entry and counts it
  [domainTest, 'full index: a spawn succeeds, the oldest windowless entry is dropped and counted, windowed entries are kept', domain, [
    ['    const oldest = Object.entries(cur.running).filter(([k]) => !shown.has(k))', '    const oldest = Object.entries(cur.running)',
      'every windowed entry stays in a full index'],
    ['      .sort(([ka, a], [kb, b]) => (a.startedAt - b.startedAt) || (ka < kb ? -1 : 1))[0];',
      '      .sort(([ka, a], [kb, b]) => (b.startedAt - a.startedAt) || (ka < kb ? -1 : 1))[0];', 'the oldest windowless entry, p0, is the one dropped'],
    ['cur.unlisted += 1;', ';', 'the dropped entry is counted'],
    ['      if (liveProc(procIn(ctx, oldest[1].procTopic, oldest[1].pid))) cur.unlisted += 1;', '      cur.unlisted += 1;',
      'an ended entry dropped is not counted'],
    ['&& cur.unlisted > 0) cur.unlisted -= 1;', '&& false) cur.unlisted -= 1;', 'reopening a dropped process lists it again'],
    [' || input.from !== cur.unlisted) return', ') return', 'a stale recount is refused'],
    ['      cur.unlisted = Math.min(cur.unlisted, input.count);', '      cur.unlisted = input.count;', 'a recount never raises the count'],
  ]],
  [windowCloseTest, 'Process Manager lists a running process no window shows from the index alone, and Open window shows it again', windowClose, [
    ['    ...windows.filter(w => !w.isLocal && w.pid && w.procTopic).map(w => procKey(w.procTopic, w.pid)),\n    ...listed',
      '    ...windows.filter(w => w.pid && w.procTopic).map(w => procKey(w.procTopic, w.pid)),\n    ...listed',
      'only the process neither a window nor a read tree shows'],
  ]],
  // A resize changes no input semantics: a prompt typed while one commits is never held for it
  [provisionalTest, 'a prompt typed while a resize commits survives it and is submitted on the frame the resize drew', provisional, [
    ['projection && !resizeOnly(batch.ops) && !sameProcBasis', 'projection && !sameProcBasis', 'typed input survives a resize'],
    ["ops.length > 0 && ops.every(op => op.opKind === 'resize')", "ops.length > 0 && ops.some(op => op.opKind === 'resize')",
      'input past a changed prompt is held'],
  ]],
  // An owner's open brings what a setup bound to this build's standard programs; nobody else's does
  [logPageTest, 'an owner\'s open moves topics the app does not declare off standard programs its build knows were replaced; two owner devices at once rebind once in effect, an older build or a member never', logPage, [
    ['  binds.push(...standardUpgrades(current, map,', '  binds.concat(standardUpgrades(current, map,', 'the owner\'s open rebinds both topics'],
    ['      if (have.module === ref) module = std[specifier];\n', '', 'the process tree runs this build\'s chronolog/proc-tree'],
    ['    if (stale.length === 0 || !stale.every(([specifier, ref]) => superseded(specifier, ref))) continue;', '    if (stale.length === 0) continue;',
      'the owner\'s open rebinds both topics'],
    ['!stale.every(([specifier, ref]) => superseded(specifier, ref))', '!stale.some(([specifier, ref]) => superseded(specifier, ref))',
      'the owner\'s open rebinds both topics'],
    ["      if (!app.can('bind')) return;\n      if (builders", '      if (builders', 'a member\'s open writes nothing'],
  ]],
  // A refused write is told and kept in the tray, also when the service refuses it after this device showed it
  [refusalsTest, 'a fork this device showed and the service then refused is told once, with its reason, and stays in the tray', refusals, [
    ["      if (typeof op.finalized === 'function') return op.finalized().then(final => report(op, submission, final, true));\n", '',
      'a write refused after this device showed it is told'],
    ['    button.hidden = entries.length === 0;', '    button.hidden = true;', 'a refused write leaves a trace in the tray'],
  ]],
  [refusalsTest, 'a guest\'s kill of someone else\'s process is refused and told; its ^C is typed input the terminal reports', refusals, [
    ["  commandOf(u) === 'signal' && TERMINAL_SIGNALS.has(argsOf(u).signal) && argsOf(u).immediate !== true);", "  commandOf(u) === 'signal');",
      'a refused kill is told'],
    ["TERMINAL_SIGNALS.has(argsOf(u).signal) && argsOf(u).immediate !== true);", 'TERMINAL_SIGNALS.has(argsOf(u).signal));', 'a refused kill is told'],
  ]],
  [refusalsTest, 'a write refused as it folds is told in the OS\'s words without following it further; accepted, background and typed writes tell nothing', refusals, [
    ["typeof op.materialized !== 'function' || backgroundWrite(submission)) return op;", "typeof op.materialized !== 'function') return op;",
      'only the refused fork is told here'],
    ['return typedOnly(submission) ? undefined : report(op, submission, done, false);', 'return report(op, submission, done, false);',
      'only the refused fork is told here'],
  ]],
  // Typed input refused after its terminal showed it is kept in the tray; refused at once, the terminal tells it
  [refusalsTest, 'typed input this device showed and the log refused later is told once and kept in the tray; refused at once, its terminal tells it', refusals, [
    ["const PROCESS_INPUT = new Set(['interact', 'deliver', 'resize', 'step']);", "const PROCESS_INPUT = new Set(['interact', 'resize', 'step']);",
      'only the input refused after it showed is told'],
  ]],
  // Typed input is an append: it claims no position in its process's input, so others' input never
  // refuses it (Chronolog bc14fd9c, TerminalInput.tla AppendsLand); the planner reads no topic's last write.
  // The planner is Chronolog OS's (@chronolog/wasm-os/proc-interactions), so the mutation is made in a private copy of that package
  ['scripts/test/terminal-admission.test.mjs', 'a write typed right after admission survives a reload, in the second tab too', 'node_modules/@chronolog/wasm-os/src/proc-interactions.mjs', [
    ["  if (conditional || guardInput) {\n    if (!simulate) throw processRefusal('proc:prompt_changed')", "  if (true) {\n    if (!simulate) throw processRefusal('proc:prompt_changed')",
      "Bob's input is not refused for others' input"],
  ]],
  // The shared roots' key sees the installed peer-session, and a key that cannot is never trusted
  ['scripts/test/os-images-cache.test.mjs', 'a Chronolog pin bump changes the key', 'scripts/lib/os-images.mjs', [
    ["    peerSession: installed(peerSession),", "    peerSession: installed(null),", 'a new peer-session version computes new roots'],
    ["  files: directoryDigest(dir),\n};", "};", 'new peer-session contents compute new roots'],
  ]],
  ['scripts/test/os-images-cache.test.mjs', 'a host image stores the prebuilt tool builds its root pins, so the fill step can send them', 'scripts/lib/os-images.mjs', [
    ["    await os.storeOsImageBuilds?.(cas, { exceptions });\n", "", 'the builds of the profile prepared are stored'],
  ]],
  ['scripts/test/os-images-cache.test.mjs', 'a peer-session found nowhere is never keyed as absent: the roots are computed each time and not cached', 'scripts/lib/os-images.mjs', [
    ["  if (missing.length === 0 && cached?.key === key && complete(cached))", "  if (cached?.key === key && complete(cached))", 'a key that cannot see peer-session is not trusted'],
    ["  if (missing.length > 0) return { osImages, kitContent: kitContentRoots, osImageBuilds };\n", "", 'nothing is cached under such a key'],
  ]],
  // A fixture host's images come from a verified copy of a filled host, never one in use or damaged
  ['scripts/test/fixture-host-images.test.mjs', 'a saved bucket is restored exactly, a missing one leaves the state alone, a damaged one is refused and deleted', 'scripts/lib/fixture-host-images.mjs', [
    ["    if (sha256(bytes) !== listed[path]) {", "    if (false) {", 'a copy whose file differs from its digest is refused'],
  ]],
  ['scripts/test/fixture-host-images.test.mjs', 'the first host is filled and saved; the next with the same roots is copied and never filled', 'scripts/lib/fixture-host-images.mjs', [
    ["  if (copy && existsSync(join(dir, key, MANIFEST))) {", "  if (false) {", 'the next host with the same roots is copied'],
  ]],
  ['scripts/test/fixture-host-images.test.mjs', 'a damaged copy is filled over and saved again; a host in use or a fill that falls short fails', 'scripts/lib/fixture-host-images.mjs', [
    ["    if (found.length > 0) throw", "    if (false) throw", 'a bucket in use is refused'],
  ]],
  // An approval checks its own item, never the whole review queue's last write
  ['scripts/test/sql-proposals.test.mjs', 'an approval lands though another proposal entered the queue after the reviewer looked', 'docs/tutorial/shared/helpers/proposals.mjs', [
    ['  const operation = await session.submit({\n    operationId,',
      '  const operation = await session.submit({ assumes: [{ topic: workflowTopic, lastOpId: await (async () => { const v = await session.readView(); try { return v.topicLastOpId(workflowTopic); } finally { await v.release(); } })() }],\n    operationId,',
      'first holds the approval'],
  ]],
  // A kernel run names its kernel's last input, and assumes no topic's last write
  ['scripts/test/notebook-host.test.mjs', 'a run lands though another process got input or the drive changed meanwhile; another run on its kernel first makes it stale', 'docs/tutorial/templates/desktop/notebook-host.mjs', [
    ["arguments: { ...update.input.arguments, inputAfter: proc?.lastInput ?? null } }", "arguments: { ...update.input.arguments } }", 'a run after another run on its kernel is stale'],
    ["const options = { operationId: 'kernel.' + crypto.randomUUID(), authorTimeMs: Date.now() };",
      "const options = { operationId: 'kernel.' + crypto.randomUUID(), authorTimeMs: Date.now(), assumes: Object.entries((await read(mode, expected?.pid ?? args.pid)).reads ?? {}).map(([name, lastOpId]) => ({ topic: name, lastOpId })) };",
      'the run lands though another process got input'],
  ]],
  // A browser e2e runs only on a dist built clean from the revision it tests (the Desktop e2e's wm17 and wm18 did not)
  ['scripts/test/dist-provenance.test.mjs', 'a dist built dirty, from an unknown commit, or from a commit whose built files differ, fails naming why', 'scripts/test/browser/dist-provenance.mjs', [
    ['if (provenance?.dirty !== false) return', 'if (provenance?.dirty === undefined) return', 'a dist built dirty is refused'],
    ["git('diff', '--name-only', source, '--')", "git('diff', '--name-only', 'HEAD', '--')", 'a built file committed after the build is refused'],
    ["{ libs.add(path); visit(read(path), posix.dirname(path)); }", "libs.add(path);", 'a change to scripts/lib/files.mjs is refused'],
  ]],
  ['scripts/test/dist-provenance.test.mjs', 'the packed host must serve the runtime dist names from server/public, as built or as a link to the build', 'scripts/test/browser/dist-provenance.mjs', [
    ["if (typeof runtime === 'string' && !existsSync(", "if (typeof runtime === 'string' && !runtime.length && !existsSync(", "a server/public without dist's runtime is refused"],
  ]],
  // A refusal after the tab showed the input stays on the pill until dismissed
  ['scripts/test/provisional-process.test.mjs', 'input the log refuses after this tab showed it stays on the pill until dismissed, never only a notice that times out',
    'docs/tutorial/shared/helpers/provisional-proc.mjs', [
      ["      refuseInput(receipt.id, receipt.status === 'excluded'", "      setNotice('conflict', receipt.status === 'excluded'", 'still shown past the notice time'],
    ]],
  // A copy shared from a private window is used by the room as any shared window is (596751b6)
  [domainTest, 'desktop scratchpad faults in cold CAS, keeps all nodes local, and shares one ANSI checkpoint with no replay', sandbox, [
    ["roomProcessPermissions(guests, processPermissions(proc.permissions, 'owner', 'writers'))",
      "processPermissions(proc.permissions, 'owner', 'writers')", 'a shared copy follows the room'],
  ]],
  [schedulerTest, 'a refused wake is tried again on the next tick, and a closed scheduler tries nothing', scheduler, [
    ['            last = undefined;\n            retry();', '            retry();', 'a failed key is forgotten'],
  ]],
  [timelineTest, 'viewing a moment puts the whole Desktop in the past, where every shared write is refused, until Back to now', timeline, [
    ["      if (state.mode !== 'present') return Promise.reject(viewingPastError());", '      if (false) return Promise.reject(viewingPastError());',
      'a write while viewing the past never reaches the present'],
    ["    guard() { if (state.mode !== 'present') throw viewingPastError(); },", '    guard() {},', 'the guard refuses while viewing the past'],
  ]],
  [timelineTest, 'a later choice wins over one still opening, and the earlier view is let go', timeline, [
    ['      if (mine !== epoch || destroyed) { release(past); return null; }', '      if (destroyed) { release(past); return null; }',
      'an earlier choice still opening never shows'],
  ]],
  [timelineTest, 'the guarded session refuses every shared write while the past is shown, except due process wake-ups', timeline, [
    ['        return submission => (timeline.canWrite() || background(submission) ? value.call(target, submission) : refuse());',
      '        return submission => value.call(target, submission);', 'a shared write from the past is refused'],
    ['        return (...args) => (timeline.canWrite() ? value.apply(target, args) : refuse());',
      '        return (...args) => value.apply(target, args);', 'a topic write from the past is refused'],
  ]],
  [forksTest, 'the fork shelf makes, lists and discards forks, and keeps a bounded number', forks, [
    ['    if (forks.length >= max) throw', '    if (false) throw', 'a fork past the limit is refused'],
  ]],
  [forksTest, 'a fork discarded while it is being made closes its branch when it arrives', forks, [
    ['    if (!forks.includes(entry)) {', '    if (false) {', 'a fork discarded while being made leaves no open branch'],
  ]],
  [runtimeTest, 'a seat holder marks itself ready; nobody else can, and a spectator never writes a seat\'s inputs', runtime, [
    ["    if (!holder || holder.author !== author) return fail('wm:sim_not_seated');", "    if (!holder) return fail('wm:sim_not_seated');",
      'seat 0 by s'],
    ["      if (!holder || holder.author !== author) return fail('wm:seat_owner');", "      if (!holder) return fail('wm:seat_owner');",
      'only the holder readies its seat'],
  ]],
  [lobbyTest, 'a watcher sees whether there is room; Play sits it in a free place, never a held one; a reader only watches', lobby, [
    ['  const place = !canWrite || seat >= 0 ? -1 : own >= 0 ? own : seats.findIndex(h => !h);',
      '  const place = seat >= 0 ? -1 : own >= 0 ? own : seats.findIndex(h => !h);', 'a reader may not join'],
  ]],
  [lobbyTest, 'the page seats a writer when the window opens or when it gains write access, never after it stopped playing', lobby, [
    ['  return Boolean(canWrite) && !playing && !stopped && (mounting || !could);',
      '  return Boolean(canWrite) && !playing && (mounting || !could);', 'Stop playing is final until Join'],
    ['  return Boolean(canWrite) && !playing && !stopped && (mounting || !could);',
      '  return Boolean(canWrite) && !playing && !stopped;', 'a watcher joins only by pressing Join'],
  ]],
  ['scripts/test/turn-seats.test.mjs', 'a writer takes a free side when the board opens or when it is admitted with the board open; never after it left or watched', lobby, [
    ['  return seatsItself({ canWrite, could: Boolean(could), mounting: could === null, playing, stopped }) && seats.some(s => !s);',
      '  return seatsItself({ canWrite, could: Boolean(could), mounting: true, playing, stopped }) && seats.some(s => !s);',
      'a writer who watched a full board is not seated when a side frees'],
    ['  return seatsItself({ canWrite, could: Boolean(could), mounting: could === null, playing, stopped }) && seats.some(s => !s);',
      '  return seatsItself({ canWrite, could: Boolean(could), mounting: could === null, playing, stopped: false }) && seats.some(s => !s);',
      'a player who left their side stays a watcher'],
  ]],
  // A command's end never pulls the caret from where the person moved it (terminal-focus.mjs)
  ['scripts/test/terminal-focus.test.mjs', 'a terminal takes the caret back after a command only if it still has it, or nobody does',
    'docs/tutorial/shared/helpers/terminal-focus.mjs', [
      ['  return !active || active === body || Boolean(container?.contains?.(active));', '  return true;',
        'the person moved to the taskbar: the caret stays there'],
    ]],
  // A closed dialog never pulls focus from where the person went since (desktop-design.mjs openDialog)
  ['scripts/test/desktop-dialog-focus.test.mjs', 'a closed dialog gives focus back to its opener only when focus went nowhere',
    'docs/tutorial/templates/desktop/desktop-design.mjs', [
      ['    if (nowhere && opener?.isConnected)', '    if (opener?.isConnected)', 'the person went to the taskbar: focus stays there'],
      ['active === doc.body || dialog.contains(active);', 'active === doc.body;', 'focus left in the dialog goes back to the opener'],
    ]],
  // On a touch screen only the person's tap puts the caret in a terminal (touch-wm.mjs)
  ['scripts/test/desktop-touch.test.mjs', 'showing a window puts the caret in its terminal with a mouse or keyboard, never on a touch screen',
    'docs/tutorial/templates/desktop/touch-wm.mjs', [
      ['  return Boolean(asked) && !touch;', '  return Boolean(asked);', 'a swipe or tab on a phone raises no keyboard and no key bar'],
    ]],
  // Someone else's new window never takes the stage from a window this person uses (stage-arrivals.mjs)
  [arrivalsTest, 'someone else\'s window waits in the taskbar while this person uses the stage, never displacing a window in use',
    arrivals, [
      ['  const idle = shown.find(x => x !== focused && !inUse(x));', '  const idle = shown.find(x => x !== focused);',
        'someone else\'s take-over while you play: taskbar and a notice'],
      ['  const idle = shown.find(x => x !== focused && !inUse(x));', '  const idle = shown.find(x => !inUse(x));',
        'the focused window is never displaced'],
    ]],
  [arrivalsTest, 'a window this person opens, or a link they follow, takes the stage',
    arrivals, [
      ['  if (own || followed || id === focused) return', '  if (own || id === focused) return', 'a followed link'],
    ]],
  [arrivalsTest, 'windows already in the room when this person is admitted are not news: free places, then the taskbar without a notice',
    arrivals, [
      ['  if (caughtUp && !own && !followed) return { stage: false, notice: false };\n', '',
        'catching up: no notice and no place taken from another window'],
    ]],
  [arrivalsTest, 'a window is in use while this person plays in it, or focused it in the last 2 minutes, or typed into it in the last 30 s',
    arrivals, [
      ['  return Boolean(playing) || now - focusedAt < RECENT_FOCUS_MS || now - inputAt < RECENT_INPUT_MS;',
        '  return now - focusedAt < RECENT_FOCUS_MS || now - inputAt < RECENT_INPUT_MS;', 'holding a place in its game'],
    ]],
  [lobbyTest, 'a gated match holds its clock only before its first input, until everyone playing is ready', lobby, [
    ['  return seat >= 0 && !started && !allReady && !override && !peerAhead;', '  return !started && !allReady && !override && !peerAhead;',
      'a spectator never holds the clock'],
    ['  return seat >= 0 && !started && !allReady && !override && !peerAhead;', '  return seat >= 0 && !started && !allReady && !peerAhead;',
      'Start now'],
  ]],
  // UX8a: nothing engine- or locale-specific is recorded; network access and the key bar.
  ['scripts/test/desktop-determinism.test.mjs', 'provisional batches from several authors fold in code-unit order, the same in every locale', 'docs/tutorial/shared/helpers/provisional-proc.mjs', [
    ["    || byCode(String(a.authorId ?? ''), String(b.authorId ?? ''))", "    || String(a.authorId ?? '').localeCompare(String(b.authorId ?? ''))",
      'batches are ordered by code unit, not by locale'],
  ]],
  ['scripts/test/desktop-determinism.test.mjs', 'a derived step records a runner code, never the engine’s words for a failure', 'docs/tutorial/shared/helpers/derived-command.mjs', [
    ["code:/^wasi:[a-z][a-z0-9_]{0,63}$/.test(out.rejected)?out.rejected:'wasi:quantum_failed'", 'code:out.rejected',
      'engine text reached the recorded code'],
  ]],
  ['scripts/test/desktop-egress.test.mjs', 'a request that sends data always asks, even to a remembered site, and cannot be remembered', 'docs/tutorial/templates/desktop/egress-approval.mjs', [
    ["      if (download && memory.remembered(origin)) return 'origin';", "      if (memory.remembered(origin)) return 'origin';",
      'Always for a write is only once'],
    ["      if (choice === 'always' && download) { memory.remember(origin, program); return 'origin'; }", "      if (choice === 'always') { memory.remember(origin, program); return 'origin'; }",
      'Always for a write is only once'],
  ]],
  ['scripts/test/desktop-touch.test.mjs', 'each key sends what xterm sends for the same key', 'docs/tutorial/templates/desktop/key-bar.mjs', [
    ["  else if (id === 'ctrl-c') return '\\x03';", "  else if (id === 'ctrl-c') return '\\x1b';", 'Ctrl-C is ETX, which interrupts a job'],
  ]],
  ['scripts/test/desktop-friendly.test.mjs', 'an OS refusal code is replaced by plain words, with the code kept on a dim line', 'docs/tutorial/templates/desktop/friendly-failures.mjs', [
    ["  if (text.includes('\\n') && !isErrorMeta) return null;\n", '', 'a program’s own output is kept'],
  ]],
  ['scripts/test/desktop-friendly.test.mjs', 'a short drop reconnects without a change on screen; a long one shows Offline, then the sync', 'docs/tutorial/templates/desktop/offline-grace.mjs', [
    ['      if (!shown || left <= 0) { stopTimer(); return summary; }', '      if (!shown) { stopTimer(); return summary; }', 'after the grace the pill says Offline'],
    ['    quiet: () => lastDrop < graceMs,', '    quiet: () => true,', 'a long drop ends with the synced toast'],
  ]],
  ['scripts/test/desktop-engine.test.mjs', 'an engine without exnref is caught by its module alone', 'docs/tutorial/templates/desktop/engine-support.mjs', [
    ['    else { try { ok = validate(feature.wasm) === true; } catch { ok = false; } }', '    else ok = true;', 'only exnref is reported missing'],
  ]],
  ['scripts/test/desktop-engine.test.mjs', 'no WebAssembly (Lockdown Mode) and no HTTPS get their own words', 'docs/tutorial/templates/desktop/engine-support.mjs', [
    ["  if (typeof validate !== 'function') missing.push({ id: 'webassembly', name: 'WebAssembly', why: 'every program here is WebAssembly' });", '', 'no WebAssembly is named as such'],
  ]],
  ['scripts/test/turn-seats.test.mjs', "a side's holder saves its move; the other holder and a watcher cannot", 'docs/tutorial/templates/desktop/turn-seats.mjs', [
    ["      if (slot < 0 || w.seats[slot]?.author !== author) return 'wm:not_your_seat';", "      if (slot < 0) return 'wm:not_your_seat';",
      'Black may not move for White'],
  ]],
  ['scripts/test/turn-seats.test.mjs', 'either holder asks the engine, changes the settings or starts a new game; a watcher does none', 'docs/tutorial/templates/desktop/turn-seats.mjs', [
    ["    } else if (!seated) return 'wm:not_seated';", '    }', 'e:e2e4:20000:16 by a watcher'],
  ]],
  ['scripts/test/turn-seats.test.mjs', 'a seat whose holder saved nothing for ten minutes is free to take; a busy one is not', 'docs/tutorial/templates/desktop/turn-seats.mjs', [
    ['  if (!holder || (holder.activeMs ?? 0) + idleMs >= at) return w;', '  if (!holder) return w;', 'ten minutes exactly is not yet idle'],
    ['s && s.author === author ? { ...s, activeMs: at } : s', 's', "a save marks its author's seat active"],
  ]],
  // UX3: live presence, the tour, process windows and recordings of shared games
  [presenceTest, 'the room keeps each viewer\'s newest state, drops late and malformed frames, and forgets the silent', presence, [
    ['if (held && read.n <= held.n) return false;', '', 'an older frame arriving late changes nothing'],
    ['if (!read || read.tab === selfTab) return false;', 'if (!read) return false;', 'this tab\'s own frames are ignored'],
  ]],
  [presenceTest, 'two tabs see each other\'s pointer and typing, throttled, and nothing is sent while alone', presence, [
    ['    if (!viewers()) {\n      // Nobody else here right now', '    if (false) {\n      // Nobody else here right now', 'alone: the state is kept, not sent'],
  ]],
  ['scripts/test/desktop-tour.test.mjs', 'the built-in steps come in order and only when their app is here and the visitor can write', 'docs/tutorial/templates/desktop/tour.mjs', [
    ['.filter(step => { try { return !step.available || Boolean(step.available(ctx)); } catch { return false; } })', '.filter(() => true)', 'a reader without apps is only invited'],
  ]],
  // An observed window a viewer opened stays open across a reload, for that viewer only
  ['scripts/test/observed-window.test.mjs', 'a window a viewer chose to open stays open for that viewer after a reload, never for another viewer', 'docs/tutorial/templates/desktop/observed-window.mjs', [
    ["      try { store.setItem(keyOf(who), JSON.stringify(ids)); }", "      try { void ids; }", 'an opened window stays open after a reload'],
    ["  const keyOf = who => 'observed-opened:' + who;", "  const keyOf = () => 'observed-opened';", 'another viewer on this device chose nothing'],
  ]],
  ['scripts/test/observed-window.test.mjs', 'a process window nobody shows is not mounted; it mounts on first show with the latest window', 'docs/tutorial/templates/desktop/observed-window.mjs', [
    ['    runCommand(...args) { return ensure()?.runCommand?.(...args); },\n', '', 'shell.runCommand is not a function'],
  ]],
  // A recording is never live, is always titled as one, and plays only what the match sealed
  [recordingTest, 'a recording plays the frames the players saw, tick for tick, and every sealed digest matches', recording, [
    ['    live: false,\n  });\n}', '    live: value.live === true,\n  });\n}', 'a file that claims to be live is still a recording'],
    ['  return `Recording · ${recording.appTitle}', '  return `${recording.appTitle}', 'its title always says Recording'],
  ]],
  [recordingTest, 'an altered recording is caught: changed inputs differ from the sealed digests, a changed start is refused', recording, [
    ['        if (expected.get(t) !== got) { mismatch', '        if (false) { mismatch', 'caught at the end of the altered segment'],
    ['    if (recording.base.digest && engine.stateDigest() !== recording.base.digest) {', '    if (false) {', 'a start that is not the state its digest names is refused'],
  ]],
  [recordingTest, 'a match saved from the log (inline segments, a compacted tape file, the players\' marks) plays as it was played', recordingTape, [
    ['  const until = Math.min(sim.sealed * S, sim.split ?? Infinity);', '  const until = sim.sealed * S;', 'the recording stops where the replicas disagree'],
    ['    at.set(tick, at.has(tick) && at.get(tick) !== digest ? null : digest);', '    at.set(tick, digest);', 'a disputed digest is not kept'],
  ]],
  // UX3: the network indicator and Go offline (session.network.pause, never a stand-in)
  [netTest, 'the indicator says what the session reports, and claims nothing about reading it does not know', net, [
    ['const direct = online.filter(person => linked.has(person.device)).length;', 'const direct = online.length;', 'only people with a link count as direct'],
  ]],
  [netTest, 'the tally waits for every waiting write, and a reconnect with nothing waiting reports nothing', net, [
    ['      if (waiting > 0) return null;\n', '', 'two still on their way'],
  ]],
  [netTest, 'pausing takes the page off the network through session.network, and the indicator says what the status says', net, [
    ["  } else if (net === 'paused') {", '  } else if (false) {', 'paused takes the page off the network'],
  ]],
  [netTest, 'a session without network.pause is refused, never faked with setOnline', net, [
    ["export const canPauseNetwork = session => typeof session?.network?.pause === 'function' && typeof session.network.resume === 'function';",
      "export const canPauseNetwork = session => typeof session?.setOnline === 'function';", 'an older session cannot pause'],
  ]],
  // A journal line names the fact history names, never the write's intent id
  [journalTest, 'a journal line names the fact that ran its command, and its moment link opens that fact', domain, [
    ["...(typeof row.factId === 'string' ? {factId:row.factId} : {})", "...(typeof row.opId === 'string' ? {factId:row.opId} : {})",
      'a journal line keeps the fact id of its run'],
  ]],
  // The session chip's name contains the words the chip shows (WCAG 2.5.3 Label in Name; axe's label-content-name-mismatch)
  ['scripts/test/desktop-keys.test.mjs', 'the session chip is named with the words it shows, in a Shared and a Private VM, and its avatars add no words',
    'docs/tutorial/templates/desktop/desktop-a11y.mjs', [
      ['shared ? `${sessionChipLabel(true)} · ${here}`', 'shared ? `${here} · ${sessionChipLabel(true)}`', "a Shared VM chip's name starts with the words it shows"],
      ['`${sessionChipLabel(false)} · Share · saved in this browser`', '`${sessionChipLabel(false)} · saved in this browser · Share`', "a Private VM chip's name carries Private VM and Share together"],
    ]],
  ['scripts/test/desktop-keys.test.mjs', 'the session chip is named with the words it shows, in a Shared and a Private VM, and its avatars add no words',
    'docs/tutorial/templates/desktop/page.mjs', [
      ['          dot.dataset.initial = initial;', '          dot.dataset.initial = initial; dot.textContent = initial;', 'an avatar has no text of its own'],
    ]],
  // A stale shared save whose window has newer typing merges that snapshot (shared-gui.mjs `save`), not its first bytes
  ['scripts/test/shared-gui-stale-merge.test.mjs', 'a stale save with newer typing merges that snapshot with a concurrent edit, keeps nothing in recovery and reopens with both edits',
    'docs/tutorial/templates/desktop/shared-gui.mjs', [
      ['(mine.format || replay) && base', '(!newer && mine.format || replay) && base', 'the newer snapshot merges instead of going to recovery'],
      ['mine.bytes,theirs,{ordered:!!ordered}', 'bytes,theirs,{ordered:!!ordered}', 'the merge keeps the typing after the stale save'],
      ["'Merged · ')+mine.label;", "'Merged · ')+label;", 'the merge is named for the newer snapshot'],
    ]],
  // A trust claim is backed by a check of exactly what it labels: a result's badge reads its own fact,
  // never its topic's counts (trust-ui.mjs), and the words claim no more than the evidence
  ['scripts/test/desktop-trust-ui.test.mjs', "a result's badge reads its own fact, never its topic's counts: a run that names no fact is signed, not checked",
    'docs/tutorial/templates/desktop/trust-ui.mjs', [
      [': Promise.resolve(null));', ': Promise.resolve(demand.attestation(osTarget)));', "a run that names no fact is not marked by its topic's other steps"],
    ]],
  ['scripts/test/desktop-trust-ui.test.mjs', 'the trust words say only what is known: a direct drive entry may be an old command, and not everything ran here',
    'docs/tutorial/templates/desktop/trust-ui.mjs', [
      ["'a direct save (the Files app or an app), or a command older than the runs the OS keeps'", "'a direct save (the Files app or an app), not a shell command'",
        'a direct entry may be a command older than the kept runs'],
    ]],
  // A Verify that got no answer is not "nothing to check" (trust.mjs runVerify)
  ['scripts/test/trust.test.mjs', 'a Verify that got no answer is unavailable, never "nothing to check"', 'docs/tutorial/shared/helpers/trust.mjs', [
    ['  const unavailable = !answered && apps', '  const unavailable = session?.unavailable === true && apps', 'no answer is no evidence that nothing needed checking'],
  ]],
  // A recording is held to its match's ledger while the match is in the log, and says when it is not
  ['scripts/test/sim-recording.test.mjs', "a copy rewritten with its own digests agrees only with itself: it is held to the match's ledger while the match is in the log",
    'docs/tutorial/templates/desktop/sim-recording.mjs', [
      ['  const expected = ledger ?? new Map(recording.finals);', '  const expected = new Map(recording.finals);', "held to the match's ledger, the rewritten segment is caught"],
      ["  return against === 'match'\n    ? `Matches", "  return true\n    ? `Matches", 'agreeing with itself is not matching the match'],
    ]],
  // A simulation's Verify that compared no sealed digest verified nothing (sim-tape.mjs stretchCheck)
  ['scripts/test/sim-recording.test.mjs', "a simulation's Verify is verified only when a sealed digest was compared and all agreed",
    'docs/tutorial/templates/desktop/sim-tape.mjs', [
      ["outcome: wrong ? 'mismatch' : compared.length ? 'verified' : 'nothing'", "outcome: wrong ? 'mismatch' : 'verified'", 'a stretch where nothing was compared is not verified'],
    ]],
  // An observed tally reads verified only from a verified state, by the evidence it names
  ['scripts/test/verified-poll-view.test.mjs', 'a tally is shown as verified only from a verified state, by the evidence it names, and an attested one is never called verified by replay',
    'docs/tutorial/templates/verified-poll/view.mjs', [
      ["  if (!Object.hasOwn(VERIFIED, verified?.status ?? '') || !verified.result?.present) return null;", '  if (!verified?.status || !verified.result?.present) return null;',
        'a conflicting result is no tally to show'],
      ["  if (!['attested', 'replay', 'page-proof'].includes(verified.evidence)) return null;", '', 'a result of no named evidence is not called proved'],
    ]],
  ['scripts/test/verified-poll-view.test.mjs', 'a tally is shown as verified only from a verified state, by the evidence it names, and an attested one is never called verified by replay',
    'docs/tutorial/shared/helpers/verified-observations.mjs', [
      ["    case 'behind': return `${verifiedBy(state)}, but older", "    case 'behind': return `Verified, but older", 'an attested result is attested, never verified by replay'],
      ["      : state.evidence === 'replay' ? 'Verified by replay' : 'Verified';", "      : 'Verified by replay';", 'unnamed evidence is not called a replay'],
    ]],
  // The ledger that replaces a hand-kept mutation count (scripts/lib/mutation-ledger.mjs)
  ['scripts/test/mutation-ledger.test.mjs', 'a list that lost a mutation or a site fails its inventory; one that gained entries passes and says so', 'scripts/lib/mutation-ledger.mjs', [
    ['.filter(([key, count]) => (have[key] ?? 0) < count)', '.filter(([key, count]) => (have[key] ?? 0) === 0 && count > 0)', 'a mutation dropped from a site is refused'],
  ]],
  ['scripts/test/mutation-ledger.test.mjs', 'every declared mutation owes one detected verdict: a skipped, repeated, reordered or undetected one, or an empty run, fails', 'scripts/lib/mutation-ledger.mjs', [
    ['    if (at(owed, i) !== at(verdicts, i)) {', '    if (false) {', 'a mutation that never ran has no verdict'],
    ["  const other = verdicts.filter(v => v.outcome !== 'detected');\n  if (other.length)", '  const other = [];\n  if (other.length)', 'a survived mutation has no detected verdict'],
  ]],
  ['scripts/test/mutation-ledger.test.mjs', 'runLedger gives each declared mutation its verdict, in order, and fails a check that skips, survives or answers nothing', 'scripts/lib/mutation-ledger.mjs', [
    ["      if (outcome !== 'detected') throw new Error(`Mutation ", "      if (false) throw new Error(`Mutation ", 'a check that gives no detected verdict'],
    ['mutations.length === 0 ||', '', 'a site with no mutation runs only its baseline'],
  ]],
  // The Desktop e2e matrix passes a variant only on positive evidence (scripts/desktop-e2e-ci.mjs `verdict`)
  ['scripts/test/desktop-e2e-ci.test.mjs', 'a variant passes only when every declared test passed, cleanly, in the scenario it names', 'scripts/desktop-e2e-ci.mjs', [
    ['  if (signal) return {', '  if (false) return {', 'a run killed by a signal'],
    ['  if (!Number.isInteger(declared) || declared < 1) return {', '  if (false) return {', 'a test file that declares no test'],
    ['  if (!tap) return { ok: false,', '  if (!tap) return { ok: true,', 'a run with no TAP summary'],
    ["['fail', 'cancelled', 'skipped', 'todo'].filter(", "['fail', 'cancelled', 'todo'].filter(", 'a skipped test'],
    ['  if (tap.pass !== declared) return', '  if (false) return', 'fewer tests passing than declared'],
    ['  if (scenario && !tap.passed?.includes(scenario)) return', '  if (false) return', 'another scenario passing in its place'],
    ['  if (exit !== 0) return', '  if (false) return', 'a clean summary of a process that still exited non-zero'],
  ]],
  // The Notebook merges concurrent edits cell by cell (format-lens.mjs `keep`, `text`, `derived` and `merge`; ipynb-lens.mjs)
  [ipynbTest, 'merge: two edits to the same place in one cell keep both versions, the other one beside it and marked', formatLens, [
    ['  const refuse = spec.keep ? () => {} : reject;', '  const refuse = reject;', 'nothing goes to recovery'],
    ['      if (!merged && spec.keep) beside.push(keptBeside(id, m, spec));', '      if (false) beside.push(keptBeside(id, m, spec));', 'my version sits beside it, marked'],
  ]],
  [ipynbTest, 'merge: two edits to different lines of one cell merge line by line, and within a line character by character', formatLens, [
    ["    else if (text.has(field) && [bv, mv, tv].every(item => typeof item === 'string')) {", '    else if (false) {', 'either argument order gives the same bytes'],
    ['    while (k < B.length && (toMine[k] < 0 || toTheirs[k] < 0)) k++;', '    k = B.length;', 'edits on separate lines merge however they interleave'],
    ['  if (!b) return { value: ordered ? t + m : bothInserted(m, t), conflict: false };', '  if (!b) return { value: t, conflict: !ordered };', 'lines added at one place both stay'],
    ['  if (first.end > second.start || first.start === second.start || (first.end === second.start && second.start === second.end))', '  if (true)',
      'a line edited in two places merges by character'],
  ]],
  [ipynbTest, 'merge: runs follow their outputs; a run of a source changed meanwhile is kept and stale, concurrent runs keep the later', formatLens, [
    ['  if (fresh(gm) !== fresh(gt)) return fresh(gm) ? gm : gt;\n', '', 'a run of the merged source beats a later run of the old one'],
    ["  if (typeof x === 'number' && typeof y === 'number' && x !== y) return x > y ? a : b;", "  if (typeof x === 'number' && typeof y === 'number' && x !== y) return x < y ? a : b;", 'the later run'],
    ["  if (rule !== 'keys') return { value: larger(m, t, rule.latest) };", "  if (rule !== 'keys') return null;", 'the merge refuses nothing'],
  ]],
  [ipynbTest, 'merge: a cell added beside one deleted, and an edit or run against a delete', formatLens, [
    ['          if (spec.keep) result.set(id, m);\n', '', 'either argument order gives the same bytes'],
    ['      if (spec.keep) for (const field of spec.derived?.fields ?? []) delete copy[field];\n', '', 'a run alone does not outlive a delete'],
  ]],
  [ipynbTest, 'merge: a move and an edit of the same cell both apply; two moves of one cell settle the same way on every peer', formatLens, [
    ['value = ordered || mv > tv ? mv : tv;', 'value = ordered || mv < tv ? mv : tv;', 'the larger order key wins'],
  ]],
  [ipynbTest, 'merge: edits, runs and adds in different cells always merge, the same for either argument order', formatLens, [
    ['  const shared = item => spec.keep || T.get(item[key]) === item ? 0 : 1;', '  const shared = item => T.get(item[key]) === item ? 0 : 1;', 'either argument order gives the same bytes'],
  ]],
  // A cell's run is the process tree's record of it (kernel-runs.mjs): the notebook names the run, the host
  // reads its signer and fact there and compares the cell's outputs with the run's reply (notebook-host.mjs)
  ['scripts/test/notebook-host.test.mjs', "a cell's badge reads its run's record: the signer and fact come from the process tree, and its outputs are compared with the run's reply",
    'docs/tutorial/templates/desktop/notebook-host.mjs', [
      [": request.outputs !== run.reply ? 'differs' : ", ' : ', "a cell claiming Ada's run with other outputs is flagged"],
      [": request.source !== run.source ? 'earlier' : ", ' : ', 'the run\'s output, of an earlier version of the source'],
      ["factId: typeof run.fact === 'string' ? run.fact : null, mine, output });", 'factId: null, mine, output });', "the signer and fact are the run's, and the output is what it printed"],
      ['(myKey !== null && run.author === myKey)', 'false', "the run's signer is this device"],
    ]],
  ['scripts/test/desktop-trust-ui.test.mjs', "a cell's badge names the run's signer from its key and says whether the output is what the run printed",
    'docs/tutorial/templates/desktop/trust-ui.mjs', [
      ["  if (output === 'differs') {", "  if (output === 'differ') {", 'a forged output is flagged, whatever the run itself checked'],
      ['const who = signer ?? (signerKey ? name(signerKey) : null);', 'const who = signer;', "the signer is named from the run's key"],
    ]],
  [ipynbTest, 'a notebook has one canonical spelling, keyed by cell id', ipynbLens, [
    ['    for (let k = i; k < j; k++) out.push({ ...cells[k], order: fresh[k - i] });', '    for (let k = i; k < j; k++) out.push(cells[k]);', 'a file without order keys is placed in page order'],
  ]],
  [ipynbTest, 'export writes nbformat 4.5 with the kernel record under metadata.chronolog', ipynbLens, [
    ['      const ran = cell.run ?? run;', '      const ran = cell.run;', 'an exported file reads back as the same document'],
  ]],
  [ipynbTest, 'history labels name cells by position: ran, edited, added, deleted, moved', ipynbLens, [
    ['    if (!changed.size) continue;\n', '', 'a new order key alone is a move'],
  ]],
  ['scripts/test/shared-gui-stale-merge.test.mjs', 'a stale notebook save that changed the same line of a cell keeps both versions in the notebook, not in recovery',
    'docs/tutorial/templates/desktop/shared-gui.mjs', [
      [":mergedNotice(merged)};", ":'Independent edits merged.'};", 'the notice says both versions are kept'],
    ]],
  // `cargo add` says exactly what it checked of a crate (pkg-registry.mjs cargoCheckText, shell-window.mjs)
  ['scripts/test/cargo-add-check.test.mjs', 'cargo add says what it checked: the index checksum it compared, the store entry it linked, or that the index had none',
    'docs/tutorial/shared/helpers/pkg-registry.mjs', [
      ["verification: !resolved.cksum ? 'none' : linkedFromStore ? 'store' : 'index',", "verification: linkedFromStore ? 'store' : 'index',", 'an index with no checksum verifies nothing'],
      ["verification: !resolved.cksum ? 'none' : linkedFromStore ? 'store' : 'index',", "verification: !resolved.cksum ? 'none' : 'index',", 'a store hit is not verified against the index now'],
      ['`SHA-256 ${sha}, from the local store (checked when first fetched)`', '`SHA-256 ${sha} verified against the index`', 'a store hit says it came from the store'],
      ["      : 'index has no checksum: not verified';", '      : `SHA-256 ${sha} verified against the index`;', 'a crate with no index checksum says it is not verified'],
      ["[count('none'), 'not verified: the index has no checksum']", "[0, 'not verified: the index has no checksum']", 'a dependency with no index checksum says it is not verified'],
    ]],
  ['scripts/test/cargo-add-check.test.mjs', 'cargo add says what it checked: the index checksum it compared, the store entry it linked, or that the index had none',
    'docs/tutorial/templates/desktop/shell-window.mjs', [
      ['lines.push(...cargoAddLines(info));', 'lines.push(`+ ${info.name} (SHA-256 ${info.sha256.slice(0, 12)} verified)`);', 'the terminal prints the line that names the check'],
    ]],
  // A recording of another window is held to that window's sealed digests while the window is in the log (sim-tape.mjs recordedMatch)
  ['scripts/test/sim-recording.test.mjs', "a recording of another window is held to that window's sealed digests while the window is in the log, and says so when it is not",
    'docs/tutorial/templates/desktop/sim-tape.mjs', [
      ['  const other = windowOf(recording.windowId);', '  const other = null;', "another open window's recording is held to that window's record"],
      ['other.appName === appId ? other : null;', 'true ? other : null;', "a window of another app is not this recording's match"],
      ['  return other?.sim && other.id === recording.windowId &&', '  return other && other.id === recording.windowId &&', 'a window with no match has no ledger'],
      ['other.id === recording.windowId && other.appName', 'other.appName', 'a record under another id is not the recorded window'],
    ]],
  ['scripts/test/sim-recording.test.mjs', "a recording of another window is held to that window's sealed digests while the window is in the log, and says so when it is not",
    'docs/tutorial/templates/desktop/recording-ui.mjs', [
      ['recordedMatch(recording, { current, windowOf, appId: app.id })', 'recordedMatch(recording, { current, appId: app.id })', 'the recording buttons look the match up'],
    ]],
  ['scripts/test/sim-recording.test.mjs', "a recording of another window is held to that window's sealed digests while the window is in the log, and says so when it is not",
    'docs/tutorial/templates/desktop/simulation-view.mjs', [
      ['adopt, windowOf,\n', 'adopt,\n', 'the simulation window passes it to the recording buttons'],
    ]],
  ['scripts/test/sim-recording.test.mjs', "a recording of another window is held to that window's sealed digests while the window is in the log, and says so when it is not",
    'docs/tutorial/templates/desktop/shared-gui.mjs', [
      ['adopt: recording => launch(app, null, null, { recording }),\n            windowOf,\n', 'adopt: recording => launch(app, null, null, { recording }),\n', 'the shared GUI passes it to the simulation window'],
    ]],
  ['scripts/test/sim-recording.test.mjs', "a recording of another window is held to that window's sealed digests while the window is in the log, and says so when it is not",
    'docs/tutorial/templates/desktop/page.mjs', [
      ['windowOf:id=>snapshot.wm?.list?.find(w=>w.id===id)??null,', '', 'the page names the log window list as the look-up'],
    ]],
  // A notebook asks for its trust badges again when what this browser checked changes (notebook-host.mjs trustEpoch, createTrustWatch; demand.mjs onChecked)
  ['scripts/test/notebook-trust-refresh.test.mjs', 'what this browser checked changing reaches a notebook window as a higher trustEpoch in the status it holds',
    'docs/tutorial/templates/desktop/notebook-host.mjs', [
      ['    trustEpoch++;\n    kernelFor.notifyProcessChange();', '    kernelFor.notifyProcessChange();', 'a window is told what this browser checked has changed'],
      ['return { ...(await kernelStatus(mode, pid, winId)), trustEpoch };', 'return await kernelStatus(mode, pid, winId);', 'a window with no kernel yet is told the epoch too'],
      ['running: currentRunner(mode, null, winId), trustEpoch,', 'running: currentRunner(mode, null, winId),', 'a window with no kernel yet is told the epoch too'],
    ]],
  ['scripts/test/notebook-trust-refresh.test.mjs', 'a Verify or proof check ending, or a folded step this browser ran or checked, tells the notebook; a claimed step does not',
    'docs/tutorial/templates/desktop/notebook-host.mjs', [
      ['    trustWatch?.poke();\n', '', 'a step this browser ran again changes the badges that read it'],
      ['checks?.onChecked?.(() => trustWatch?.checked());', 'checks?.onChecked?.(() => {});', 'a Verify that ends tells the notebook, found or not'],
    ]],
  ['scripts/test/notebook-trust-refresh.test.mjs', 'a Verify or proof check ending, or a folded step this browser ran or checked, tells the notebook; a claimed step does not',
    'docs/tutorial/templates/desktop/page.mjs', [
      ['      checks: { costs: () => demand.costs(), onChecked: fn => demand.onChecked(fn) },\n', '', 'the page hands the notebook host its checks'],
    ]],
  ['scripts/test/notebook-trust-refresh.test.mjs', 'the watch looks once the log has been quiet, only at what a badge reads, and never before it has a baseline',
    'docs/tutorial/templates/desktop/notebook-host.mjs', [
      ["const CHECK_COUNTERS = ['executedSteps', 'verifiedSteps',", "const CHECK_COUNTERS = ['executedSteps',", 'verifiedSteps: a badge reads it'],
      ["'overturnedSteps', 'pendingSteps'];", "'overturnedSteps', 'pendingSteps', 'trustedSteps'];", 'trustedSteps: no badge reads it'],
      ['if (was !== null && was !== now && !stopped) onChange();', 'if (was !== now && !stopped) onChange();', 'pokes while the log changes are one look, and the first look is a baseline'],
      ['      onChange();\n      // What the check changed', '      // What the check changed', 'a check that ended tells at once'],
      ['void read().then(now => { mark = now; }, () => {});', 'void 0;', 'what the check changed is read once, not told again'],
    ]],
  ['scripts/test/demand.test.mjs', 'a Verify or proof check ending tells onChecked, found or failed, from a view or without one; the answer is passed on',
    'docs/tutorial/shared/helpers/demand.mjs', [
      ['verify: target => afterCheck(() => backend().verify(target)),', 'verify: target => backend().verify(target),', 'a Verify without a view ended'],
      ['target ? afterCheck(() => backend().verify(target)) : null', 'target ? backend().verify(target) : null', "a view's Verify ended"],
      ['checkProof: target => afterCheck(() => backend().checkProof?.(target) ?? Promise.resolve({ checked: 0, failed: 0, unavailable: true })),',
        'checkProof: target => backend().checkProof?.(target) ?? Promise.resolve({ checked: 0, failed: 0, unavailable: true }),', 'a proof check ended'],
      ['Promise.resolve(work()).finally(() => {', 'Promise.resolve(work()).then(() => {', "Verify's answer is passed on"],
    ]],
  // DESKTOP_A11Y's axe-core run: a window title keeps 4.5:1 on its title bar in every state (an unfocused one was dimmed with
  // opacity, 3.86:1 in the light theme), and the audit reads the page only once it has stopped moving
  ['scripts/test/desktop-design.test.mjs', 'a window title keeps 4.5:1 on its title bar in every state: focused or not, in both themes, with and without more contrast',
    'docs/tutorial/templates/desktop/index.html', [
      ['.wm-window:not(.focused) .wm-title { color: var(--deck-muted); }', '.wm-window:not(.focused) :is(.wm-title, .wm-titlebar .app-icon) { opacity: .62; }', 'an unfocused title is not dimmed with opacity'],
      ['.wm-window:not(.focused) .wm-title { color: var(--deck-muted); }', '.wm-window:not(.focused) .wm-title { color: var(--deck-line-strong); }', "an unfocused window's title keeps 4.5:1 on its title bar"],
      ['background: linear-gradient(var(--deck-surface), var(--deck-surface-2));', 'background: linear-gradient(var(--deck-surface), var(--mint));', "a focused window's title keeps 4.5:1 on its title bar"],
      ['.welcome-bar .wm-title { flex: 0 1 auto; color: var(--deck-ink); }', '.welcome-bar .wm-title { flex: 0 1 auto; color: var(--deck-subtle); }', 'the Welcome title is the plain ink'],
    ]],
  ['scripts/test/desktop-a11y-audit.test.mjs', 'the audit waits for the animations that end, leaves the ones that never end, and paints two frames before it reads',
    'scripts/test/browser/desktop-a11y-audit.mjs', [
      ['Number.isFinite(animation.effect?.getComputedTiming().endTime));', 'true);', 'it says what it waited for'],
      ['requestAnimationFrame(() => requestAnimationFrame(resolve))', 'requestAnimationFrame(resolve)', 'two frames are painted after the last animation'],
    ]],
  ['scripts/test/desktop-a11y-audit.test.mjs', 'axe runs only after the page has settled, and a contrast finding says which colours axe read',
    'scripts/test/browser/desktop-a11y-audit.mjs', [
      ['const { waited, left } = await settle(target);', 'const { waited, left } = { waited: [], left: 0 };', 'axe runs after the page has settled'],
      ['${Number(data.contrastRatio).toFixed(2)}:1', '${Number(data.contrastRatio).toFixed(0)}:1', 'the finding is logged with the colours axe read'],
    ]],
];
export const inputs = ['docs/tutorial/templates/desktop', 'docs/tutorial/templates/verified-poll', 'docs/tutorial/shared/helpers', 'tools/cli/lib', 'contract', 'session', 'scripts/test/helpers', 'scripts/test/page-log-fixture.mjs',
  'node_modules/@chronolog/wasm-os',
  'scripts/fill-shared-images.mjs', 'scripts/lib', 'scripts/test/browser/dist-provenance.mjs', 'scripts/desktop-e2e-ci.mjs',
  // The design test's contrast helper and the audit it and its test read
  'docs/tutorial/shared/ui', 'scripts/test/browser/desktop-a11y-audit.mjs'];
// The committed counts the list above must still satisfy (scripts/lib/mutation-ledger.mjs):
// node scripts/desktop-mutations.mjs --update-inventory records the list's current counts
export const inventory = 'scripts/desktop-mutations.inventory.json';

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

if (import.meta.main ?? process.argv[1] === import.meta.filename) {
  const root = resolve(import.meta.dirname, '..');
  // With --update-inventory only the inventory is rewritten; otherwise the list is checked against it first
  if (!useInventory(sites, join(root, inventory))) {
    const cwd = mkdtempSync(join(root, '.desktop-mutations-'));
    try {
      for (const path of new Set([...inputs, ...sites.map(([file]) => file)])) cpSync(join(root, path), join(cwd, path), { recursive: true });
      const run = (file, name) => spawnSync(process.execPath, ['--test', '--test-reporter=spec', `--test-name-pattern=^${escape(name)}$`, file],
        { cwd, encoding: 'utf8', timeout: 120_000 });
      const owed = owedVerdicts(sites).length;
      // Every declared mutation must end with a detected verdict (runLedger fails a skipped or undetected one)
      const detected = await runLedger(sites, {
        site(file, name, path) {
          const target = join(cwd, path);
          const clean = run(file, name);
          assert.equal(clean.status, 0, 'Baseline failed: ' + name + '\n' + clean.stdout + clean.stderr);
          assert.match(clean.stdout, /pass 1\b/u, 'Baseline ran no test: ' + name);
          return { file, name, target, source: readFileSync(target, 'utf8') };
        },
        mutation({ file, name, target, source }, { from, to, witness }) {
          assert.ok(from !== to && source.split(from).length === 2, 'Missing or ambiguous mutation ' + from);
          writeFileSync(target, source.replace(from, () => to));
          const result = run(file, name);
          writeFileSync(target, source);
          assert.ok(result.status !== 0 && /fail 1\b/u.test(result.stdout) && result.stdout.includes(witness),
            'Survived or failed for the wrong reason: ' + from + '\n' + result.stdout.slice(-2000));
          return 'detected';
        },
      }, (n, path, _from, witness) => console.log(`Detected ${n} of ${owed}`, path, '→', witness));
      console.log(`All ${detected} declared mutations detected`);
    } finally {
      rmSync(cwd, { force: true, recursive: true });
    }
  }
}

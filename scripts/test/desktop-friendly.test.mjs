// Failures in plain words on the Desktop (docs/tutorial/templates/desktop/friendly-failures.mjs):
// a terminal block gains the OS's explanation and real suggestions, a program's own error output is
// kept, and a thrown refusal reads the same whatever engine threw it.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  formatBytes, friendlyBlock, friendlyError, friendlyTerminal, jobFailure, MISSING_COMMAND_FALLBACK, pendingSync, procFailureReason, needsFriendly, receivedSince, SHELL_BUILTINS, wheelhouseReader,
} from '../../docs/tutorial/templates/desktop/friendly-failures.mjs';
import { createOfflineGrace } from '../../docs/tutorial/templates/desktop/offline-grace.mjs';

const plain = text => text.replace(/\x1b\[[0-9;]*m/gu, '');
const context = {
  commands: () => [...SHELL_BUILTINS, 'python3', 'python', 'py', 'sqlite3'],
  wheels: async () => ['numpy', 'pandas', 'pillow'],
  canInstall: () => true,
};

test('command not found: the shell line stays and real suggestions follow', async () => {
  const block = { command: 'pyhton x.py', text: 'sh: pyhton: command not found\n', error: true };
  const out = await friendlyBlock(block, context);
  assert.equal(plain(out.text), 'sh: pyhton: command not found\nDid you mean python?\nDid you mean python3?');
  const wheel = await friendlyBlock({ text: 'sh: numpy: command not found', error: true }, context);
  assert.match(plain(wheel.text), /numpy is a Python package\. Install it with pip install numpy/u);
  // Nearest rejected: nothing close and no wheel adds nothing.
  const none = { text: 'sh: frobnicate: command not found', error: true };
  assert.equal(await friendlyBlock(none, context), none);
});

test('a time limit (SIGXCPU, status 152) reads in DX19’s words', async () => {
  const out = await friendlyBlock({ text: '[py-1a2b3] exited with status 152', error: true, meta: 'job' }, context);
  assert.match(plain(out.text), /This program reached its time limit\. Press Ctrl-C to stop a running job/u);
  const line = await friendlyBlock({ text: 'sh: python3: CPU time limit exceeded\n', error: true }, context);
  assert.match(plain(line.text), /reached its time limit/u);
  // Status 1 is an ordinary failure: the program's own output is kept as it is.
  const ordinary = { text: '[py-1a2b3] exited with status 1', error: true };
  assert.equal(await friendlyBlock(ordinary, context), ordinary);
});

test('an OS refusal code is replaced by plain words, with the code kept on a dim line', async () => {
  const out = await friendlyBlock({ text: 'os:write_denied', error: true, meta: 'refused' }, context);
  assert.equal(plain(out.text), 'You cannot change files here. Open a private terminal to work on your own copy, or ask the owner or an admin of this page.\nos:write_denied');
  // A program that prints a code-like word among its own output keeps its output.
  const own = { text: 'error: could not open file\nos:write_denied', error: true };
  assert.equal(await friendlyBlock(own, context), own, 'a program’s own output is kept');
});

test('a missing module suggests pip only for a wheel the image has', async () => {
  const out = await friendlyBlock({ text: "Traceback...\nModuleNotFoundError: No module named 'PIL'", error: true }, context);
  assert.match(plain(out.text), /PIL is not installed yet\. Install it: pip install pillow$/u);
  const none = { text: "ModuleNotFoundError: No module named 'sklearn'", error: true };
  assert.equal(await friendlyBlock(none, context), none);
});

test('a thrown refusal reads the same whatever engine threw it; the page’s own codes too', () => {
  const a = friendlyError(Object.assign(new RangeError('Maximum call stack size exceeded'), { code: 'vm:stack_exhausted' }));
  const b = friendlyError(Object.assign(new Error('too much recursion'), { code: 'vm:stack_exhausted' }));
  assert.deepEqual(a, b);
  assert.equal(friendlyError(new Error('vfs_write_rejected:vfs:version_conflict')).kind, 'conflict');
  assert.equal(friendlyError(new Error('OS_EXEC_REFUSED:proc:compute_denied')).title, 'Only people the owner allows may run this program’s next step.');
  assert.equal(friendlyError(new Error('Something odd')), null);
});

test('a write waiting for new access keys reads as a pending state, never a failed sync', async () => {
  const { diagnosticFinding } = await import('../../session/diagnostics.mjs');
  for (const syncError of ['EPOCH_EXPIRED: EPOCH_EXPIRED: a reader of g@1 lost read before 21000; start the next epoch and rewrap', 'EPOCH_ROTATION_REQUIRED']) {
    assert.equal(pendingSync(syncError), true);
    assert.deepEqual(friendlyError(new Error(syncError)), { title: 'Updating access keys…', next: 'Your changes are saved and go out in a moment.', code: syncError.split(':')[0], kind: 'pending' });
    const state = diagnosticFinding('SYNC_FAILED', { state: { online: true, syncError } }).state;
    assert.equal(state.keysUpdating, true);
    assert.equal(state.syncFailed, undefined);
  }
  // Any other sync error is still a failure
  assert.equal(pendingSync('INGRESS_RATE_LIMITED: wait'), false);
  assert.equal(pendingSync(null), false);
  assert.equal(diagnosticFinding('SYNC_FAILED', { state: { syncError: 'UNAUTHORIZED: no' } }).state.syncFailed, true);
});

test('blocks that need nothing are appended at once, in order', () => {
  const appended = [];
  friendlyTerminal({ text: 'hello' }, block => appended.push(block), context);
  assert.deepEqual(appended, [{ text: 'hello' }]);
  assert.equal(needsFriendly({ text: 'ok' }), false);
  assert.equal(needsFriendly({ text: 'x', error: true }), true);
});

test('command not found is printed immediately: sync hints attach without calling wheels(), async wheels/fallback run only when nothing sync matched', async () => {
  let wheelsCalls = 0;
  const trackingContext = {
    commands: () => [...SHELL_BUILTINS, 'python3', 'python', 'nano', 'npm', 'pip', 'cargo'],
    wheels: () => { wheelsCalls++; return Promise.resolve(['numpy']); },
    canInstall: () => true,
  };
  // Typo and semantic hints attach synchronously in a single append without calling wheels().
  for (const [cmd, expected] of /** @type {[string, RegExp][]} */ ([
    ['pyhton', /Did you mean python\?/u],
    ['vim', /Use nano <file>.*File Explorer/u],
    ['apt', /npm install <pkg>, pip install <pkg> or cargo add <crate>/u],
    ['htop', /Process Manager/u],
    ['sudo', /without sudo/u],
    ['man', /--help.*help/u],
  ])) {
    const appended = [];
    friendlyTerminal({ command: cmd, text: `sh: ${cmd}: command not found\n`, error: true }, b => appended.push(b), trackingContext);
    assert.equal(appended.length, 1, `${cmd} appends synchronously in one block`);
    assert.match(plain(appended[0].text), expected, cmd);
  }
  assert.equal(wheelsCalls, 0, 'synchronous hints never spawn wheelhouse lookup');

  // When nothing synchronous matches, output is printed immediately and wheelhouse lookup runs asynchronously.
  let resolveWheels;
  const slowContext = {
    commands: () => [...SHELL_BUILTINS, 'python3', 'python'],
    wheels: () => new Promise(r => { resolveWheels = r; }),
    canInstall: () => true,
  };
  const appended = [];
  const block = { command: 'numpy', text: 'sh: numpy: command not found\n', error: true };
  const pending = friendlyTerminal(block, b => appended.push(b), slowContext);
  assert.equal(appended.length, 1);
  assert.equal(appended[0], block);
  resolveWheels(['numpy']);
  await pending;
  assert.equal(appended.length, 2);
  assert.match(plain(appended[1].text), /numpy is a Python package\. Install it with pip install numpy/u);

  // Unknown command with no wheel match gets the clean fallback discovery hint.
  const unknownAppended = [];
  await friendlyTerminal({ command: 'frobnicate', text: 'sh: frobnicate: command not found\n', error: true }, b => unknownAppended.push(b), {
    commands: () => [...SHELL_BUILTINS],
    wheels: async () => [],
    canInstall: () => true,
  });
  assert.equal(unknownAppended.length, 2);
  assert.equal(plain(unknownAppended[1].text), MISSING_COMMAND_FALLBACK);
});

test('multi-word prefixed and wrapped authority/runtime errors translate into plain English while multi-line program output stays intact', () => {
  const auth = friendlyError(new Error('AUTHORITY_UNAUTHORIZED: defining a role needs govern'));
  assert.equal(auth.kind, 'denied');
  assert.match(auth.code, /^AUTHORITY_UNAUTHORIZED\b/u);

  const wrapped = friendlyError(new Error('Command status unknown (sh:1:abc). Check history before retrying. GUEST_RATE_LIMITED: try later'));
  assert.equal(wrapped.kind, 'unavailable');
  assert.match(wrapped.code, /\bGUEST_RATE_LIMITED\b/u);

  const appended = [];
  friendlyTerminal({ text: 'AUTHORITY_UNAUTHORIZED: write denied', error: true, meta: 'error' }, b => appended.push(b), context);
  assert.match(plain(appended[0].text), /do not have permission/u);
  assert.match(plain(appended[0].text), /AUTHORITY_UNAUTHORIZED: write denied/u);

  const prog = [];
  const multiLine = { text: 'error: could not open file\nos:write_denied', error: true };
  friendlyTerminal(multiLine, b => prog.push(b), context);
  assert.equal(prog[0], multiLine, 'multi-line program output is preserved untouched');
});

test('the wheelhouse is read once (direct VFS text or legacy run), and a failed read means no pip suggestions', async () => {
  let runs = 0;
  const read = wheelhouseReader(async () => { runs++; return { ok: true, stdout: JSON.stringify({ wheels: [{ file: 'numpy-2.3.1-cp313-cp313-wasi_0_0_0_wasm32.whl' }] }) }; });
  assert.deepEqual(await read(), ['numpy']);
  assert.deepEqual(await read(), ['numpy']);
  assert.equal(runs, 1);
  let directReads = 0;
  const direct = wheelhouseReader(async () => { directReads++; return JSON.stringify({ wheels: [{ file: 'pillow-11.0.0-py3-none-any.whl' }] }); });
  assert.deepEqual(await direct(), ['pillow']);
  assert.deepEqual(await direct(), ['pillow']);
  assert.equal(directReads, 1);
  assert.deepEqual(await wheelhouseReader(async () => ({ ok: false, stdout: '' }))(), []);
  assert.deepEqual(await wheelhouseReader(async () => null)(), []);
  assert.deepEqual(await wheelhouseReader(async () => { throw new Error('offline'); })(), []);
});

test('a short drop reconnects without a change on screen; a long one shows Offline, then the sync', () => {
  let t = 0;
  const timers = [];
  const grace = createOfflineGrace({ graceMs: 8000, now: () => t, schedule: (fn, ms) => timers.push({ fn, at: t + ms }) - 1, cancel: () => {} });
  const direct = { state: 'direct', label: 'Direct · 1 person' };
  const offline = { state: 'offline', label: 'Offline · 2 changes waiting' };
  assert.equal(grace.pill(direct), direct);
  t = 1000;
  assert.deepEqual(grace.pill(offline, () => {}), { ...direct, reconnecting: true }, 'a drop keeps what the pill showed');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].at, 9000);
  t = 4000;
  assert.equal(grace.pill(direct), direct);
  assert.equal(grace.quiet(), true, 'a short drop syncs without a toast');
  t = 10_000;
  grace.pill(offline, () => {});
  t = 18_000;
  assert.equal(grace.pill(offline), offline, 'after the grace the pill says Offline');
  t = 30_000;
  grace.pill(direct);
  assert.equal(grace.quiet(), false, 'a long drop ends with the synced toast');
  // A page that opens offline says so at once; a paused sync is the person's choice and shows at once.
  const fresh = createOfflineGrace({ now: () => 0, schedule: () => 0, cancel: () => {} });
  assert.equal(fresh.pill(offline), offline);
  const paused = { state: 'paused', label: 'Host sync paused' };
  assert.equal(createOfflineGrace({ now: () => 0 }).pill(paused), paused);
});

test('cold content shows the bytes that really arrived, and nothing when none did', async () => {
  const counts = [{ nodeBytes: 1000, checkpointBytes: 0 }, { nodeBytes: 1000, checkpointBytes: 0 },
    { nodeBytes: 1000 + 2_200_000, checkpointBytes: 0 }, { nodeBytes: 2_201_000, checkpointBytes: 300_000 }];
  const received = receivedSince(() => counts.shift());
  assert.equal(await received(), null, 'the first read is the start');
  assert.equal(await received(), null, 'nothing arrived yet');
  assert.equal(await received(), 2_200_000);
  assert.equal(await received(), 2_500_000);
  assert.equal(formatBytes(2_200_000), '2.1 MB');
  assert.equal(formatBytes(340 * 1024), '340 KB');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(await receivedSince(() => { throw new Error('no worker'); })(), null);
  assert.equal(await receivedSince(() => undefined)(), null);
});

test('job startup explains a nested WASI failure and preserves its original code', () => {
  const code = 'proc:wasi:run_failed';
  assert.equal(friendlyError(code).kind, 'internal');
  assert.equal(friendlyError(code).code, code);
  const rollback = { outcome: 'rejected', reason: 'ATOMIC_FACT_ROLLED_BACK' };
  const failed = { outcome: 'rejected', reason: code };
  assert.equal(procFailureReason([rollback, failed]), code);
  assert.equal(procFailureReason([rollback]), rollback.reason);
  assert.equal(procFailureReason([]), 'local_proc_refused');
  const error = jobFailure(code);
  assert.equal(error.code, code);
  assert.match(error.message, /program stopped.*\nproc:wasi:run_failed/u);
  assert.equal(jobFailure('odd').message, 'odd');
});

test('place conflicts explain a recovery instead of a generic window failure, never in terms of seats', () => {
  assert.match(friendlyError('wm:already_seated').next, /Resume/);
  assert.match(friendlyError('wm:seat_changed').next, /Players/);
  assert.equal(friendlyError('wm:seat_taken').title, 'Someone else joined first.');
  for (const code of ['wm:already_seated', 'wm:seat_changed', 'wm:seat_taken']) {
    const { title, next } = friendlyError(code);
    assert.doesNotMatch(title + ' ' + next, /\bseats?\b|\bP\d+\b/iu, code);
  }
});

test('Cloudflare Worker cross-request promise errors translate into a calm plain-English notice', () => {
  const raw = 'Workspace sync failed. This promise was created by a request that has since ended, so it can never settle. With the handle_cross_request_promise_resolution compatibility flag...';
  const explained = friendlyError(raw);
  assert.ok(explained);
  assert.match(explained.title, /Workspace sync hiccuped/u);
  assert.doesNotMatch(explained.title + explained.next, /handle_cross_request_promise_resolution/u);
});

test('429 do_daily_quota_exceeded is non-transient on boot and translates into plain English', async () => {
  const { transientOpenError } = await import('../../session/browser.mjs');
  const { fetchBootResponse } = await import('../../docs/tutorial/shared/helpers/boot-fetch.mjs');
  const quotaErr = Object.assign(new Error('Daily page service quota reached.'), { code: 'do_daily_quota_exceeded', status: 429, transient: false });
  assert.equal(transientOpenError(quotaErr), false, 'daily quota exceeded does not spin forever on Connecting');
  assert.equal(transientOpenError(Object.assign(new Error('rate limited'), { code: 'rate_limited', status: 429 })), true, 'ordinary short rate_limited still retries');
  assert.match(friendlyError(quotaErr).title, /Daily page service quota reached/u);
  const res429 = new Response(JSON.stringify({ error: { code: 'do_daily_quota_exceeded', message: 'Daily page service quota reached.' } }), { status: 429, headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(fetchBootResponse('https://example.test/config', {}, { fetch: async () => res429 }),
    (/** @type {import('./helpers/present.mjs').Thrown} */ err) => err.code === 'do_daily_quota_exceeded' && err.transient === false && err.status === 429);
});

test('shared @tendriller/core/limits classifies hard quotas vs burst limits and parses 80%/95% warning headers', async () => {
  const {
    classifyLimitError,
    formatQuotaWarning,
    parseQuotaWarning,
    formatLimitNotice,
  } = await import('../../contract/limits.mjs');

  const hard = classifyLimitError({
    error: {
      code: 'do_daily_quota_exceeded',
      message: 'Daily page service quota reached.',
      scope: 'account',
      metric: 'do_daily_requests',
      used: 15000,
      limit: 15000,
      resetsAt: '2026-12-18T00:00:00.000Z',
      actionUrl: '/_tendril/manage',
    },
  }, { status: 429, headers: { 'Retry-After': '3600' } });
  assert.equal(hard?.kind, 'hard-quota');
  assert.equal(hard?.transient, false);
  assert.equal(hard?.metric, 'do_daily_requests');
  assert.equal(hard?.used, 15000);
  assert.equal(hard?.limit, 15000);
  assert.equal(hard?.retryAfterMs, 3_600_000);

  const burst = classifyLimitError({ error: { code: 'page_rate_limited', message: 'Slow down' } }, { status: 429, headers: { 'Retry-After': '5' } });
  assert.equal(burst?.kind, 'rate-limit');
  assert.equal(burst?.transient, true);
  assert.equal(burst?.retryAfterMs, 5000);

  const hdr = formatQuotaWarning({ level: 80, metric: 'do_daily_requests', used: 12000, limit: 15000, pct: 80, resetsAt: '2026-12-18T00:00:00.000Z' });
  const parsed = parseQuotaWarning(hdr);
  assert.equal(parsed?.level, 80);
  assert.equal(parsed?.pct, 80);
  assert.equal(parsed?.used, 12000);
  assert.equal(parsed?.limit, 15000);

  const ownerCopy = formatLimitNotice(hard, { isOwner: true });
  assert.equal(ownerCopy.actionLabel, 'Manage plan');
  assert.equal(ownerCopy.actionUrl, '/_tendril/manage');
  const guestCopy = formatLimitNotice(hard, { isOwner: false });
  assert.equal(guestCopy.actionLabel, null);
});

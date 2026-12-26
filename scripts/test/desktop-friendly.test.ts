// Failures in plain words on the Desktop (docs/tutorial/templates/desktop/friendly-failures.ts):
// a terminal block gains the OS's explanation and real suggestions, a program's own error output is
// kept, and a thrown refusal reads the same whatever engine threw it.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  friendlyBlock, friendlyError, friendlyTerminal, MISSING_COMMAND_FALLBACK, pendingSync, SHELL_BUILTINS,
  type TerminalBlock,
} from '../../docs/tutorial/templates/desktop/friendly-failures.ts';
import { createOfflineGrace } from '../../docs/tutorial/templates/desktop/offline-grace.ts';
import type { Thrown } from './helpers/present.ts';

const plain = (text: string): string => text.replace(/\x1b\[[0-9;]*m/gu, '');
const context = {
  commands: () => [...SHELL_BUILTINS, 'python3', 'python', 'py', 'sqlite3'],
  wheels: async () => ['numpy', 'pandas', 'pillow'],
  canInstall: () => true,
};

test('an OS refusal code is replaced by plain words, with the code kept on a dim line', async () => {
  const out = await friendlyBlock({ text: 'os:write_denied', error: true, meta: 'refused' }, context);
  assert.equal(plain(out.text ?? ''), 'You cannot change files here. Open a private terminal to work on your own copy, or ask the owner or an admin of this page.\nos:write_denied');
  // A program that prints a code-like word among its own output keeps its output.
  const own = { text: 'error: could not open file\nos:write_denied', error: true };
  assert.equal(await friendlyBlock(own, context), own, 'a program’s own output is kept');
});

test('a missing module suggests pip only for a wheel the image has', async () => {
  const out = await friendlyBlock({ text: "Traceback...\nModuleNotFoundError: No module named 'PIL'", error: true }, context);
  assert.match(plain(out.text ?? ''), /PIL is not installed yet\. Install it: pip install pillow$/u);
  const none = { text: "ModuleNotFoundError: No module named 'sklearn'", error: true };
  assert.equal(await friendlyBlock(none, context), none);
});

test('a write waiting for new access keys reads as a pending state, never a failed sync', async () => {
  const { diagnosticFinding } = await import('../../session/diagnostics.ts');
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

test('command not found is printed immediately: sync hints attach without calling wheels(), async wheels/fallback run only when nothing sync matched', async () => {
  let wheelsCalls = 0;
  const trackingContext = {
    commands: () => [...SHELL_BUILTINS, 'python3', 'python', 'nano', 'npm', 'pip', 'cargo'],
    wheels: () => { wheelsCalls++; return Promise.resolve(['numpy']); },
    canInstall: () => true,
  };
  // Typo and semantic hints attach synchronously in a single append without calling wheels().
  const syncCases: [string, RegExp][] = [['pyhton', /Did you mean python\?/u], ['vim', /Use nano/u]];
  for (const [cmd, expected] of syncCases) {
    const appended: TerminalBlock[] = [];
    friendlyTerminal({ command: cmd, text: `sh: ${cmd}: command not found\n`, error: true }, b => appended.push(b), trackingContext);
    assert.equal(appended.length, 1, `${cmd} appends synchronously in one block`);
    assert.match(plain(appended[0].text ?? ''), expected, cmd);
  }
  assert.equal(wheelsCalls, 0, 'synchronous hints never spawn wheelhouse lookup');

  // When nothing synchronous matches, output is printed immediately and wheelhouse lookup runs asynchronously.
  let resolveWheels: ((list: string[]) => void) | undefined;
  const slowContext = {
    commands: () => [...SHELL_BUILTINS, 'python3', 'python'],
    wheels: () => new Promise<string[]>(r => { resolveWheels = r; }),
    canInstall: () => true,
  };
  const appended: TerminalBlock[] = [];
  const block = { command: 'numpy', text: 'sh: numpy: command not found\n', error: true };
  const pending = friendlyTerminal(block, b => appended.push(b), slowContext);
  assert.equal(appended.length, 1);
  assert.equal(appended[0], block);
  resolveWheels?.(['numpy']);
  await pending;
  assert.equal(appended.length, 2);
  assert.match(plain(appended[1].text ?? ''), /numpy is a Python package\. Install it with pip install numpy/u);

  // Unknown command with no wheel match gets the clean fallback discovery hint.
  const unknownAppended: TerminalBlock[] = [];
  await friendlyTerminal({ command: 'frobnicate', text: 'sh: frobnicate: command not found\n', error: true }, b => unknownAppended.push(b), {
    commands: () => [...SHELL_BUILTINS],
    wheels: async () => [],
    canInstall: () => true,
  });
  assert.equal(unknownAppended.length, 2);
  assert.equal(plain(unknownAppended[1].text ?? ''), MISSING_COMMAND_FALLBACK);
});

test('a short drop reconnects without a change on screen; a long one shows Offline, then the sync', () => {
  let t = 0;
  const timers: { fn: () => void; at: number }[] = [];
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

test('429 do_daily_quota_exceeded is non-transient on boot and translates into plain English', async () => {
  const { transientOpenError } = await import('../../session/browser.ts');
  const { fetchBootResponse } = await import('../../docs/tutorial/shared/helpers/boot-fetch.ts');
  const quotaErr = Object.assign(new Error('Daily page service quota reached.'), { code: 'do_daily_quota_exceeded', status: 429, transient: false });
  assert.equal(transientOpenError(quotaErr), false, 'daily quota exceeded does not spin forever on Connecting');
  assert.equal(transientOpenError(Object.assign(new Error('rate limited'), { code: 'rate_limited', status: 429 })), true, 'ordinary short rate_limited still retries');
  assert.match(friendlyError(quotaErr)?.title ?? '', /Daily page service quota reached/u);
  const res429 = new Response(JSON.stringify({ error: { code: 'do_daily_quota_exceeded', message: 'Daily page service quota reached.' } }), { status: 429, headers: { 'Content-Type': 'application/json' } });
  await assert.rejects(fetchBootResponse('https://example.test/config', {}, { fetch: async () => res429 }),
    (err: Thrown) => err.code === 'do_daily_quota_exceeded' && err.transient === false && err.status === 429);
});

test('shared @tendriller/core/limits classifies hard quotas vs burst limits and parses 80%/95% warning headers', async () => {
  const {
    classifyLimitError,
    formatQuotaWarning,
    parseQuotaWarning,
    formatLimitNotice,
  } = await import('../../contract/limits.ts');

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

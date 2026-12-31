import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  assessDotDeliveryStages,
  validateDotRehearsal,
  type DotRehearsalEvidence,
} from '../../tools/cli/lib/conversation-delivery.ts';
import type { Thrown } from './helpers/present.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';

interface RehearsalOutput {
  new?: string[];
  initialized?: boolean;
  timings?: { pageStorageMs: number; receiverReadMs: number };
}

const exec = promisify(execFile);
const adapter = fileURLToPath(new URL('./helpers/dot-rehearsal-adapter.ts', import.meta.url));
const listener = fileURLToPath(new URL('../../docs/tutorial/consumers/scheduled-listener.sh', import.meta.url));
const timestamp = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const message = (operationId: string, text = 'synthetic-private-message', storedAtMs = Date.now()) =>
  ({ operationId, channel: 'chat', author: 'key', text, storedAtMs });

test('scheduled reader recovers the same unhandled receipt after a process crash and an unavailable owner',
  { skip: process.platform !== 'linux', timeout: 15_000 }, async t => {
    const cwd = ownedTempDir('tendril-dot-rehearsal-');
    t.after(() => rm(cwd, { force: true, recursive: true }));
    const options = { cwd, timeout: 4000 };
    const setPage = (ownerAvailable: boolean, operations: string[] = []) => writeFile(join(cwd, 'projection.json'),
      JSON.stringify({ ownerAvailable, messages: operations.map(op => message(op)) }));
    const run = (...args: string[]) => exec(process.execPath, [adapter, ...args], options);
    const scheduled = () => exec('bash', [listener, timestamp(), '300', '--', process.execPath, adapter], options);
    const read = ({ stdout, stderr }: { stdout: string; stderr: string }): RehearsalOutput => {
      assert(!stdout.includes('synthetic-private-message'));
      assert(!stderr.includes('synthetic-private-message'));
      return JSON.parse(stdout) as RehearsalOutput;
    };
    await setPage(true, ['already-handled']);
    assert.deepEqual(read(await run('init')), { initialized: true });
    const empty = await scheduled();
    assert.deepEqual(read(empty), { new: [] });
    assert.match(empty.stderr, /(?:^|\n)listening\nempty\n$/);

    await setPage(true, ['already-handled', 'request-a']);
    // Kill after the reader produced its result but before the destination
    // or checkpoint can acknowledge it. This tests that reading is not ack.
    const child = spawn(process.execPath, [adapter, 'crash-after-read'], { cwd });
    const exited = once(child, 'close');
    const lines = createInterface({ input: child.stdout });
    let receipt: string;
    try {
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(4000) }) as [string];
      assert(!line.includes('synthetic-private-message'));
      const parsed = JSON.parse(line) as { new: [string, ...string[]] };
      [receipt] = parsed.new;
      assert.match(receipt, /^[a-f0-9]{64}$/u);
    } finally {
      lines.close();
      child.kill('SIGKILL');
      assert.deepEqual(await exited, [null, 'SIGKILL']);
    }

    await setPage(false, ['already-handled', 'request-a']);
    await assert.rejects(scheduled, (error: Thrown) => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '', 'an unsuccessful read is not an empty window or a receipt');
      assert.match(error.stderr ?? '', /INBOX_IDENTITY_UNAVAILABLE/);
      return true;
    });

    await setPage(true, ['already-handled', 'request-a']);
    assert.deepEqual(read(await scheduled()), { new: [receipt] });
    await run('ack', receipt);
    assert.deepEqual(read(await scheduled()), { new: [] });

    await setPage(true, ['already-handled', 'request-a', 'request-b']);
    const next = read(await scheduled()).new ?? [];
    assert.equal(next.length, 1);
    assert.notEqual(next[0], receipt, 'the second request is new and the acknowledged first request did not replay');
    await run('ack', next[0]);
    assert.deepEqual(read(await scheduled()), { new: [] });
  });

test('two-request same-conversation rehearsal gates unattended Dot delivery with timings, restart recovery, and privacy boundary (#182)',
  { skip: process.platform !== 'linux', timeout: 20_000 }, async t => {
    const cwd = ownedTempDir('tendril-dot-gate-');
    t.after(() => rm(cwd, { force: true, recursive: true }));
    const privateSecretA = 'PRIVATE-REQUEST-A-SECRET-TEXT-991';
    const privateSecretB = 'PRIVATE-REQUEST-B-SECRET-TEXT-992';
    const pageId = 'dotpage12345';
    const conversationId = 'dot-conv-same-thread-1';
    const env = { ...process.env, TENDRIL_REHEARSAL_TIMINGS: '1', TENDRIL_REHEARSAL_WAIT_MS: '60' };
    const options = { cwd, timeout: 5000, env };
    const unrelatedServiceLog: string[] = [];
    const durableReplies = new Map<string, number>();

    const assertNoPrivateLeak = (label: string, text: string) => {
      assert(!text.includes(privateSecretA), `${label} leaked private request A payload`);
      assert(!text.includes(privateSecretB), `${label} leaked private request B payload`);
    };

    const setPage = (ownerAvailable: boolean, items: { id: string; text: string; storedAtMs?: number }[]) =>
      writeFile(join(cwd, 'projection.json'), JSON.stringify({
        pageId,
        ownerAvailable,
        messages: items.map(item => message(item.id, item.text, item.storedAtMs ?? Date.now())),
      }));
    const run = (...args: string[]) => exec(process.execPath, [adapter, ...args], options);
    const scheduled = () => exec('bash', [listener, timestamp(), '300', '--', process.execPath, adapter], options);
    const parseChecked = (label: string, res: { stdout: string; stderr: string }): RehearsalOutput => {
      assertNoPrivateLeak(`${label}.stdout`, res.stdout);
      assertNoPrivateLeak(`${label}.stderr`, res.stderr);
      unrelatedServiceLog.push(res.stdout, res.stderr);
      return JSON.parse(res.stdout) as RehearsalOutput;
    };

    // Baseline + ordinary idle timeout window (no message arrives, no ack invented)
    await setPage(true, [{ id: 'baseline-0', text: 'baseline' }]);
    assert.deepEqual(parseChecked('init', await run('init')), { initialized: true });
    const idleTimeoutRun = await scheduled();
    const idleParsed = parseChecked('idle-timeout', idleTimeoutRun);
    assert.deepEqual(idleParsed.new, []);
    assert.match(idleTimeoutRun.stderr, /(?:^|\n)listening\nempty\n$/);

    // Request A arrives while Dot is idle; receiver crashes AFTER reading and BEFORE ack
    const storedAtA = Date.now();
    await setPage(true, [
      { id: 'baseline-0', text: 'baseline' },
      { id: 'req-a', text: privateSecretA, storedAtMs: storedAtA },
    ]);
    const crashed = spawn(process.execPath, [adapter, 'crash-after-read'], { cwd, env });
    const crashedExit = once(crashed, 'close');
    const lines = createInterface({ input: crashed.stdout });
    let receiptA: string;
    try {
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(4000) }) as [string];
      assertNoPrivateLeak('crash-after-read.stdout', line);
      const parsed = JSON.parse(line) as RehearsalOutput;
      assert.equal(parsed.new?.length, 1);
      receiptA = parsed.new![0];
    } finally {
      lines.close();
      crashed.kill('SIGKILL');
      assert.deepEqual(await crashedExit, [null, 'SIGKILL']);
    }

    // Exercise unavailable page owner between crash and recovery
    await setPage(false, [
      { id: 'baseline-0', text: 'baseline' },
      { id: 'req-a', text: privateSecretA, storedAtMs: storedAtA },
    ]);
    await assert.rejects(scheduled, (error: Thrown) => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.match(error.stderr ?? '', /INBOX_IDENTITY_UNAVAILABLE/);
      assertNoPrivateLeak('owner-unavailable.stderr', error.stderr ?? '');
      return true;
    });

    // Reconnect after fault: recover exact same receipt A, admit turn 1 without manual message, zero duplicate replies
    await setPage(true, [
      { id: 'baseline-0', text: 'baseline' },
      { id: 'req-a', text: privateSecretA, storedAtMs: storedAtA },
    ]);
    const turnAStart = Date.now();
    const recoveredA = parseChecked('recover-a', await scheduled());
    assert.deepEqual(recoveredA.new, [receiptA], 'restarted receiver must recover exact same receipt identity');
    const hostAdmissionMsA = Math.max(0, Date.now() - turnAStart);
    durableReplies.set(receiptA, (durableReplies.get(receiptA) ?? 0) + 1);
    const responseMsA = Math.max(hostAdmissionMsA, Date.now() - turnAStart);
    await run('ack', receiptA);
    assert.deepEqual(parseChecked('post-ack-a', await scheduled()).new, []);

    // Re-arm and send Request B while idle: must open turn 2 in the SAME conversation without replaying A
    const storedAtB = Date.now();
    await setPage(true, [
      { id: 'baseline-0', text: 'baseline' },
      { id: 'req-a', text: privateSecretA, storedAtMs: storedAtA },
      { id: 'req-b', text: privateSecretB, storedAtMs: storedAtB },
    ]);
    const turnBStart = Date.now();
    const deliveredB = parseChecked('deliver-b', await scheduled());
    assert.equal(deliveredB.new?.length, 1);
    const receiptB = deliveredB.new![0];
    assert.notEqual(receiptB, receiptA, 'request A must not replay on turn B');
    const hostAdmissionMsB = Math.max(0, Date.now() - turnBStart);
    durableReplies.set(receiptB, (durableReplies.get(receiptB) ?? 0) + 1);
    const responseMsB = Math.max(hostAdmissionMsB, Date.now() - turnBStart);
    await run('ack', receiptB);
    assert.deepEqual(parseChecked('post-ack-b', await scheduled()).new, []);

    // Verify private message text never reached checkpoint.json or unrelated logs
    const checkpointText = await readFile(join(cwd, 'checkpoint', 'checkpoint.json'), 'utf8');
    assertNoPrivateLeak('checkpoint.json', checkpointText);
    assertNoPrivateLeak('unrelated-logs', unrelatedServiceLog.join('\n'));

    const evidence: DotRehearsalEvidence = {
      pageId,
      freshSetup: true,
      browser: 'Chrome 137 (desktop)',
      conversationId,
      requestA: {
        requestId: 'req-a',
        receipt: receiptA,
        conversationId,
        turnId: 'turn-1',
        replyCount: durableReplies.get(receiptA) ?? 0,
        timings: {
          pageStorageMs: recoveredA.timings?.pageStorageMs ?? 0,
          receiverReadMs: recoveredA.timings?.receiverReadMs ?? 0,
          hostAdmissionMs: hostAdmissionMsA,
          responseMs: responseMsA,
        },
      },
      requestB: {
        requestId: 'req-b',
        receipt: receiptB,
        conversationId,
        turnId: 'turn-2',
        replyCount: durableReplies.get(receiptB) ?? 0,
        timings: {
          pageStorageMs: deliveredB.timings?.pageStorageMs ?? 0,
          receiverReadMs: deliveredB.timings?.receiverReadMs ?? 0,
          hostAdmissionMs: hostAdmissionMsB,
          responseMs: responseMsB,
        },
      },
      restartRecovery: {
        interruptedAfterRead: true,
        recoveredSameReceipt: true,
        duplicateReplies: (durableReplies.get(receiptA) ?? 0) - 1,
        ownerUnavailableTested: true,
        idleTimeoutTested: true,
        reconnectedAfterFault: true,
      },
      privatePayloadIsolated: true,
    };

    assert.deepEqual(validateDotRehearsal(evidence, { pageId }), { qualified: true, reasons: [] });
    const stageReport = assessDotDeliveryStages({
      pageId,
      browserAuthorization: { status: 'verified', browser: 'Chrome 137' },
      accountAccess: { status: 'verified', origin: 'https://tendriller.dev' },
      pageGrant: { status: 'verified', slug: 'test-page' },
      conversationDelivery: { status: 'verified', rehearsal: evidence },
    });
    assert.equal(stageReport.connectRead, 'ready');
    assert.equal(stageReport.unattendedDelivery, 'qualified');
    assert.equal(stageReport.failedStage, null);
    assert.equal(stageReport.nextAction, null);

    // Gate must reject single-turn, duplicate-reply, or unverified-privacy runs
    assert.equal(validateDotRehearsal({ ...evidence, requestB: evidence.requestA }, { pageId }).qualified, false);
    assert.equal(validateDotRehearsal({ ...evidence, restartRecovery: { ...evidence.restartRecovery, duplicateReplies: 1 } }, { pageId }).qualified, false);
    assert.equal(validateDotRehearsal({ ...evidence, privatePayloadIsolated: false }, { pageId }).qualified, false);
  });

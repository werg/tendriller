import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Thrown } from './helpers/present.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';

interface RehearsalOutput {
  new?: string[];
  initialized?: boolean;
}

const exec = promisify(execFile);
const adapter = fileURLToPath(new URL('./helpers/dot-rehearsal-adapter.ts', import.meta.url));
const listener = fileURLToPath(new URL('../../docs/tutorial/consumers/scheduled-listener.sh', import.meta.url));
const timestamp = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const message = (operationId: string) => ({ operationId, channel: 'chat', author: 'key', text: 'synthetic-private-message' });

test('scheduled reader recovers the same unhandled receipt after a process crash and an unavailable owner',
  { skip: process.platform !== 'linux', timeout: 15_000 }, async t => {
    const cwd = ownedTempDir('tendril-dot-rehearsal-');
    t.after(() => rm(cwd, { force: true, recursive: true }));
    const options = { cwd, timeout: 4000 };
    const setPage = (ownerAvailable: boolean, operations: string[] = []) => writeFile(join(cwd, 'projection.json'),
      JSON.stringify({ ownerAvailable, messages: operations.map(message) }));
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

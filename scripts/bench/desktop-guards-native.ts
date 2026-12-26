// Confirm actual bound programs, including rollback of the first update on
// failure of the second. Older bindings may ignore unfamiliar arguments.
import assert from 'node:assert/strict';
import { terminalJob, command } from './desktop-job-native.ts';
import type { ProcSnapshot, TerminalJobOptions } from './desktop-job-native.ts';

export interface GuardReceipt {
  operationId: string;
  outcome: string;
  reason: string | undefined;
}

export async function guards(options: TerminalJobOptions): Promise<{ pid: string; file: string; receipts: GuardReceipt[] }> {
  const { s, id, run } = options;
  const describe = (topic: string): Promise<{ supportsAssertReads?: boolean; supportsExpectedProcess?: boolean }> =>
    s.query(topic, { query: 'describe', arguments: {} }) as Promise<{ supportsAssertReads?: boolean; supportsExpectedProcess?: boolean }>;
  assert.equal((await describe('vfs'))?.supportsAssertReads, true, 'Missing VFS guard on the bound page');
  const { pid, procTopic, launch, stdin, send } = await terminalJob(options, 'bc');
  await launch([], /^bc \d+\./);
  assert.equal((await describe(procTopic))?.supportsExpectedProcess, true, 'Missing process guard on the bound page');
  const read = (): Promise<ProcSnapshot> => s.query(procTopic, { query: 'get', arguments: { pid } }) as Promise<ProcSnapshot>;
  const file = '/shared/' + id + '-' + run + '.txt';
  const checkMissing = command('vfs', 'assertReads', { basedOnReads: { [file]: null } });
  const head = await read();
  const guarded = (text: string, { stateRoot, incarnation }: ProcSnapshot) => {
    const update = stdin(text);
    update.input.arguments.expectedProcess = { stateRoot, incarnation };
    return update;
  };
  const receipts: GuardReceipt[] = [];
  async function submit(name: string, updates: unknown[], refusal?: string): Promise<void> {
    const operationId = id + '.' + run + '.' + name;
    const op = await s.submit({ domain: 'os', operationId, authorTimeMs: Date.now(), attest: true, updates });
    const result = await op.materialized();
    receipts.push({ operationId, outcome: result.outcome, reason: result.rejectionCode });
    assert.equal(result.outcome, refusal ? 'rejected' : 'accepted', JSON.stringify(receipts));
    if (refusal) assert.equal(result.rejectionCode, refusal);
  }
  const write = (path: string) => command('vfs', 'writeFile', { path, text: 'peer', expectedVersion: 0, onConflict: 'reject' });
  await submit('sibling', [write(file + '.sibling')]);
  const bp = '(?:\\x1b\\[\\?2004[hl]\\r?)*';
  await send('guarded', [guarded('19+23\r', head), checkMissing], new RegExp(`19\\+23\\r?\\n${bp}42\\r?\\n${bp}$`));
  const advanced = await read();
  await submit('oldprompt', [guarded('1\r', head)], 'proc:state_moved');
  await submit('target', [write(file)]);
  await submit('oldfile', [guarded('2\r', advanced), checkMissing], 'vfs:stale_read: ' + file);
  assert.deepEqual(await read(), advanced, 'Refusal must roll back the process and its input position');
  await send('exit', [guarded('quit\r', advanced)], new RegExp(`quit\\r?\\n${bp}$`));
  return { pid, file, receipts };
}

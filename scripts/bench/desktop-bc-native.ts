import assert from 'node:assert/strict';
import { terminalJob } from './desktop-job-native.ts';
import type { TerminalJobOptions } from './desktop-job-native.ts';

export async function bc(options: TerminalJobOptions): Promise<void> {
  const { launch, stdin, send } = await terminalJob(options, 'bc');
  await launch([], /^bc \d+\./);
  const bp = '(?:\\x1b\\[\\?2004[hl]\\r?)*';
  await send('add', [stdin('19+23\r')], new RegExp(`19\\+23\\r?\\n${bp}42\\r?\\n${bp}$`));
  await send('store', [stdin('a=7\r')], new RegExp(`a=7\\r?\\n${bp}$`));
  await send('square', [stdin('a^2\r')], new RegExp(`a\\^2\\r?\\n${bp}49\\r?\\n${bp}$`));
  await send('exit', [stdin('quit\r')], new RegExp(`quit\\r?\\n${bp}$`), (proc) => assert.equal(proc.exitCode, 0));
}

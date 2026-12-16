import assert from 'node:assert/strict';
import { terminalJob } from './desktop-job-native.mjs';

export async function bc(options) {
  const { launch, stdin, send } = await terminalJob(options, 'bc');
  await launch([], /^bc \d+\./);
  await send('add', [stdin('19+23\r')], /19\+23\r?\n42\r?\n$/);
  await send('store', [stdin('a=7\r')], /a=7\r?\n$/);
  await send('square', [stdin('a^2\r')], /a\^2\r?\n49\r?\n$/);
  await send('exit', [stdin('quit\r')], /quit\r?\n$/, proc => assert.equal(proc.exitCode, 0));
}

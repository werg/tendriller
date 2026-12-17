// Shared editor with a real save, including a cancelled exit after a split.
import assert from 'node:assert/strict';
import { terminalJob, command } from './desktop-job-native.mjs';

export async function nano(options) {
  const { s, run } = options;
  const { pid, procTopic, launch, stdin, send } = await terminalJob(options, 'nano');
  const file = pid + '.txt', text = 'sample' + run;
  await launch([file], /GNU nano/);
  await send('type', [stdin(text)], new RegExp(text));
  await send('resize', [command(procTopic, 'resize', { pid, cols: 64, rows: 18, step: true })], new RegExp(text), proc => {
    assert.equal(proc.tty.cols, 64);
    assert.equal(proc.tty.rows, 18);
  });
  await send('ctrl-x', [stdin('\x18')], /Save modified buffer\?/);
  await send('cancel', [stdin('\x03')], /Cancelled|Canceled/);
  await send('write', [stdin('\x0f')], /File Name to Write|Write to File/);
  await send('save', [stdin('\r'), command('vfs', 'applyFrom', { topic: procTopic })], /Wrote 1 line/, async () => {
    const saved = await s.query('vfs', { query: 'readRange', arguments: { path: '/shared/' + file, encoding: 'utf8' } });
    assert.equal(saved.text, text + '\n');
  });
  await send('exit', [stdin('\x18')], /\[\?1049l/, proc => assert.equal(proc.exitCode, 0));
}

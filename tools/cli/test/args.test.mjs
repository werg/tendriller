import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs } from '../lib/args.mjs';

test('a switch before another flag or a positional never swallows it', () => {
  assert.deepEqual(parseArgs(['source', 'publish', 'square', 'pages/square', '--from-dir', '--message', 'M']),
    { cmd: 'source', args: ['publish', 'square', 'pages/square'], flags: { 'from-dir': true, message: 'M' } });
  assert.deepEqual(parseArgs(['source', 'push', 'square', '--allow-unignored', '--snapshot', 'pages/square']),
    { cmd: 'source', args: ['push', 'square', 'pages/square'], flags: { 'allow-unignored': true, snapshot: true } });
  assert.deepEqual(parseArgs(['reducers', 'publish', '--verify', '--pack', '@app/x', 'x.mjs']).args, ['publish', '@app/x', 'x.mjs']);
  assert.equal(parseArgs(['source', 'checkout', 'square', '--no-git', 'dir']).args.at(-1), 'dir');
  assert.equal(parseArgs(['--from-dir=false']).flags['from-dir'], false);
  // `page new <slug> --browser-first` last on the line (the release executable's first-app journey) once failed with "needs a value"
  assert.deepEqual(parseArgs(['page', 'new', 'notes', '--no-publish', '--browser-first']).flags, { 'no-publish': true, 'browser-first': true });
  assert.deepEqual(parseArgs(['page', 'new', 'notes', '--browser-first', '--name', 'N']), { cmd: 'page', args: ['new', 'notes'], flags: { 'browser-first': true, name: 'N' } });
});

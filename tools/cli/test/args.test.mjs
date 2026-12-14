import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BOOLEAN, parseArgs } from '../lib/args.mjs';
import { usage } from '../lib/cli.mjs';

const lib = fileURLToPath(new URL('../lib/', import.meta.url));
const sources = readdirSync(lib).filter(name => name.endsWith('.mjs')).map(name => readFileSync(lib + name, 'utf8')).join('\n');

/**
 * Flags as the help text writes them in `[...]` groups (innermost first; `|` separates
 * alternatives): a bare `--name` is a switch, `--name VALUE` (or `--name=…`) takes a value.
 */
function documentedFlags(text) {
  const switches = new Set(), values = new Set(), group = /\[([^[\]]*)\]/g;
  for (let rest = text, groups; (groups = [...rest.matchAll(group)]).length; rest = rest.replace(group, ' ')) {
    for (const [, body] of groups) for (const alternative of body.split('|').map(item => item.trim())) {
      const flag = /^--([a-z][a-z0-9-]*)(?:(?:=|\s+)(\S.*))?$/.exec(alternative);
      if (flag) (flag[2] ? values : switches).add(flag[1]);
    }
  }
  return { switches, values };
}

test('every switch in the help text and CLI sources is a boolean flag; no valued flag is', () => {
  const { switches, values } = documentedFlags(`${usage}\n${sources}`);
  assert.ok(switches.size > 20 && values.size > 50, 'the help text grammar still parses');
  assert.deepEqual([...switches].filter(name => !BOOLEAN.has(name)), [], 'documented as [--name] but missing from BOOLEAN');
  assert.deepEqual([...BOOLEAN].filter(name => values.has(name)), [], 'in BOOLEAN but documented with a value');
  assert.deepEqual([...switches].filter(name => values.has(name)), [], 'documented both as a switch and with a value');
});

test('every flag the CLI reads as a boolean is a boolean flag', () => {
  const read = new Set([...sources.matchAll(/Boolean\((?:flags|options)(?:\.([a-z][a-z0-9]*)|\['([a-z][a-z0-9-]*)'\])\)/g)].map(match => match[1] ?? match[2]));
  assert.ok(read.size > 10);
  assert.deepEqual([...read].filter(name => !BOOLEAN.has(name)), []);
});

test('a switch before another flag or a positional never swallows it', () => {
  assert.deepEqual(parseArgs(['source', 'publish', 'square', 'pages/square', '--from-dir', '--message', 'M']),
    { cmd: 'source', args: ['publish', 'square', 'pages/square'], flags: { 'from-dir': true, message: 'M' } });
  assert.deepEqual(parseArgs(['source', 'push', 'square', '--allow-unignored', '--snapshot', 'pages/square']),
    { cmd: 'source', args: ['push', 'square', 'pages/square'], flags: { 'allow-unignored': true, snapshot: true } });
  assert.deepEqual(parseArgs(['reducers', 'publish', '--verify', '--closed-imports', '@app/x', 'x.mjs']).args, ['publish', '@app/x', 'x.mjs']);
  assert.equal(parseArgs(['source', 'checkout', 'square', '--no-git', 'dir']).args.at(-1), 'dir');
  assert.equal(parseArgs(['--from-dir=false']).flags['from-dir'], false);
  // `page new <slug> --browser-first` last on the line (the release executable's first-app journey) once failed with "needs a value"
  assert.deepEqual(parseArgs(['page', 'new', 'notes', '--no-publish', '--browser-first']).flags, { 'no-publish': true, 'browser-first': true });
  assert.deepEqual(parseArgs(['page', 'new', 'notes', '--browser-first', '--name', 'N']), { cmd: 'page', args: ['new', 'notes'], flags: { 'browser-first': true, name: 'N' } });
});

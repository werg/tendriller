// `@tendriller/kit` itself holds what every page needs; a build says when a name isn't there.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { KIT_MAIN_NAMES, kitImportProblem } from '../../contract/sdk-importmap.ts';
import { checkKitMain } from '../bench/kit-main.ts';

test('the listed names are the exports of the main file', () => {
  const source = readFileSync(new URL('../../docs/tutorial/shared/index.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /export \*/u);
  const names = [...source.matchAll(/export \{([^}]*)\}/gu)].flatMap(([, list]) => list.split(',').map(name => name.trim()));
  assert.deepEqual(names.sort(), [...KIT_MAIN_NAMES].sort());
});

test('a name the main file does not have is found wherever the build put its address, and the message says which file has it', async () => {
  for (const from of ['@tendriller/kit', '/_tendril/sdk/kit.mjs', '/_runtime/v0.3/kit.mjs', './runtime/sdk-3.mjs']) {
    assert.match(
      String(await kitImportProblem('page.mjs', `import{pageElement as a,mountDevices as b}from"${from}";b(a)`, './runtime/sdk-3.mjs')),
      /^page\.mjs imports mountDevices from '@tendriller\/kit', which doesn't have it\. mountDevices is in '@tendriller\/kit\/helpers\/devices-view'\.$/u,
    );
  }
  assert.match(
    String(await kitImportProblem('a.mjs', 'export{createCodeEditor}from"@tendriller/kit"')),
    /createCodeEditor is in '@tendriller\/kit\/helpers\/code-editor'/u,
  );
  assert.match(
    String(await kitImportProblem('a.mjs', 'import{openPage,accentPalette}from"@tendriller/kit"')),
    /doesn't have them\. The kit has no openPage\. accentPalette is in '@tendriller\/kit\/ui\/design' or '@tendriller\/kit\/ui\/foundation'\.$/u,
  );
  for (const fine of [
    'import{pageElement as a,syncState}from"/_tendril/sdk/kit.mjs"',
    'import * as kit from "@tendriller/kit"',
    'import "@tendriller/kit"',
    'import{mountDevices}from"/_tendril/sdk/kit-devices-view.mjs"',
    'import{mountDevices}from"./kit.mjs"',
  ]) {
    assert.equal(await kitImportProblem('page.mjs', fine), null, fine);
  }
});

test('the gate fails without a built kit', () => {
  assert.equal(checkKitMain('/nonexistent', { files: 100, bytes: 1_000_000 }).some(row => row.ok), false);
});

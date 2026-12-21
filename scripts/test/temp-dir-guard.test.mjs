// scripts/check-boundaries.mjs fails on a raw temporary directory (scripts/lib/temp-dir-guard.mjs):
// tests, scripts, benches and fixtures make theirs with ownedTempDir or tempDir, which go however
// the process ends.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { rawTempDirCalls, rawTempDirs } from '../lib/temp-dir-guard.mjs';

// (spelled out at run time, so this file holds no raw call itself)
const make = (name, args) => `${name}(${args})`;

test('a raw mkdtemp under the temporary directory is found, in each of its spellings', () => {
  const sources = [
    `const dir = await ${make('mkdtemp', "join(tmpdir(), 'tdesktop-')")};`,
    `const dir = ${make('mkdtempSync', "join(tmpdir(), `x-${'$'}{slug}-`)")};`,
    `const dir = fs.${make('mkdtempSync', "path.join(os.tmpdir(), 'tendriller-sea-')")};`,
    `const dir = ${make('mkdtempSync', "join(process.env.TMPDIR ?? '/tmp', 'x-')")};`,
    `const dir = await ${make('mkdtemp', "tmpdir() + '/sql-ui-build-'")};`,
    `const dir = await ${make('mkdtemp', "join(await realpath(tmpdir()), 'portable-')")};`,
    `const { ${'mkdtemp'}: temp } = await import('node:fs/promises');\nconst dir = await ${make('temp', "joinPath(tmp(), 'ws-'), tmpdir()")};`,
    `const scratch = tmpdir();\nmkdirSync(scratch);\nconst root = ${make('mkdtempSync', "join(scratch, 'release-test-')")};`,
  ];
  for (const source of sources) assert.equal(rawTempDirCalls(source).length, 1, source);
  assert.equal(rawTempDirCalls(`// ${make('mkdtemp', 'tmpdir()')}\n\n${sources[7]}`)[0].line, 5);
});

test('owned directories, directories under another base and comments are not', () => {
  for (const source of [
    `// a raw \`${make('mkdtemp', "join(tmpdir(), …)")}\` outlives a killed process`,
    ` * fails on a raw ${make('mkdtempSync', "join(tmpdir(), prefix)")}`,
    "const dir = ownedTempDir('tdesktop-');",
    "const dir = tempDir(t, 'tbc-');",
    `const cwd = ${make('mkdtempSync', "join(root, '.desktop-mutations-')")};`,
    `const scratch = resolve(root, '.build');\nconst source = await ${make('mkdtemp', "resolve(scratch, 'preview-')")};`,
  ]) assert.deepEqual(rawTempDirCalls(source), [], source);
});

test('this checkout has no raw temporary directory outside shipped code', () => {
  assert.deepEqual(rawTempDirs(resolve(import.meta.dirname, '../..')), []);
});

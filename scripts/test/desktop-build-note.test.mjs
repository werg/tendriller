// The note under a terminal build (docs/tutorial/templates/desktop/build-note.mjs): which lines
// are compiles and what they write, the time in this browser and the sha256 of each output as the
// drive holds it, and the wheels pip built from source. A failed or refused build gets no note.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  buildEnv, buildNoteText, compileNote, compilesOf, drivePath, pipNote, readBranchBytes, wheelsBuilt,
} from '../../docs/tutorial/templates/desktop/build-note.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');

test('compiles and their outputs: -o, -c, a.out; not preprocessing, a cd before it, or other commands', () => {
  assert.deepEqual(compilesOf('cc hello.c -o hello && ./hello'), [{ output: 'hello' }]);
  assert.deepEqual(compilesOf('gcc -O2 -c util.c main.c'), [{ output: 'util.o' }, { output: 'main.o' }]);
  assert.deepEqual(compilesOf('clang++ app.cpp'), [{ output: 'a.out' }]);
  assert.deepEqual(compilesOf('cc -E hello.c; cc -fsyntax-only x.c; cc --version'), []);
  assert.deepEqual(compilesOf('cd src && cc hello.c -o hello'), [], 'its output is not where the page looks');
  assert.deepEqual(compilesOf('ls; python3 build.py'), []);
  assert.deepEqual(buildEnv('cc hello.c -o hello'), { CLICOLOR_FORCE: '1' });
  assert.deepEqual(buildEnv('ls'), {});
  assert.equal(drivePath('/mnt/shared', 'hello'), '/shared/hello');
  assert.equal(drivePath('/mnt/shared/src', '../bin/./hello'), '/shared/bin/hello');
  assert.equal(drivePath('/mnt/shared', '/tmp/hello'), null, 'outside the drive');
});

test('a successful compile notes the time in this browser and each output\'s sha256, as read back from the drive', async () => {
  const bytes = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  const reads = [];
  const text = await compileNote({ line: 'cc hello.c -o hello', cwd: '/mnt/shared', ms: 2380,
    result: { accepted: true, exitCode: 0 }, readBytes: async path => { reads.push(path); return bytes; } });
  assert.deepEqual(reads, ['/shared/hello']);
  assert.equal(text, `\x1b[32m✓ Compiled in your browser in 2.4 s\x1b[0m\n  hello  sha256 ${sha(bytes)}`);
  // An output the page cannot read is left out rather than guessed.
  assert.equal(await compileNote({ line: 'cc hello.c', cwd: '/mnt/shared', ms: 12_400, result: { accepted: true, exitCode: 0 },
    readBytes: async () => null }), '\x1b[32m✓ Compiled in your browser in 12 s\x1b[0m');
});

test('nearest refusals: a failed or refused compile, and a command that builds nothing, get no note', async () => {
  const readBytes = async () => assert.fail('nothing to read');
  for (const result of [{ accepted: true, exitCode: 1 }, { accepted: false, exitCode: 1 }, null]) {
    assert.equal(await compileNote({ line: 'cc bad.c -o bad', cwd: '/mnt/shared', ms: 900, result, readBytes }), null);
  }
  assert.equal(await compileNote({ line: 'ls -l', cwd: '/mnt/shared', ms: 10, result: { accepted: true, exitCode: 0 }, readBytes }), null);
});

test('pip: the wheels it built from source, with the sha256 pip printed; none for a wheel install or a failure', () => {
  const out = 'Building wheels for collected packages: mmh3\r\n  Building wheel for mmh3 (pyproject.toml): finished with status \'done\'\r\n' +
    `  Created wheel for mmh3: filename=mmh3-5.3.2-cp313-cp313-wasi_0_0_0_wasm32.whl size=31337 sha256=${'ab'.repeat(32)}\r\n` +
    'Successfully built mmh3\r\nSuccessfully installed mmh3-5.3.2\r\n';
  assert.deepEqual(wheelsBuilt(out), [{ name: 'mmh3', file: 'mmh3-5.3.2-cp313-cp313-wasi_0_0_0_wasm32.whl', bytes: 31337, sha256: 'ab'.repeat(32) }]);
  assert.equal(pipNote(['pip', 'install', 'mmh3'], { exitCode: 0, stdout: out }),
    buildNoteText({ wheels: wheelsBuilt(out) }));
  assert.match(pipNote(['/pkg/pip3', 'install', 'mmh3'], { exitCode: 0, stdout: out }), /Built mmh3 from source in this OS/u);
  assert.equal(pipNote(['pip', 'install', 'mmh3'], { exitCode: 1, stdout: out }), null);
  assert.equal(pipNote(['pip', 'install', 'six'], { exitCode: 0, stdout: 'Successfully installed six-1.17.0\n' }), null);
  assert.equal(pipNote(['python3', '-c', 'print(1)'], { exitCode: 0, stdout: out }), null);
});

test('a private terminal\'s outputs are read from its branch', async () => {
  const branch = files => ({ query: async (topic, { arguments: { path } }) => (assert.equal(topic, 'vfs'), files[path] ?? null) });
  assert.deepEqual(await readBranchBytes(branch({ '/shared/a': { base64: 'AGFzbQ==' } }), '/shared/a'), new Uint8Array([0, 97, 115, 109]));
  assert.deepEqual(await readBranchBytes(branch({ '/shared/t': { text: 'hi' } }), '/shared/t'), new TextEncoder().encode('hi'));
  assert.equal(await readBranchBytes(branch({}), '/shared/none'), null);
});

// The note under a terminal build (docs/tutorial/templates/desktop/build-note.mjs): which lines
// are compiles and what they write, the time in this browser and the sha256 of each output as the
// drive holds it, and the wheels pip built from source. A failed or refused build gets no note.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  buildEnv, buildNoteText, claimCompile, compileNote, compilesOf, drivePath, pipNote, readBranchBytes, wheelsBuilt,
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

// Chronolog's ProgramBuilds as builds-session.mjs gives it: claims by key, this device's own
// builds first. Each stand-in names its keys apart (`salt`), as builds on separate pages would be.
let salts = 0;
function programBuilds(claimed = {}) {
  const salt = ++salts, own = new Map(), calls = [];
  return {
    calls, salt,
    key: async spec => `key${salt}:${spec.source}`,
    find: async key => own.get(key) ?? claimed[key.slice(key.indexOf(':') + 1)] ?? null,
    built: async (key, ref, format) => { calls.push([key, ref, format]); own.set(key, ref.slice('cas:sha256-'.length)); return true; },
  };
}
// build-claims' ccBuildSpec, as far as this note needs it: null without a read set.
const buildSpec = async ({ argv, image, reads, output }) => reads ? { format: 'chronolog-build/cc/v1', source: JSON.stringify([argv, image, Object.keys(reads).filter(p => p !== output)]), profile: {}, limits: {} } : null;

test('a single-output compile with a read set is recorded as a build, and the note says whether it matches the claimed bytes', async () => {
  const bytes = new Uint8Array([1, 2, 3]);
  const digest = sha(bytes);
  const reads = { '/mnt/shared/hello.c': { kind: 'file', contentRef: 'cas:sha256-' + 'a'.repeat(64), size: 3 }, '/mnt/shared/hello': null };
  const source = JSON.stringify([['cc', 'hello.c', '-o', 'hello'], 'img', ['/mnt/shared/hello.c']]);
  const run = async (builds, extra = {}) => {
    const heard = [];
    let imageReads = 0;
    const text = await compileNote({ line: 'cc hello.c -o hello && ./hello', cwd: '/mnt/shared', ms: 1000, result: { accepted: true, exitCode: 0, reads },
      readBytes: async () => bytes, claims: { builds, image: async () => (imageReads++, 'img'), buildSpec }, onBuild: b => heard.push(b), ...extra });
    return { text, heard, imageReads };
  };
  const same = programBuilds({ [source]: digest });
  const matched = await run(same);
  assert.ok(matched.text.endsWith('\n  Same bytes as the build claimed for these inputs.'), matched.text);
  assert.equal(matched.imageReads, 1, 'the image digest is read when a build needs it');
  assert.deepEqual(same.calls, [[`key${same.salt}:${source}`, `cas:sha256-${digest}`, 'chronolog-build/cc/v1']], 'the output of the compile, not of ./hello');
  assert.deepEqual(matched.heard, [{ key: `key${same.salt}:${source}`, sha256: digest, claimed: digest, matches: true, path: 'hello' }]);
  // Built again on this page: the build found is this device's own, not someone's claim.
  const again = await run(same);
  assert.equal(again.text, `\x1b[32m✓ Compiled in your browser in 1.0 s\x1b[0m\n  hello  sha256 ${digest}`);
  assert.deepEqual(again.heard, [{ key: `key${same.salt}:${source}`, sha256: digest, claimed: null, matches: null, path: 'hello' }]);

  const other = programBuilds({ [source]: 'f'.repeat(64) });
  assert.match((await run(other)).text, /Not the bytes claimed for these inputs: your browser recorded the difference\./u);
  const first = programBuilds();
  const alone = await run(first);
  assert.equal(alone.text, `\x1b[32m✓ Compiled in your browser in 1.0 s\x1b[0m\n  hello  sha256 ${digest}`, 'no claim to compare with: no claim line');
  assert.equal(first.calls.length, 1, 'still recorded as this device\'s build');
});

test('nearest refusals: no read set, two compiles in one line, a failed compile or a session without builds record no build', async () => {
  const builds = programBuilds();
  const base = { cwd: '/mnt/shared', ms: 10, readBytes: async () => new Uint8Array([1]), claims: { builds, image: 'img', buildSpec } };
  await compileNote({ ...base, line: 'cc hello.c -o hello', result: { accepted: true, exitCode: 0 } });
  await compileNote({ ...base, line: 'cc a.c -o a && cc b.c -o b', result: { accepted: true, exitCode: 0, reads: {} } });
  await compileNote({ ...base, line: 'cc bad.c -o bad', result: { accepted: true, exitCode: 1, reads: {} } });
  assert.deepEqual(builds.calls, []);
  // builds-session's stand-in: no key, so nothing is looked up or claimed, and nobody hears of a build.
  const heard = [];
  const standIn = { key: async () => null, find: async () => assert.fail('no lookup'), built: async () => assert.fail('no claim') };
  const text = await compileNote({ ...base, claims: { builds: standIn, image: 'img', buildSpec }, onBuild: b => heard.push(b),
    line: 'cc hello.c -o hello', result: { accepted: true, exitCode: 0, reads: {} } });
  assert.doesNotMatch(text, /claimed/u);
  assert.deepEqual(heard, []);
  assert.equal(await claimCompile({ builds: standIn, spec: { format: 'chronolog-build/cc/v1', source: 'x' }, sha256: 'a'.repeat(64) }), null);
});

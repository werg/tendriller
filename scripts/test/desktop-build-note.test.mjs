// The note under a terminal build (docs/tutorial/templates/desktop/build-note.mjs): which lines
// are compiles and what they write, the time in this browser and the sha256 of each output as the
// drive holds it, and the wheels pip built from source. A failed or refused build gets no note.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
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
// builds first, and who claimed each key (`claims`, unless `listsClaims` is false, as in a session
// that cannot say). Each stand-in names its keys apart (`salt`), as builds on separate pages would be.
let salts = 0;
function programBuilds(claimed = {}, { signers = {}, listsClaims = true } = {}) {
  const salt = ++salts, own = new Map(), calls = [];
  const sourceOf = key => key.slice(key.indexOf(':') + 1);
  return {
    calls, salt,
    key: async spec => `key${salt}:${spec.source}`,
    find: async key => own.get(key) ?? claimed[sourceOf(key)] ?? null,
    built: async (key, ref, format) => { calls.push([key, ref, format]); own.set(key, ref.slice('cas:sha256-'.length)); return true; },
    ...(listsClaims ? { claims: async key => signers[sourceOf(key)] ?? [] } : {}),
  };
}
// build-claims' ccBuildSpec, as far as this note needs it: null without a read set.
const buildSpec = async ({ argv, image, reads, output }) => reads ? { format: 'chronolog-build/cc/v1', source: JSON.stringify([argv, image, Object.keys(reads).filter(p => p !== output)]), profile: {}, limits: {} } : null;
const BYTES = new Uint8Array([1, 2, 3]);
const DIGEST = sha(BYTES);
// A run's read set as the OS keeps it: absolute /mnt paths, the folder it ran in, the output not there before.
const READS = { '/mnt/shared': { kind: 'dir', contentRef: null, size: 0 }, '/mnt/shared/hello.c': { kind: 'file', contentRef: 'cas:sha256-' + 'a'.repeat(64), size: 3 }, '/mnt/shared/hello': null };
const SOURCE = JSON.stringify([['cc', 'hello.c', '-o', 'hello'], 'img', ['/mnt/shared', '/mnt/shared/hello.c']]);
const claim = (signerHex, hex, atMs = 1) => ({ signerHex, outputRoot: `cas:sha256-${hex}`, atMs });
async function compiled(builds, /** @type {{ line?: string, result?: any, module?: any }} */ { line = 'cc hello.c -o hello', result = { accepted: true, exitCode: 0, reads: READS }, module = null } = {}) {
  const heard = [];
  let imageReads = 0;
  const note = module?.compileNote ?? compileNote;
  const text = await note({ line, cwd: '/mnt/shared', ms: 1000, result, readBytes: async () => BYTES,
    claims: { builds, image: async () => (imageReads++, 'img'), buildSpec }, onBuild: b => heard.push(b) });
  return { text, heard, imageReads };
}
const plainNote = `\x1b[32m✓ Compiled in your browser in 1.0 s\x1b[0m\n  hello  sha256 ${DIGEST}`;

test('a line that is one compile with a read set is recorded as a build; the note says whether it matches, and onBuild hears who claimed it', async () => {
  const same = programBuilds({ [SOURCE]: DIGEST }, { signers: { [SOURCE]: [claim('ada', DIGEST, 5), claim('eve', 'f'.repeat(64), 6), claim('ada', DIGEST, 7)] } });
  const matched = await compiled(same);
  assert.ok(matched.text.endsWith('\n  Same bytes as the build claimed for these inputs.'), matched.text);
  assert.equal(matched.imageReads, 1, 'the image digest is read when a build needs it');
  assert.deepEqual(same.calls, [[`key${same.salt}:${SOURCE}`, `cas:sha256-${DIGEST}`, 'chronolog-build/cc/v1']], 'the read set\'s /mnt paths, the output left out');
  assert.deepEqual(matched.heard, [{ key: `key${same.salt}:${SOURCE}`, sha256: DIGEST, claimed: DIGEST, matches: true, claimers: ['ada'], path: 'hello' }],
    'the claimers are those who claimed the bytes found');
  // Built again on this page: what `find` gives is this device's own build, but Ada's claim still matches.
  const again = await compiled(same);
  assert.deepEqual(again.heard, [{ key: `key${same.salt}:${SOURCE}`, sha256: DIGEST, claimed: DIGEST, matches: true, claimers: ['ada'], path: 'hello' }]);
  const lonely = programBuilds();
  await compiled(lonely);
  const own = await compiled(lonely);
  assert.equal(own.text, plainNote, 'its own build alone is no one\'s claim');
  assert.deepEqual(own.heard.map(b => [b.claimed, b.matches]), [[null, null]]);

  const other = programBuilds({ [SOURCE]: 'f'.repeat(64) }, { signers: { [SOURCE]: [claim('eve', 'f'.repeat(64))] } });
  const differs = await compiled(other);
  assert.match(differs.text, /Not the bytes claimed for these inputs: your browser recorded the difference\./u);
  assert.deepEqual(differs.heard[0].claimers, ['eve']);
  const first = programBuilds();
  const alone = await compiled(first);
  assert.equal(alone.text, plainNote, 'no claim to compare with: no claim line');
  assert.equal(first.calls.length, 1, 'still recorded as this device\'s build');
  // No trusted build to take, but an untrusted signer claimed the same bytes: a match with anyone counts.
  const untrustedSame = await compiled(programBuilds({}, { signers: { [SOURCE]: [claim('mallory', 'f'.repeat(64)), claim('bob', DIGEST)] } }));
  assert.ok(untrustedSame.text.endsWith('\n  Same bytes as the build claimed for these inputs.'), untrustedSame.text);
  assert.deepEqual(untrustedSame.heard.map(b => [b.claimed, b.matches, b.claimers]), [[DIGEST, true, ['bob']]]);
  // A session that cannot list claims: the build found is compared, with nobody named.
  const unlisted = await compiled(programBuilds({ [SOURCE]: DIGEST }, { listsClaims: false }));
  assert.equal(unlisted.heard[0].matches, true);
  assert.equal(unlisted.heard[0].claimers, undefined);
});

test('nearest refusals: no read set or only its count, a line that does more than compile, a failed compile, or a session without builds record no build', async () => {
  const builds = programBuilds();
  const ok = { accepted: true, exitCode: 0 };
  for (const [line, result] of /** @type {[string, any][]} */ ([['cc hello.c -o hello', ok], ['cc hello.c -o hello', { ...ok, readsOver: 70 }],
    ['cc hello.c -o hello && ./hello', { ...ok, reads: READS }], ['cc a.c -o a && cc b.c -o b', { ...ok, reads: READS }],
    ['cc $CFLAGS hello.c -o hello', { ...ok, reads: READS }], ['cc hello.c -o hello', { ...ok, exitCode: 1, reads: READS }]])) {
    const { heard } = await compiled(builds, { line, result });
    assert.deepEqual(heard, [], line);
  }
  assert.deepEqual(builds.calls, [], 'a line that does more than compile is not claimed');
  // Found, but nobody claimed those bytes: this device's own earlier build, so no comparison.
  const mine = await compiled(programBuilds({ [SOURCE]: DIGEST }, { signers: { [SOURCE]: [] } }));
  assert.equal(mine.text, plainNote, "a build found that nobody claimed is this device's own");
  assert.deepEqual(mine.heard.map(b => [b.claimed, b.matches]), [[null, null]]);
  // builds-session's stand-in: no key, so nothing is looked up or claimed, and nobody hears of a build.
  const standIn = { key: async () => null, find: async () => assert.fail('no lookup'), built: async () => assert.fail('no claim'), claims: async () => assert.fail('no list') };
  const quiet = await compiled(standIn);
  assert.equal(quiet.text, plainNote);
  assert.deepEqual(quiet.heard, []);
  assert.deepEqual(await claimCompile({ builds: standIn, spec: { format: 'chronolog-build/cc/v1', source: 'x' }, sha256: 'a'.repeat(64) }),
    { key: null, sha256: 'a'.repeat(64), claimed: null, matches: null });
});

// Guard mutations on build-note.mjs: each must be caught by its designated assertion.
const NOTE = new URL('../../docs/tutorial/templates/desktop/build-note.mjs', import.meta.url);
const GUARDS = {
  'a line that does more than compile is not claimed': async mod => {
    const builds = programBuilds();
    for (const line of ['cc hello.c -o hello && ./hello', 'cc $CFLAGS hello.c -o hello']) await compiled(builds, { line, module: mod });
    return builds.calls.length === 0;
  },
  'the claimers are those who claimed the bytes found': async mod => {
    const b = await mod.withClaimers({ claims: async () => [claim('ada', DIGEST), claim('eve', 'f'.repeat(64))] }, { key: 'k', sha256: DIGEST, claimed: DIGEST, matches: true });
    return JSON.stringify(b.claimers) === '["ada"]';
  },
  "a build found that nobody claimed is this device's own": async mod => {
    const b = await mod.withClaimers({ claims: async () => [claim('eve', 'f'.repeat(64))] }, { key: 'k', sha256: DIGEST, claimed: DIGEST, matches: true });
    return b.claimed === null && b.matches === null;
  },
  'an untrusted difference is not evidence': async mod => {
    const b = await mod.withClaimers({ claims: async () => [claim('eve', 'f'.repeat(64))] }, { key: 'k', sha256: DIGEST, claimed: null, matches: null });
    const text = await compiled(programBuilds({}, { signers: { [SOURCE]: [claim('eve', 'f'.repeat(64))] } }), { module: mod }).then(r => r.text);
    return b.claimed === null && b.matches === null && !/recorded the difference/u.test(text);
  },
};
const MUTANTS = [
  ["if (claims && compileAlone(line) && files.length === 1", "if (claims && files.length === 1", 'a line that does more than compile is not claimed'],
  ["return !/[|&;<>`$'\"\\\\*?[\\]{}()~\\n]/u.test(text) && compilesOf(text).length === 1", 'return compilesOf(text).length >= 1', 'a line that does more than compile is not claimed'],
  ['const claimers = signers(c => c.outputRoot === found);', 'const claimers = signers(() => true);', 'the claimers are those who claimed the bytes found'],
  ['if (claimers.length) return { ...claim, claimers };', 'return { ...claim, claimers };', "a build found that nobody claimed is this device's own"],
  ['return { ...claim, claimed: null, matches: null, ...(differ.length', 'return { ...claim, claimed: differ.length ? \'f\'.repeat(64) : null, matches: differ.length ? false : null, ...(differ.length',
    'an untrusted difference is not evidence'],
];

test('an untrusted signer whose bytes differ is named neutrally, never as evidence against this build; a trusted difference is', async () => {
  // No trusted build to take (`find` gives nothing): Eve's and Mallory's different bytes are only listed.
  const one = await compiled(programBuilds({}, { signers: { [SOURCE]: [claim('eve', 'f'.repeat(64))] } }));
  assert.equal(one.text, `${plainNote}\n  Another builder's build differs; only trusted builders' results count.`);
  assert.deepEqual(one.heard.map(b => [b.claimed, b.matches, b.untrusted]), [[null, null, ['eve']]], 'an untrusted difference is not evidence');
  const two = await compiled(programBuilds({}, { signers: { [SOURCE]: [claim('eve', 'f'.repeat(64)), claim('mallory', 'e'.repeat(64)), claim('eve', 'd'.repeat(64))] } }));
  assert.match(two.text, /\n {2}2 other builders' builds differ; only trusted builders' results count\.$/u);
  assert.doesNotMatch(two.text, /recorded the difference/u);
  // Own earlier build found, nobody claimed it, Eve differs: still no evidence.
  const ownFound = await compiled(programBuilds({ [SOURCE]: DIGEST }, { signers: { [SOURCE]: [claim('eve', 'f'.repeat(64))] } }));
  assert.deepEqual(ownFound.heard.map(b => [b.claimed, b.matches, b.untrusted]), [[null, null, ['eve']]]);
  // Nearest case that is evidence: the build `find` took from trusted signers differs.
  const trusted = await compiled(programBuilds({ [SOURCE]: 'f'.repeat(64) }, { signers: { [SOURCE]: [claim('eve', 'f'.repeat(64))] } }));
  assert.match(trusted.text, /your browser recorded the difference/u);
  assert.deepEqual(trusted.heard.map(b => [b.matches, b.claimers]), [[false, ['eve']]]);
});

test('every claim guard holds, and each guard mutation is caught by its designated assertion', async () => {
  const failing = async mod => {
    const out = [];
    for (const [label, holds] of Object.entries(GUARDS)) if (!(await holds(mod))) out.push(label);
    return out;
  };
  assert.deepEqual(await failing(await import(NOTE.href)), [], 'the module as shipped keeps every guard');
  const source = await readFile(NOTE, 'utf8');
  for (const [from, to, designated] of MUTANTS) {
    assert.equal(source.split(from).length - 1, 1, `the mutation site occurs once: ${from}`);
    const mutant = await import('data:text/javascript,' + encodeURIComponent(source.replace(from, () => to)));
    const caught = await failing(mutant);
    assert.ok(caught.includes(designated), `"${designated}" catches: ${to} (caught: ${caught.join(', ') || 'nothing'})`);
  }
});

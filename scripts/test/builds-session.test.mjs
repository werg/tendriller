import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { demandExtensions } from '../../docs/tutorial/shared/helpers/demand-worker.mjs';
import { sessionBuilds } from '../../docs/tutorial/shared/helpers/builds-session.mjs';
import { claimCompile } from '../../docs/tutorial/templates/desktop/build-note.mjs';

// Builds through the page Worker, with fakes for Chronolog's `buildKey` and `programBuilds`
// (integration c59e9039): the real ones arrive with the pin.
const sha = text => createHash('sha256').update(text).digest('hex');
const buildKey = spec => sha(JSON.stringify([spec.format, spec.source, spec.profile, spec.limits]));
const AT = { domain: 'os', topic: 'os/desktop' };
const spec = (source = sha('hello.c')) => ({ format: 'chronolog-build/cc/v1', source, profile: { driver: 'chronolog-cc' }, limits: { maxMemoryBytes: 1 << 26 } });
const RANK = { read: 0, write: 1, admin: 2 };

/** A Worker app whose session keeps its own builds and knows others' agreeing claims. */
function fakeApp({ claimed = new Map() } = {}) {
  const own = new Map(), log = [];
  return {
    log, own,
    session: {
      programBuilds: async at => {
        log.push(['open', at.domain, at.topic]);
        return {
          find: key => (own.get(key) ?? claimed.get(key))?.slice('cas:sha256-'.length),
          built: (key, ref, format) => { log.push(['built', key, ref, format]); own.set(key, ref); },
          claims: key => (claimed.has(key) ? [{ signerHex: 'ada', outputRoot: claimed.get(key), atMs: 5, extra: 'dropped' }, { signerHex: 7 }] : []),
        };
      },
    },
  };
}

/** A page session over the Worker's extensions, served to a port with `access`, as the log owner does. */
function pageOver(worker, access = 'admin') {
  return { extensions: { call: async (method, args) => {
    if (!Object.hasOwn(worker.methods, method) || RANK[access] < RANK[worker.access[method]]) {
      throw Object.assign(new Error(`ext:${method} is not available here`), { code: 'LOG_OWNER_METHOD_REFUSED' });
    }
    return worker.methods[method](...args);
  } } };
}

test('a compile takes the agreeing claim, records its own build once, and says whether the bytes match', async () => {
  const theirs = sha('their bytes');
  const app = fakeApp({ claimed: new Map([[buildKey(spec()), `cas:sha256-${theirs}`]]) });
  const worker = demandExtensions(app, { buildKey });
  assert.equal(worker.access['builds.built'], 'admin', 'claiming a build is for the page\'s own documents only');
  assert.equal(worker.access['builds.key'], 'read');
  assert.equal(worker.access['builds.find'], 'read');
  const builds = sessionBuilds(pageOver(worker), AT);
  assert.equal(builds.native, 'worker');
  const same = await claimCompile({ builds, spec: spec(), sha256: theirs });
  assert.deepEqual(same, { key: buildKey(spec()), sha256: theirs, claimed: theirs, matches: true });
  assert.deepEqual(app.log, [['open', 'os', 'os/desktop'], ['built', buildKey(spec()), `cas:sha256-${theirs}`, 'chronolog-build/cc/v1']], 'one programBuilds per target');
  const other = spec(sha('other.c'));
  const mine = sha('my bytes');
  assert.deepEqual(await claimCompile({ builds, spec: other, sha256: mine }), { key: buildKey(other), sha256: mine, claimed: null, matches: null }, 'nobody claimed it: no comparison');
  assert.equal(await builds.find(buildKey(other)), mine, 'own build first, afterwards');
});

test('the Worker claims only keys it computed, in their format, with a program ref, from an admin port', async () => {
  const app = fakeApp();
  const worker = demandExtensions(app, { buildKey });
  const { methods } = worker;
  const key = await methods['builds.key'](spec());
  const ref = `cas:sha256-${sha('x')}`;
  await assert.rejects(() => methods['builds.built'](AT, sha('unknown'), ref, 'chronolog-build/cc/v1'), /BUILD_KEY_UNKNOWN/, 'a key this Worker never computed');
  await assert.rejects(() => methods['builds.built'](AT, key, ref, 'chronolog-build/other/v1'), /BUILD_FORMAT_MISMATCH/);
  await assert.rejects(() => methods['builds.built'](AT, key, sha('x'), 'chronolog-build/cc/v1'), /BUILD_REF_INVALID/);
  await assert.rejects(() => methods['builds.built']({ domain: 'os' }, key, ref, 'chronolog-build/cc/v1'), /DEMAND_TARGET/, 'a build names its domain and topic');
  await assert.rejects(() => methods['builds.key']({ ...spec(), format: 'cc' }), /BUILD_SPEC_INVALID/);
  await assert.rejects(() => methods['builds.find'](AT, 'not-a-key'), /BUILD_KEY_INVALID/);
  assert.deepEqual(app.log.filter(([kind]) => kind === 'built'), [], 'nothing was claimed');

  // A document with read access (an app frame) may look builds up but not claim one
  const frame = sessionBuilds(pageOver(worker, 'read'), AT);
  const frameKey = await frame.key(spec());
  assert.equal(frameKey, key);
  assert.equal(await frame.find(frameKey), null);
  assert.equal(await frame.built(frameKey, ref, 'chronolog-build/cc/v1'), false, 'refused: answered as nothing claimed');
  assert.equal(await frame.find(frameKey), null, 'and the lookup still asks the Worker');
  assert.deepEqual(app.log.filter(([kind]) => kind === 'built'), []);
  assert.equal(await methods['builds.built'](AT, key, ref, 'chronolog-build/cc/v1'), true);
  assert.equal(app.own.get(key), ref);
});

test('without builds the page claims nothing and shows no comparison', async () => {
  assert.deepEqual(await claimCompile({ builds: sessionBuilds(null, AT), spec: spec(), sha256: sha('b') }), { key: null, sha256: sha('b'), claimed: null, matches: null });
  // An older Worker, and one whose session has no programBuilds
  const older = sessionBuilds(pageOver({ methods: {}, access: {} }), AT);
  assert.deepEqual(await claimCompile({ builds: older, spec: spec(), sha256: sha('b') }), { key: null, sha256: sha('b'), claimed: null, matches: null });
  const bare = demandExtensions({ session: {} }, { buildKey });
  const noBuilds = sessionBuilds(pageOver(bare), AT);
  const key = await noBuilds.key(spec());
  assert.equal(key, buildKey(spec()));
  assert.equal(await noBuilds.find(key), null);
  assert.equal(await noBuilds.built(key, `cas:sha256-${sha('b')}`, 'chronolog-build/cc/v1'), false);
});

test('who claimed a build reaches a read-only port as plain claims; a Worker or session that cannot say answers null', async () => {
  const theirs = `cas:sha256-${sha('their bytes')}`;
  const app = fakeApp({ claimed: new Map([[buildKey(spec()), theirs]]) });
  const worker = demandExtensions(app, { buildKey });
  assert.equal(worker.access['builds.claims'], 'read');
  const builds = sessionBuilds(pageOver(worker, 'read'), AT);
  const key = await builds.key(spec());
  assert.deepEqual(await builds.claims(key), [{ signerHex: 'ada', outputRoot: theirs, atMs: 5 }], 'plain claims, a malformed one left out');
  assert.deepEqual(await builds.claims(await builds.key(spec(sha('other.c')))), []);
  await assert.rejects(worker.methods['builds.claims'](AT, 'nope'), { code: 'BUILD_KEY_INVALID' });
  // Nearest refusals: an older Worker, a session without claims, the stand-in, a session in this thread without them
  assert.equal(await sessionBuilds(pageOver({ methods: {}, access: {} }), AT).claims(key), null);
  const noList = { session: { programBuilds: async () => ({ find: () => undefined, built: () => {} }) } };
  assert.equal(await sessionBuilds(pageOver(demandExtensions(noList, { buildKey })), AT).claims(key), null);
  assert.equal(await sessionBuilds(null, AT).claims(key), null);
  assert.equal(await sessionBuilds(noList, AT, { buildKey }).claims(key), null);
  assert.deepEqual(await sessionBuilds(app, AT, { buildKey }).claims(key), [{ signerHex: 'ada', outputRoot: theirs, atMs: 5, extra: 'dropped' }, { signerHex: 7 }]);
});

test('a session in this thread is used as is', async () => {
  const app = fakeApp();
  const builds = sessionBuilds(app, AT, { buildKey });
  assert.equal(builds.native, true);
  const key = await builds.key(spec());
  assert.equal(await builds.built(key, `cas:sha256-${sha('n')}`, 'chronolog-build/cc/v1'), true);
  assert.equal(await builds.find(key), sha('n'));
});

// Guard mutations on the Worker's source: each must be caught by its designated assertion.
const SOURCE = new URL('../../docs/tutorial/shared/helpers/demand-worker.mjs', import.meta.url);
const GUARDS = {
  'only admin ports claim': async mod => mod.demandExtensions(fakeApp(), { buildKey }).access['builds.built'] === 'admin',
  'only computed keys are claimed': async mod => {
    const { methods } = mod.demandExtensions(fakeApp(), { buildKey });
    return methods['builds.built'](AT, sha('unknown'), `cas:sha256-${sha('x')}`, 'chronolog-build/cc/v1').then(() => false, error => error.code === 'BUILD_KEY_UNKNOWN');
  },
  'a claim keeps its spec format': async mod => {
    const { methods } = mod.demandExtensions(fakeApp(), { buildKey });
    const key = await methods['builds.key'](spec());
    return methods['builds.built'](AT, key, `cas:sha256-${sha('x')}`, 'chronolog-build/other/v1').then(() => false, error => error.code === 'BUILD_FORMAT_MISMATCH');
  },
};
const MUTANTS = [
  ["  access['builds.built'] = 'admin';", '', 'only admin ports claim'],
  ["if (typeof key !== 'string' || !keyed.has(key)) throw failure('BUILD_KEY_UNKNOWN');", "if (typeof key !== 'string' || !HEX64.test(key)) throw failure('BUILD_KEY_UNKNOWN');", 'only computed keys are claimed'],
  ["if (format !== keyed.get(key)) throw failure('BUILD_FORMAT_MISMATCH');", '', 'a claim keeps its spec format'],
];

test('every builds guard holds, and each guard mutation is caught by its designated assertion', async () => {
  const failing = async mod => {
    const out = [];
    for (const [label, holds] of Object.entries(GUARDS)) if (!(await holds(mod))) out.push(label);
    return out;
  };
  assert.deepEqual(await failing({ demandExtensions }), [], 'the module as shipped keeps every guard');
  const source = await readFile(SOURCE, 'utf8');
  for (const [from, to, designated] of MUTANTS) {
    assert.equal(source.split(from).length - 1, 1, `the mutation site occurs once: ${from}`);
    const mutant = await import('data:text/javascript,' + encodeURIComponent(source.replace(from, to)));
    const caught = await failing(mutant);
    assert.ok(caught.includes(designated), `"${designated}" catches: ${to || '(deleted) ' + from} (caught: ${caught.join(', ') || 'nothing'})`);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { demandExtensions, type BuildSpec as DemandBuildSpec, type WorkerApp } from '../../docs/tutorial/shared/helpers/demand-worker.ts';
import { sessionBuilds } from '../../docs/tutorial/shared/helpers/builds-session.ts';
import { claimCompile, type BuildSpec } from '../../docs/tutorial/templates/desktop/build-note.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

// Builds through the page Worker, with fakes for Chronolog's `buildKey` and `programBuilds`
// (integration c59e9039): the real ones arrive with the pin.
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const buildKey = (s: DemandBuildSpec): string => sha(JSON.stringify([s.format, s.source, s.profile, s.limits]));
const AT = { domain: 'os', topic: 'os/desktop' };

// A compile's spec, with only what the build key reads.
const spec = (source = sha('hello.c')): BuildSpec =>
  fake<BuildSpec>({
    format: 'chronolog-build/cc/v1',
    source,
    profile: { driver: 'chronolog-cc' },
    limits: { maxMemoryBytes: 1 << 26 },
  });

const RANK: Record<string, number> = { read: 0, write: 1, admin: 2 };

/** A Worker app whose session keeps its own builds and knows others' agreeing claims. */
function fakeApp({ claimed = new Map<string, string>() } = {}) {
  const own = new Map<string, string>();
  const log: Array<string[]> = [];
  return {
    log,
    own,
    session: {
      programBuilds: async (at: { domain: string; topic: string }) => {
        log.push(['open', at.domain, at.topic]);
        return {
          find: (key: string) => (own.get(key) ?? claimed.get(key))?.slice('cas:sha256-'.length),
          built: (key: string, ref: string, format: string) => {
            log.push(['built', key, ref, format]);
            own.set(key, ref);
          },
          claims: (key: string) => (claimed.has(key)
            ? [{ signerHex: 'ada', outputRoot: claimed.get(key), atMs: 5, extra: 'dropped' }, { signerHex: 7 }]
            : []),
        };
      },
    },
  };
}

interface WorkerExtensionSet {
  methods: object;
  access: Record<string, string>;
}

/** A page session over the Worker's extensions, served to a port with `access`, as the log owner does. */
function pageOver(worker: WorkerExtensionSet, access = 'admin') {
  const methods = worker.methods as Record<string, (...args: unknown[]) => unknown>;
  return {
    extensions: {
      call: async (method: string, args: unknown[]) => {
        if (!Object.hasOwn(methods, method) || RANK[access] < RANK[worker.access[method]]) {
          throw Object.assign(new Error(`ext:${method} is not available here`), { code: 'LOG_OWNER_METHOD_REFUSED' });
        }
        return methods[method](...args);
      },
    },
  };
}

// A partial Worker `app`: these calls reach only its session's program builds.
const workerApp = (standIn: unknown): WorkerApp => standIn as WorkerApp;

test('a compile takes the agreeing claim, records its own build once, and says whether the bytes match', async () => {
  const theirs = sha('their bytes');
  const app = fakeApp({ claimed: new Map([[buildKey(spec()), `cas:sha256-${theirs}`]]) });
  const worker = demandExtensions(workerApp(app), { buildKey });
  assert.equal(worker.access['builds.built'], 'admin', "claiming a build is for the page's own documents only");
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
  const worker = demandExtensions(workerApp(app), { buildKey });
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
  const frameKey = present(await frame.key(spec()));
  assert.equal(frameKey, key);
  assert.equal(await frame.find(frameKey), null);
  assert.equal(await frame.built(frameKey, ref, 'chronolog-build/cc/v1'), false, 'refused: answered as nothing claimed');
  assert.equal(await frame.find(frameKey), null, 'and the lookup still asks the Worker');
  assert.deepEqual(app.log.filter(([kind]) => kind === 'built'), []);
  assert.equal(await methods['builds.built'](AT, frameKey, ref, 'chronolog-build/cc/v1'), true);
  assert.equal(app.own.get(frameKey), ref);
});

test('without builds the page claims nothing and shows no comparison', async () => {
  assert.deepEqual(await claimCompile({ builds: sessionBuilds(null, AT), spec: spec(), sha256: sha('b') }), { key: null, sha256: sha('b'), claimed: null, matches: null });
  // An older Worker, and one whose session has no programBuilds
  const older = sessionBuilds(pageOver({ methods: {}, access: {} }), AT);
  assert.deepEqual(await claimCompile({ builds: older, spec: spec(), sha256: sha('b') }), { key: null, sha256: sha('b'), claimed: null, matches: null });
  const bare = demandExtensions(workerApp({ session: {} }), { buildKey });
  const noBuilds = sessionBuilds(pageOver(bare), AT);
  const key = await noBuilds.key(spec());
  assert.equal(key, buildKey(spec()));
  assert.equal(await noBuilds.find(key), null);
  assert.equal(await noBuilds.built(key, `cas:sha256-${sha('b')}`, 'chronolog-build/cc/v1'), false);
});

test('who claimed a build reaches a read-only port as plain claims; a Worker or session that cannot say answers null', async () => {
  const theirs = `cas:sha256-${sha('their bytes')}`;
  const app = fakeApp({ claimed: new Map([[buildKey(spec()), theirs]]) });
  const worker = demandExtensions(workerApp(app), { buildKey });
  assert.equal(worker.access['builds.claims'], 'read');
  const builds = sessionBuilds(pageOver(worker, 'read'), AT);
  const key = await builds.key(spec());
  assert.deepEqual(await builds.claims(key), [{ signerHex: 'ada', outputRoot: theirs, atMs: 5 }], 'plain claims, a malformed one left out');
  assert.deepEqual(await builds.claims(await builds.key(spec(sha('other.c')))), []);
  await assert.rejects(worker.methods['builds.claims'](AT, 'nope'), { code: 'BUILD_KEY_INVALID' });
  // Nearest refusals: an older Worker, a session without claims, the stand-in, a session in this thread without them
  assert.equal(await sessionBuilds(pageOver({ methods: {}, access: {} }), AT).claims(key), null);
  const noList = { session: { programBuilds: async () => ({ find: () => undefined, built: () => {} }) } };
  assert.equal(await sessionBuilds(pageOver(demandExtensions(workerApp(noList), { buildKey })), AT).claims(key), null);
  assert.equal(await sessionBuilds(null, AT).claims(key), null);
  assert.equal(await sessionBuilds(noList, AT, { buildKey }).claims(key), null);
  assert.deepEqual(await sessionBuilds(app, AT, { buildKey }).claims(key), [{ signerHex: 'ada', outputRoot: theirs, atMs: 5, extra: 'dropped' }, { signerHex: 7 }]);
});

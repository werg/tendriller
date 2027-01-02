// "Set up" means the host holds it (session/log-member-keys.ts): a passkey keyring, Home's
// keyring, a Home recovery code and central access count as on only once the host has stored the
// keyring's admission, wrap key and lockboxes. While an enrollment runs, and after one that stopped
// part way, the admission state lists the keyring as `settingUp` and counts it for nothing; enrolling
// again finishes what is missing instead of answering "done" for a keyring the host holds no keys
// for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesToHex } from '@chronolog/peer-session';
import { createLogIdentity } from '@chronolog/peer-session/log-service';
import { admissionExtensions } from '../../session/log-admission.ts';
import { homeExtensions } from '../../session/log-home.ts';
import { setCentralAccess, type CentralAccessRoute } from '../../session/log-central-access.ts';
import { pageLogHost } from './page-log-fixture.ts';
import { fake } from './helpers/fake.ts';

const notes = `
export default {
  reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload.arguments] }; },
  query(state) { return state ?? []; },
};
`;
const imports = { 'app/notes': notes };
const topics = { notes: { module: 'app/notes', initialState: [] } };

type FixtureHost = ReturnType<typeof pageLogHost>;

/**
 * The host's lockbox store, made to fail (`down = n`: the next n calls) or to wait (`hold()`
 * returns a release function), as a dropped connection or a slow host would.
 */
function lockboxStore(service: FixtureHost['service']) {
  const store = service.storeLockboxes.bind(service);
  const control = {
    down: 0,
    held: null as Promise<void> | null,
    calls: 0,
    hold() {
      let release!: () => void;
      control.held = new Promise<void>(resolve => { release = resolve; });
      return () => { control.held = null; release(); };
    },
  };
  service.storeLockboxes = async (...args: Parameters<typeof store>) => {
    control.calls += 1;
    if (control.held) await control.held;
    if (control.down > 0) {
      control.down -= 1;
      throw Object.assign(Error('HOST_UNAVAILABLE: the lockbox store is down'), { code: 'HOST_UNAVAILABLE' });
    }
    return store(...args);
  };
  return control;
}

async function ownerPage(host: FixtureHost) {
  const page = await host.open({ imports, topics });
  await (await page.app.write('notes', 'add', { command: 'add', arguments: { text: 'before the keyring' } })).finalized();
  return page;
}

test('a passkey enrollment that stopped part way is not on; enrolling again finishes it once the host holds the keys', { timeout: 120_000 }, async () => {
  const host = pageLogHost();
  const owner = await ownerPage(host);
  const lockboxes = lockboxStore(host.service);
  const admission = admissionExtensions(owner.app);
  const secret = 'ab'.repeat(32);

  // The keyring is admitted, but its lockboxes never reach the host
  lockboxes.down = 10;
  await assert.rejects(admission.methods['admission.keyring.enroll'](secret, { scope: 'account' }), /HOST_UNAVAILABLE/u);
  let state = await admission.methods['admission.state']();
  assert.equal(state.keyrings.length, 1, 'the log names the keyring');
  assert.equal(state.keyrings[0].settingUp, true, 'but it is still being set up: no view shows it as on');

  // Trying again while the host still refuses fails visibly, not with "already set up"
  lockboxes.down = 10;
  await assert.rejects(admission.methods['admission.keyring.enroll'](secret, { scope: 'account' }), { code: 'MEMBER_KEYS_NOT_STORED' });
  assert.equal((await admission.methods['admission.state']()).keyrings[0].settingUp, true);

  // Once the host takes them, enrolling again delivers the missing lockboxes and only then answers
  lockboxes.down = 0;
  const again = await admission.methods['admission.keyring.enroll'](secret, { scope: 'account' });
  assert.equal(again.created, false);
  assert.equal(again.repaired, true, 'it stored what the host lacked');
  state = await admission.methods['admission.state']();
  assert.deepEqual(state.keyrings.map(k => [k.publicKey, k.scope, k.settingUp, k.made?.mine]), [[again.keyring, 'account', undefined, true]], 'now it is on');
  await owner.app.close(); // nobody who holds a key is online

  // The passkey opens the page on a new device of the account: the host really holds the keys
  const phone = await host.open({ imports, topics });
  const mine = admissionExtensions(phone.app);
  assert.equal((await mine.methods['admission.state']()).waitingForKeys, true);
  const unlocked = await mine.methods['admission.keyring.unlock'](secret);
  assert.ok(unlocked.keys > 0);
  assert.deepEqual((phone.app.topic('notes') as { text: string }[]).map(n => n.text), ['before the keyring']);
  await host.close();
});

test('a passkey set up in full is a no-op to set up again; one whose lockboxes the host lost is repaired in the same session', { timeout: 120_000 }, async () => {
  const host = pageLogHost();
  const owner = await ownerPage(host);
  const lockboxes = lockboxStore(host.service);
  const admission = admissionExtensions(owner.app);
  const secret = '9a'.repeat(32);
  const done = await admission.methods['admission.keyring.enroll'](secret, { scope: 'account' });
  assert.equal(done.created, true);
  const calls = lockboxes.calls;
  assert.deepEqual(await admission.methods['admission.keyring.enroll'](secret, { scope: 'account' }),
    { keyring: done.keyring, scope: 'account', created: false, repaired: false });
  assert.equal(lockboxes.calls, calls, 'nothing was stored again');

  // The host loses its copy. This device delivered those lockboxes itself, in this session, and
  // still asks the host again instead of answering "already set up"
  const store = host.service.store;
  for (const { key } of await store.entries?.() ?? []) if (/\/lbr?\//u.test(key) && key.includes(done.keyring)) await store.delete?.(key);
  const repaired = await admission.methods['admission.keyring.enroll'](secret, { scope: 'account' });
  assert.equal(repaired.created, false);
  assert.equal(repaired.repaired, true);
  await owner.app.close(); // nobody who holds a key is online

  const phone = await host.open({ imports, topics });
  const unlocked = await admissionExtensions(phone.app).methods['admission.keyring.unlock'](secret);
  assert.ok(unlocked.keys > 0);
  assert.deepEqual((phone.app.topic('notes') as { text: string }[]).map(n => n.text), ['before the keyring']);
  await host.close();
});

test('connecting to Home: Home\'s keyring counts (homeSharing) only once its keys are stored, and the state says so when that happens', { timeout: 120_000 }, async () => {
  const host = pageLogHost();
  const owner = await ownerPage(host);
  const lockboxes = lockboxStore(host.service);
  const admission = admissionExtensions(owner.app);
  const pushed: { homeSharing?: boolean; keyrings?: { scope: string; settingUp?: boolean }[] }[] = [];
  const stop = admission.subscribe(message => {
    if ('state' in message && message.state) pushed.push(message.state as typeof pushed[number]);
  });
  const release = lockboxes.hold();
  const enrolling = admission.methods['admission.keyring.enroll']('cd'.repeat(32), { scope: 'home' });
  // The admission settles while the lockboxes wait at the host
  for (let i = 0; i < 200 && lockboxes.calls === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(lockboxes.calls > 0, 'the delivery reached the host');
  const during = await admission.methods['admission.state']();
  assert.equal(during.homeSharing, false, 'not connected while the keys are being saved');
  assert.deepEqual(during.keyrings.map(k => [k.scope, k.settingUp]), [['home', true]]);
  release();
  const done = await enrolling;
  assert.equal(done.created, true);
  const after = await admission.methods['admission.state']();
  assert.equal(after.homeSharing, true);
  // The view hears about it without any other change on the log
  for (let i = 0; i < 200 && !pushed.some(s => s.homeSharing); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(pushed.some(s => s.keyrings?.some(k => k.scope === 'home' && k.settingUp)), 'a pushed state showed it being set up');
  assert.ok(pushed.at(-1)?.homeSharing, 'the last pushed state shows it connected');
  stop();
  await host.close();
});

test('Home recovery that stopped part way is not on; enabling again finishes it, and the code opens Home on a new device', { timeout: 120_000 }, async () => {
  const host = pageLogHost();
  const groups = { access: { members: ['owner', 'home-recovery'], agents: false } };
  // Home's own key group, with the topic below its name
  const open = () => host.open({ imports, topics: { 'access/notes': topics.notes }, groups });
  const first = await open();
  await (await first.app.write('access/notes', 'add', { command: 'add', arguments: { text: 'bank login' } })).finalized();
  const copies = new Map<string, unknown>();
  const backup = async (input?: { action?: string }) => {
    if (!input) return { accountStorage: true, passkeyStorage: false, hosted: copies.has('hosted'), passkey: false };
    if (input.action === 'save-hosted') { copies.set('hosted', input); return { saved: true }; }
    throw Error(`unexpected ${input.action}`);
  };
  const home = homeExtensions(first.app, { identity: first.identity, backup: fake(backup) });
  const admission = admissionExtensions(first.app);
  const lockboxes = lockboxStore(host.service);
  const code = 'ef'.repeat(32);
  lockboxes.down = 10;
  await assert.rejects(home.methods['homeRecovery.enable'](code, { hosted: true }), /HOST_UNAVAILABLE/u);
  assert.equal((await admission.methods['admission.state']()).homeRecoveryEnabled, false, 'recovery is not on: the host holds no keys for the code');
  assert.equal(copies.size, 0, 'and no copy of a code that opens nothing was kept');
  lockboxes.down = 10;
  await assert.rejects(home.methods['homeRecovery.enable'](code, { hosted: true }), { code: 'MEMBER_KEYS_NOT_STORED' });
  assert.equal((await admission.methods['admission.state']()).homeRecoveryEnabled, false);
  lockboxes.down = 0;
  await home.methods['homeRecovery.enable'](code, { hosted: true });
  assert.equal((await admission.methods['admission.state']()).homeRecoveryEnabled, true);
  assert.equal(copies.size, 1);
  await first.app.close();

  const phone = await open();
  const recovered = await homeExtensions(phone.app, { identity: phone.identity, backup: fake(backup) }).methods['homeRecovery.open'](code);
  assert.equal(recovered.recovered, true);
  assert.deepEqual((phone.app.topic('access/notes') as { text: string }[]).map(n => n.text), ['bank login']);
  await host.close();
});

test('central access is on only once the host holds its keyring\'s keys; a failed attempt can be finished', { timeout: 120_000 }, async () => {
  const host = pageLogHost();
  const owner = await ownerPage(host);
  const lockboxes = lockboxStore(host.service);
  const courier = createLogIdentity();
  const offer = { keyring: courier.publicKeyHex, wrapKey: bytesToHex(courier.wrapPublicKey) };
  const route: CentralAccessRoute = async method => (method === 'PUT' ? { offer } : method === 'DELETE' ? {} : { state: 'on' });
  const central = () => admissionExtensions(owner.app).methods['admission.state']().then(s => s.centralAccess);
  lockboxes.down = 10;
  await assert.rejects(setCentralAccess(owner.app, route, true), /HOST_UNAVAILABLE/u);
  assert.equal(await central(), false, 'admitted, but its keys are not with the host');
  lockboxes.down = 0;
  await setCentralAccess(owner.app, route, true);
  assert.equal(await central(), true);
  // The host's keyring opens the current keys sealed to it
  const regs = owner.app.session.authority.latest().registers;
  const wanted = [...regs.groups].map(([group, g]) => ({ group, epoch: g.currentEpoch, recipientHex: courier.id }));
  const held = await owner.app.session.lockboxPresence(wanted);
  assert.equal(held.size, wanted.length);
  await host.close();
});

// Home's side of "Connect to Home" (docs/tutorial/templates/home/connect-arrival.ts), its imports stubbed
async function connectArrivalModule() {
  const { build } = await import('../lib/esbuild.ts');
  const entry = new URL('../../docs/tutorial/templates/home/connect-arrival.ts', import.meta.url).pathname;
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    write: false,
    plugins: [{
      name: 'stub-imports',
      setup(b) {
        b.onResolve({ filter: /^(@tendriller\/|\.\/(account-api|home-session)\.(?:mjs|ts)$)/ }, args => ({ path: args.path, namespace: 'stub' }));
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: 'export const answerHomeLink = () => {}, branded = text => text, adoptDesign = () => {}, el = () => ({}), observeAdmission = () => {}, waitingApprovalWords = () => ({}), accountGet = () => {}, openHome = () => {}, errorMessage = error => error?.message;',
          loader: 'js',
        }));
      },
    }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`) as Promise<{
    saveHomeConnection(
      session: { command(name: string, input: Record<string, unknown>): Promise<{ materialized(): Promise<{ outcome: string; rejectionCode?: string }>; finalized?(): never }>; sync(): Promise<void> },
      request: { pageId: string; origin: string },
      item: { title: string; url: string; logId: string },
      status: { textContent: string },
    ): Promise<void>;
  }>;
}

test('Connect to Home says "You can close this window" once the connection is applied and handed to the host, never waiting for finality, and says so when it is refused', async () => {
  const { saveHomeConnection } = await connectArrivalModule();
  const request = { pageId: 'abcdefghijkl', origin: 'https://notes.test' };
  const item = { title: 'Notes', url: 'https://notes.test/', logId: 'f'.repeat(64) };
  const steps: [string, string][] = [];
  const status = { textContent: '' };
  const session = {
    command: async (name: string, input: Record<string, unknown>) => {
      assert.equal(name, 'connectLink');
      assert.equal(input.logId, item.logId);
      steps.push(['command', status.textContent]);
      // Applied on this device at once; finality is never asked for
      return { materialized: async () => ({ outcome: 'accepted' }), finalized: () => { throw Error('finality is never awaited'); } };
    },
    sync: async () => { steps.push(['sync', status.textContent]); },
  };
  await saveHomeConnection(session, request, item, status);
  assert.deepEqual(steps, [['command', 'Saving the connection in your Home…'], ['sync', 'Saving the connection in your Home…']]);
  assert.equal(status.textContent, 'Connected to Home. You can close this window.');

  const refusing = {
    command: async () => ({ materialized: async () => ({ outcome: 'rejected', rejectionCode: 'CONTENT_UNAVAILABLE' }) }),
    sync: async () => { throw Error('a refused connection is not handed on'); },
  };
  const refused = { textContent: '' };
  await assert.rejects(saveHomeConnection(refusing, request, item, refused), /CONTENT_UNAVAILABLE/u);
  assert.equal(refused.textContent, 'Saving the connection in your Home…');
});

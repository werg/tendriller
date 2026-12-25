// `pkg add` in a Shared VM's terminal (docs/tutorial/templates/desktop/root-runs.mjs) on a real log and
// OS: members see the question, the device that asked runs the approved command once, and nothing is
// installed without the vote except by an administrator.
import assert from 'node:assert/strict';
import test from 'node:test';
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy } from '@chronolog/peer-session';
import { contentInStore } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { bindOsServices, createOs, runOnOs } from '@chronolog/wasm-os';
import { putNixCatalogueMount } from '@chronolog/wasm-os/nix-catalogue';
import { loadNixCatalogue } from '@chronolog/wasm-os/nix-catalogue-node';
import { runApproved } from '@chronolog/wasm-os/root-run';
import { followRootRequests, packageChanges, requestText } from '../../docs/tutorial/templates/desktop/root-runs.mjs';

/** @import { TestContext } from 'node:test' */
/** @typedef {import('../../docs/tutorial/templates/desktop/root-runs.mjs').RootRequest} RootRequest */

/** Two members' devices on a page whose host holds the catalogue. @param {TestContext} t */
async function openDesktop(t) {
  const { catalogue } = await loadNixCatalogue();
  const held = new Set(catalogue.packages.flatMap(p => p.commands.map(c => c.ref.slice('cas:sha256-'.length))));
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore(),
    content: [contentInStore({ store: new MemoryBytesStore(), whole: async hashes => hashes.map(h => held.has(h)) })] });
  const creator = createLogIdentity(), other = createLogIdentity();
  const genesis = await createLog(host, { finality: notaryPolicy(host.info().issuerPublicKeyHex, { quietMs: 60_000, intervalMs: 0 }), creator,
    domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' }, topics: ['vfs', 'os/desktop', 'sudo'] }] });
  await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: other.publicKeyHex, role: 'writer' });
  const open = async (/** @type {typeof creator} */ identity) => {
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive: { policy: { mode: 'execute' } } });
    t.after(() => app.close());
    await app.sync();
    return app;
  };
  const admin = await open(creator);
  await createOs(admin, { name: 'desktop', sudoTopic: 'sudo', packages: { catalogue: await putNixCatalogueMount(admin.cas, catalogue) } });
  await bindOsServices(admin, { name: 'desktop', mail: null, voters: 'members', minQuorum: 2 });
  const member = await open(other);
  return { admin, member };
}

/** One device's Desktop: what it shows, and the update it does with each snapshot. @param {LogApplicationSession} app @param {boolean} administrator */
function desktop(app, administrator) {
  /** @type {{ message: string, tone?: string, press: (text: string) => Promise<unknown>, open: boolean }[]} */
  const shown = [];
  const follow = followRootRequests({
    me: () => ({ principals: [app.publicKeyHex], device: app.publicKeyHex, administrator }),
    notify(message, { tone, actions = [] }) {
      const notice = { message, tone, open: true, press: async (/** @type {string} */ text) => {
        const action = actions.find(a => a.text === text);
        assert.ok(action, `no "${text}" in: ${message}`);
        await action.onClick();
      } };
      shown.push(notice);
      return { dismiss() { notice.open = false; } };
    },
    read: async id => /** @type {RootRequest | null} */ (await app.query('sudo', { query: 'get', arguments: { id, nowMs: Date.now() } })),
    run: id => runApproved(app, { id, name: 'desktop', domain: 'os', sudo: 'sudo' }),
    vote: async (id, approve) => assert.equal((await runOnOs(app, { name: 'desktop', cmd: `sudo --vote '${id}' ${approve ? 'yes' : 'no'}`, writes: ['sudo'] })).result.exitCode, 0),
    async change(updates) {
      const op = await app.submit({ content: updates.flatMap(u => u.input.ref ? [u.input.ref.slice('cas:sha256-'.length)] : []), updates: updates.map(u => ({ topic: 'os/desktop', ...u })) });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'refused');
    },
  });
  const packages = async () => /** @type {{ packages: Record<string, { ref: string }> }} */ (await app.query('os/desktop', { query: 'environment' })).packages;
  return { shown, packages, async update() {
    await app.sync();
    await follow(/** @type {RootRequest[]} */ (await app.query('sudo', { query: 'recent', arguments: {} })), await packages());
    await app.sync();
  } };
}

const terminal = (/** @type {LogApplicationSession} */ app, /** @type {string} */ cmd) => runOnOs(app, { name: 'desktop', cmd, writes: ['sudo'] });

test('a member’s pkg add installs once another member approves it, on the device that asked', { timeout: 120_000 }, async t => {
  const { admin, member } = await openDesktop(t);
  const asker = desktop(member, false), approver = desktop(admin, true);
  assert.equal((await terminal(member, 'pkg add figlet')).result.exitCode, 0);

  await asker.update();
  assert.deepEqual(asker.shown, [], 'the one who asked has nothing to answer');
  assert.equal((await asker.packages()).figlet, undefined, 'and nothing is installed without the vote');
  await approver.update();
  await approver.update();
  assert.equal(approver.shown.length, 1, 'one question, however often the page updates');
  await approver.shown[0].press('Approve');
  await approver.update();
  assert.equal(approver.shown[0].open, false);
  assert.equal((await approver.packages()).figlet, undefined, 'an approval runs on the device that asked');

  await asker.update();
  await asker.update();
  assert.deepEqual(asker.shown.map(n => n.tone), ['ok']);
  await approver.update();
  assert.ok((await approver.packages()).figlet, 'the package is there for everyone');
  assert.equal(approver.shown.length, 1);
});

test('a refused request installs nothing; an administrator alone installs without a vote', { timeout: 120_000 }, async t => {
  const { admin, member } = await openDesktop(t);
  const asker = desktop(member, false), alone = desktop(admin, true);
  await terminal(member, 'pkg add figlet');
  await alone.update();
  await alone.shown[0].press('Refuse');
  await terminal(admin, 'pkg add figlet');
  await alone.update();
  assert.equal(alone.shown.length, 2);
  assert.equal((await alone.packages()).figlet, undefined);
  await alone.shown[1].press('Install now');
  assert.ok((await alone.packages()).figlet);
  await alone.update();
  assert.equal(alone.shown[1].open, false);
  await asker.update();
  assert.deepEqual(asker.shown, [], 'the other member is not asked about what is already installed');
});

test('a request reads as words; only an exact package request counts as one', () => {
  const ref = 'cas:sha256-' + 'a'.repeat(64);
  assert.equal(requestText(['chronolog', 'pkg', 'install', `figlet=${ref}`, `figlist=${ref}`]), 'install figlet, figlist');
  assert.equal(requestText(['chronolog', 'pkg', 'remove', 'figlet']), 'remove figlet');
  assert.equal(packageChanges(['chronolog', 'pkg', 'install', `figlet=${ref}`, '--anything']), null);
  assert.equal(requestText(['rm', '-r', '/x']), 'run `rm -r /x` as root');
});

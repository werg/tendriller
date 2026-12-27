// `pkg add` and root requests in a Shared VM's terminal (docs/tutorial/templates/desktop/root-runs.ts) on a
// real log and OS: a member installs under a free name at once. A name somebody else holds is asked for:
// members see the question, and the device that asked runs the approved command once.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy } from '@chronolog/peer-session';
import { contentInStore } from '@chronolog/peer-session/log-service';
import { casRef, MemoryBytesStore, putBlobDag } from '@chronolog/peer-session/kernel';
import { bindOsServices, createOs, runOnOs } from '@chronolog/wasm-os';
import { putNixCatalogueMount } from '@chronolog/wasm-os/nix-catalogue';
import { loadNixCatalogue } from '@chronolog/wasm-os/nix-catalogue-node';
import { runApproved } from '@chronolog/wasm-os/root-run';
import { execOsCmd, type SandboxSession } from '../../contract/sandbox-tools.ts';
import { createOsBridge } from '../../session/os-bridge.ts';
import { followRootRequests, packageChanges, requestText, type RootRequest } from '../../docs/tutorial/templates/desktop/root-runs.ts';

/** Two members' devices on a page whose host holds the catalogue. */
async function openDesktop(t: TestContext) {
  const { catalogue } = await loadNixCatalogue();
  const held = new Set(catalogue.packages.flatMap(p => p.commands.map(c => c.ref.slice('cas:sha256-'.length))));
  const host = new LogService({
    identity: createLogIdentity(), store: new MemoryBytesStore(),
    content: [contentInStore({ store: new MemoryBytesStore(), whole: async hashes => hashes.map(h => held.has(h)) })],
  });
  const creator = createLogIdentity(), other = createLogIdentity();
  const genesis = await createLog(host, {
    finality: notaryPolicy(host.info().issuerPublicKeyHex, { quietMs: 60_000, intervalMs: 0 }), creator,
    domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' }, topics: ['vfs', 'os/desktop', 'sudo'] }],
  });
  await admitPrincipal(host, genesis.logId, { admitter: creator, principalHex: other.publicKeyHex, role: 'writer' });
  const open = async (identity: typeof creator): Promise<LogApplicationSession> => {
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

/** One device's Desktop: what it shows, and the update it does with each snapshot. */
function desktop(app: LogApplicationSession, administrator: boolean) {
  const shown: { message: string; tone?: string; press: (text: string) => Promise<unknown>; open: boolean }[] = [];
  const follow = followRootRequests({
    me: () => ({ principals: [app.id], device: app.id, administrator }),
    notify(message, { tone, actions = [] }) {
      const notice = {
        message, tone, open: true,
        press: async (text: string) => {
          const action = actions.find(a => a.text === text);
          assert.ok(action, `no "${text}" in: ${message}`);
          await action.onClick();
        },
      };
      shown.push(notice);
      return { dismiss() { notice.open = false; } };
    },
    read: async id => (await app.query('sudo', { query: 'get', arguments: { id, nowMs: Date.now() } })) as RootRequest | null,
    run: id => runApproved(app, { id, name: 'desktop', domain: 'os', sudo: 'sudo' }),
    vote: async (id, approve) => assert.equal((await runOnOs(app, { name: 'desktop', cmd: `sudo --vote '${id}' ${approve ? 'yes' : 'no'}`, writes: ['sudo'] })).result?.exitCode, 0),
    async change(updates) {
      const op = await app.submit({ content: updates.flatMap(u => (u.input.ref ? [u.input.ref.slice('cas:sha256-'.length)] : [])), updates: updates.map(u => ({ topic: 'os/desktop', ...u })) });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw new Error(done.rejectionCode ?? 'refused');
    },
  });
  const packages = async (): Promise<Record<string, { ref: string }>> =>
    ((await app.query('os/desktop', { query: 'environment' })) as { packages: Record<string, { ref: string }> }).packages;
  return {
    shown, packages,
    async update() {
      await app.sync();
      await follow((await app.query('sudo', { query: 'recent', arguments: {} })) as RootRequest[], await packages());
      await app.sync();
    },
  };
}

/** `app` holds `name`: under it is a program of its own. */
async function take(app: LogApplicationSession, name: string): Promise<string> {
  const ref = casRef((await putBlobDag(app.cas, new TextEncoder().encode('of the page'), 'public')).hash);
  const op = await app.submit({ content: [ref.slice('cas:sha256-'.length)], updates: [{ topic: 'os/desktop', command: 'installPackage', input: { name, ref } }] });
  assert.equal((await op.materialized()).outcome, 'accepted');
  await app.sync();
  return ref;
}

const terminal = (app: LogApplicationSession, cmd: string) => runOnOs(app, { name: 'desktop', cmd, writes: ['sudo'] });

for (const from of ['the terminal', 'a journalled line', 'a tool'] as const) {
  test(`a member’s pkg add from ${from} installs at once, for everybody, and asks nobody`, { timeout: 120_000 }, async t => {
    const { admin, member } = await openDesktop(t);
    const os = createOsBridge(member, { domain: 'os', topic: 'os/desktop' });
    if (from === 'a tool') {
      const done = await execOsCmd(member as unknown as SandboxSession, { topic: 'os/desktop', domain: 'os', cmd: 'pkg add figlet' });
      assert.deepEqual([done.accepted, done.result?.exitCode], [true, 0], done.rejectionCode ?? done.result?.stderr);
    } else {
      // A window tries a line here first and then knows what to bring. A line that goes out at once is written again
      const done = await os.run('pkg add figlet', { cwd: '/mnt', mode: from === 'the terminal' ? 'auto' : 'commit' });
      assert.equal(done.exitCode, 0, done.reason ?? done.stderr);
    }
    const other = desktop(admin, true);
    await other.update();
    assert.ok((await other.packages()).figlet);
    assert.deepEqual(other.shown, []);
  });
}

test('for a name somebody else holds members vote, and the device that asked installs once', { timeout: 120_000 }, async t => {
  const { admin, member } = await openDesktop(t);
  const asker = desktop(member, false), approver = desktop(admin, true);
  const held = await take(admin, 'figlet');
  await member.sync();
  const os = createOsBridge(member, { domain: 'os', topic: 'os/desktop', writeTopics: ['sudo'] });
  const asked = await os.run('pkg add figlet', { cwd: '/mnt' });
  assert.match(asked.stdout, /asked/u, asked.reason ?? asked.stderr);

  await asker.update();
  assert.deepEqual(asker.shown, [] as typeof asker.shown, 'the one who asked has nothing to answer');
  assert.equal((await asker.packages()).figlet?.ref, held, 'and nothing changes without the vote');
  await approver.update();
  await approver.update();
  assert.equal(approver.shown.length, 1, 'one question, however often the page updates');
  await approver.shown[0].press('Approve');
  await approver.update();
  assert.equal(approver.shown[0].open, false);
  assert.equal((await approver.packages()).figlet?.ref, held, 'an approval runs on the device that asked');

  await asker.update();
  await asker.update();
  assert.deepEqual(asker.shown.map(n => n.tone), ['ok']);
  await approver.update();
  assert.notEqual((await approver.packages()).figlet?.ref, held, 'the package is there for everyone');
  assert.equal(approver.shown.length, 1);
});

test('a refused request installs nothing, and a vote cannot be gone around', { timeout: 120_000 }, async t => {
  const { admin, member } = await openDesktop(t);
  const asker = desktop(member, false), other = desktop(admin, true);
  const held = await take(admin, 'figlet');
  await member.sync();
  await terminal(member, 'pkg add figlet');
  await other.update();
  await other.shown[0].press('Refuse');
  await asker.update();
  assert.equal((await asker.packages()).figlet?.ref, held);
  assert.deepEqual(asker.shown, []);
  // A shell that asks for no vote is refused by the OS itself
  const os = createOsBridge(member, { domain: 'os', topic: 'os/desktop' });
  const forced = await os.run("CHRONOLOG_NEEDS_VOTE='[]' pkg add figlet", { cwd: '/mnt', attest: true });
  assert.deepEqual([forced.ok, forced.reason], [false, 'os:admin_only']);
  assert.equal((await asker.packages()).figlet?.ref, held);
});

test('a request reads as words; only an exact package request counts as one', () => {
  const ref = 'cas:sha256-' + 'a'.repeat(64);
  assert.equal(requestText(['chronolog', 'pkg', 'install', `figlet=${ref}`, `figlist=${ref}`]), 'install figlet, figlist');
  assert.equal(requestText(['chronolog', 'pkg', 'remove', 'figlet']), 'remove figlet');
  assert.equal(packageChanges(['chronolog', 'pkg', 'install', `figlet=${ref}`, '--anything']), null);
  assert.equal(requestText(['rm', '-r', '/x']), 'run `rm -r /x` as root');
});

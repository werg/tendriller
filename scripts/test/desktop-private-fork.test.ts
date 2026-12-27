// "Fork from here": a private fork of the whole computer at an earlier moment. It lives in the
// visitor's Worker (`sandbox.fork`), so it needs nothing of the host: a host allows one log for each
// page and opens one only for its owner, which is why the shared fork this replaces was refused.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createBuiltinRuntime, createLog, createLogIdentity, LogApplicationSession, LogService, machineProvider, notaryPolicy, sqliteProvider } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { imports, topics } from '../../docs/tutorial/templates/desktop/domain.ts';
import { localProcessBranch, localSandboxExtensions, type SandboxClient, type SandboxUpdate } from '../../docs/tutorial/shared/helpers/local-sandbox.ts';
import { setGrant } from '../../session/log-grants.ts';
import { bindPageTopics, pageLogDomains } from '../../session/log-page.ts';
import { fake } from './helpers/fake.ts';

const update = (topic: string, command: string, args: Record<string, unknown>): SandboxUpdate => ({ topic, command, input: { command, arguments: args } });
const write = (path: string, text: string): SandboxUpdate => update('vfs', 'writeFile', { path, text });

async function fixture(t: TestContext) {
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, {
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs: 3_000, intervalMs: 20 }),
    domains: pageLogDomains(fake({ topics: { ...topics, 'os/desktop': {}, procs: {} }, privateLog: false })),
  });
  const open = async (who: ReturnType<typeof createLogIdentity>) => {
    const app = await LogApplicationSession.open({
      host,
      genesis,
      identity: who,
      store: new MemoryBytesStore(),
      syncIntervalMs: 0,
      prefetch: false,
      derive: { policy: { mode: 'execute' }, attest: 'own' },
      builtins: createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] }),
    });
    t.after(() => app.close());
    await app.sync();
    return app;
  };
  const owner = await open(identity);
  await bindPageTopics(owner, { cas: owner.cas, topics, imports });
  // The nearest case that could be refused: a visitor who may only read this page
  await setGrant(owner, '@anyone', 'reader', 'page');
  const put = async (...updates: SandboxUpdate[]) => {
    const done = await (await owner.submit({ domain: 'app', updates } as unknown as Parameters<LogApplicationSession['submit']>[0])).materialized();
    assert.equal(done.outcome, 'accepted', done.rejectionCode ?? undefined);
    await owner.sync();
    assert.ok(done.opId, 'expected opId');
    return done.opId;
  };
  const first = await put(write('/shared/a.txt', 'one'), update('wm', 'openWindow', { id: 'sh-1', title: 'Terminal', kind: 'terminal' }));
  await put(write('/shared/a.txt', 'two'));
  const visitor = await open(createLogIdentity());
  // As a real host answers anyone but the owner (server/src/log-service.ts OWNER_METHODS)
  const opened: string[] = [];
  host.openLog = async () => { opened.push('openLog'); throw Object.assign(Error('forbidden: Only the page owner opens or adopts its log'), { code: 'forbidden' }); };
  const ext = localSandboxExtensions({ app: visitor });
  t.after(() => ext.close());
  const session: SandboxClient = {
    extensions: {
      call: (name, args = []) => (ext.methods[name as keyof typeof ext.methods] as (...a: readonly unknown[]) => Promise<unknown>)(...args),
    },
  };
  const read = async (target: { query: (topic: string, input: unknown) => Promise<unknown> }, path: string): Promise<string | null> =>
    ((await target.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } })) as { text?: string } | null | undefined)?.text ?? null;
  return { owner, visitor, first, ext, session, read, opened };
}

test('a visitor who may only read forks an earlier moment privately, and nothing of it leaves the fork', async t => {
  const { owner, visitor, first, ext, session, read, opened } = await fixture(t);
  await assert.rejects(visitor.branch({ domain: 'app', shared: true, follow: false, at: { factId: first } }), /Only the page owner/,
    'the shared fork this replaces: refused by the host');
  assert.equal(opened.length, 1);
  await ext.methods['sandbox.fork']({ domain: 'app', fork: 'f1', at: { factId: first } });
  assert.equal(opened.length, 1, 'a private fork asks the host for no log');

  const fork = localProcessBranch(session, 'app', { fork: 'f1' }), own = localProcessBranch(session, 'app');
  assert.equal(await read(fork, '/shared/a.txt'), 'one', 'the fork is the computer as it was then');
  assert.equal(await read(own, '/shared/a.txt'), 'two');
  assert.deepEqual(((await fork.query('wm', { query: 'wm', arguments: {} })) as { list: { id: string }[] }).list.map(w => w.id), ['sh-1']);
  assert.equal((await fork.submit({ updates: [write('/shared/a.txt', 'mine'), write('/shared/new.txt', 'kept here')] })).accepted, true);
  assert.equal(await read(fork, '/shared/a.txt'), 'mine');

  await visitor.sync(); await owner.sync();
  for (const [name, target] of Object.entries({ visitor, owner, 'their own private workspace': own })) {
    assert.equal(await read(target, '/shared/a.txt'), 'two', `${name} is unchanged`);
    assert.equal(await read(target, '/shared/new.txt').catch(() => null), null, `${name} has no file of the fork`);
  }
  // What happens in the present stays out of the fork too
  await (await owner.submit({ domain: 'app', updates: [write('/shared/a.txt', 'three')] } as unknown as Parameters<LogApplicationSession['submit']>[0])).materialized();
  await owner.sync(); await visitor.sync();
  assert.equal(await read(visitor, '/shared/a.txt'), 'three');
  assert.equal(await read(fork, '/shared/a.txt'), 'mine');
});

test('two forks are apart, and a closed or unknown fork is refused, never the visitor\'s own workspace', async t => {
  const { first, ext, session, read } = await fixture(t);
  await ext.methods['sandbox.fork']({ domain: 'app', fork: 'f1', at: { factId: first } });
  await ext.methods['sandbox.fork']({ domain: 'app', fork: 'f2' });
  const [f1, f2, own] = [{ fork: 'f1' }, { fork: 'f2' }, {}].map(o => localProcessBranch(session, 'app', o));
  assert.equal((await f1!.submit({ updates: [write('/shared/b.txt', 'in f1')] })).accepted, true);
  assert.equal(await read(f2!, '/shared/a.txt'), 'two', 'a fork without a moment starts from now');
  assert.equal(await read(f2!, '/shared/b.txt').catch(() => null), null);
  // Opening it again gives the same fork
  await ext.methods['sandbox.fork']({ domain: 'app', fork: 'f1', at: { factId: first } });
  assert.equal(await read(f1!, '/shared/b.txt'), 'in f1');

  await ext.methods['sandbox.forkClose']({ fork: 'f1' });
  await assert.rejects(f1!.submit({ updates: [write('/shared/late.txt', 'late')] }), { code: 'SANDBOX_FORK_GONE' });
  await assert.rejects(f1!.query('vfs', { query: 'tree', arguments: {} }), { code: 'SANDBOX_FORK_GONE' });
  assert.equal(await read(own!, '/shared/late.txt').catch(() => null), null);
  await assert.rejects(ext.methods['sandbox.fork']({ domain: 'app', fork: 'f3', at: { factId: 'f'.repeat(64) } }), /TIME_TRAVEL_UNKNOWN_FACT/);
  await assert.rejects(localProcessBranch(session, 'app', { fork: 'f3' }).query('vfs', { query: 'tree', arguments: {} }), { code: 'SANDBOX_FORK_GONE' }, 'a fork that never opened is not kept');
});

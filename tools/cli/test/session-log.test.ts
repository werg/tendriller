// The session commands against a real page log: an in-process log service, the owner's
// application session serving its port with the page owner extensions (as `tendril agent run`
// does), and the CLI attached through `connectPageOwner`.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import {
  ContentAddressedStore, LogApplicationSession, LogService, LogSession, MemoryBytesStore,
  createLog, createLogIdentity, serveLogApplication, type LogOwnerPort,
} from '@chronolog/peer-session/log-service';
import { createInProcessSandbox } from '@chronolog/peer-session/kernel';
import { bytesToHex, defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { connectPageOwner, type PageOwnerSession } from '@tendriller/core/native-owner';
import { handleStdioMcpMessage } from '../lib/mcp-stdio.ts';
import type { AttachedSession } from '../lib/agent.ts';
import { pageCommand, runPageCommand } from '../lib/page-commands.ts';
import { pageAdmission } from '../lib/cli.ts';
import { runSessionCommand, watchSession } from '../lib/session.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { carrying } from '../../../scripts/test/helpers/present.ts';

/** A worker port, which the log owner protocol takes. */
type OwnerPort = MessagePort & LogOwnerPort;

const NOTES = `export default {
  reduce(state, tx) {
    const { command, arguments: args } = tx.payload;
    if (command !== 'add' || !args?.text) return { ok: false, code: 'BAD_NOTE' };
    return { ok: true, state: [...(state ?? []), args.text] };
  },
  query(state, input) { return input?.query === 'count' ? (state ?? []).length : state ?? []; },
}`;
const COUNTER = `export default {
  reduce(state, tx) { return { ok: true, state: (state ?? 0) + 1 }; },
  query(state) { return state ?? 0; },
}`;

const definition = defineApplication({
  id: 'notes', version: '1',
  queries: {
    notes: defineQuery({ description: 'List notes', input: { type: 'object', properties: {} }, topic: 'notes', query: 'list' }),
    count: defineQuery({ description: 'Count notes', input: { type: 'null' }, topic: 'notes', query: 'count' }),
  },
  commands: { add: defineCommand({ description: 'Add a note', input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, topic: 'notes', command: 'add' }) },
});

/** What the session commands below answer, the members these tests read: each command has its own. */
interface Answer {
  id: string;
  operationId: string;
  operation: { stored: boolean };
  materialized: { outcome: string };
  accepted: boolean;
  value: unknown;
  commands: { name?: string }[];
  identity: { publicKey: string };
  states: { notes: string[] };
  definition: { id: string };
  topics: Record<string, { programHash: string }>;
  casUri: string;
  sealed: unknown;
  format: string;
  guardians: { threshold: number; contacts: { label: string }[] } | null;
  self: { matchCode?: string; publicKey?: string };
  requests: unknown[];
}

async function page(t: TestContext, access: 'read' | 'admin' = 'admin') {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, finality: { signers: { roles: ['owner', 'admin'] }, quietMs: 3_000, intervalMs: 20 },  });
  const store = new MemoryBytesStore();
  const cas = new ContentAddressedStore({ store });
  const setup = new LogSession({ logId: genesis.logId, identity: owner, host, genesis, modules: { cas, sandbox: createInProcessSandbox() } });
  await setup.bootFromHost();
  const module = `cas:sha256-${await cas.put(new TextEncoder().encode(NOTES), [], 'public')}`;
  assert.equal((await setup.bindTopic({ topic: 'notes', module, initialState: [] })).ok, true);
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store, syncIntervalMs: 50 });
  await app.sync();
  const { port1, port2 } = new MessageChannel() as unknown as { port1: OwnerPort; port2: OwnerPort };
  const stop = serveLogApplication(app, port1, { access, extensions: pageOwnerExtensions(app, { definition }) });
  let session: PageOwnerSession | null = null;
  t.after(async () => { session?.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
  session = await connectPageOwner(port2, { applicationId: 'notes-app' });
  return { owned: { mode: 'attach' as const, session: session as unknown as AttachedSession }, app, owner };
}

/** `tendril <words>` as the CLI runs it on an attached page: what it prints, read as JSON where it is, and whether it failed. */
async function tendril(owned: { session: AttachedSession }, ...words: string[]) {
  const command = pageCommand(words);
  assert.ok(command, `tendril ${words.join(' ')} is a command for a page`);
  const { text, failed } = await runPageCommand(command.words, owned.session, { stdin: async () => assert.fail('nothing is read'), json: value => JSON.stringify(value) });
  return { failed, value: JSON.parse(text) as Answer };
}

test('commands for a page run beside its log, with the rights of this device', async t => {
  const { owned, owner } = await page(t);
  const run = async (...words: string[]) => (await tendril(owned, ...words)).value;
  const described = await run('page', 'show');
  assert.deepEqual(described.commands.map(c => c.name), ['add']);
  assert.equal((await runSessionCommand(owned, 'self', []) as Answer).identity.publicKey, owner.publicKeyHex);

  const added = await run('data', 'run', 'add', '{"text":"first"}', '--operation-id', 'note-1');
  assert.equal(added.operationId, 'note-1');
  assert.equal(added.materialized.outcome, 'accepted');
  // The same operation id is the same write
  await run('data', 'run', 'add', '{"text":"first"}', '--operation-id', 'note-1');
  await run('data', 'run', 'add', '{"text":"second"}');
  assert.deepEqual((await run('data', 'query', 'notes')).value, ['first', 'second']);
  assert.equal((await run('data', 'query', 'count')).value, 2);
  assert.equal((await run('data', 'operation', 'note-1')).operation.stored, true);

  const events = (await run('data', 'events', '--topics', 'notes', '--limit', '1')).value as { events: unknown[]; cursor: string; more: boolean };
  assert.deepEqual([events.events.length, events.more], [1, true]);
  const rest = (await run('data', 'events', '--topics', 'notes', '--cursor', events.cursor)).value as { events: unknown[] };
  assert.equal(rest.events.length, 1);

  // A simulation runs the program on a fork: outcome and state, and nothing written
  const simulated = await run('data', 'simulate', 'add', '{"text":"maybe"}', '--states');
  assert.deepEqual([simulated.accepted, simulated.states.notes.at(-1)], [true, 'maybe']);
  assert.deepEqual((await run('data', 'query', 'notes')).value, ['first', 'second']);
  // What the page refuses fails the command, as in a shell
  assert.equal((await tendril(owned, 'data', 'run', 'add', '{"text":""}')).failed, true);
  await assert.rejects(tendril(owned, 'data', 'run', 'nope'), { code: 'command_not_found' });
  await assert.rejects(tendril(owned, 'data', 'query'), (error: Error & { exit?: number }) => error.exit === 64 && /query is missing/u.test(error.message));

  const doctor = await runSessionCommand(owned, 'doctor', []) as Answer;
  assert.equal(doctor.definition.id, 'notes');
});

test('an attachment that may only read runs what only reads', async t => {
  const { owned } = await page(t, 'read');
  assert.deepEqual((await tendril(owned, 'data', 'query', 'notes')).value.value, []);
  await assert.rejects(tendril(owned, 'data', 'run', 'add', '{"text":"no"}'));
  // Nor by asking for a write where reads are answered
  await assert.rejects(owned.session.extensions.call('tendril.read', ['call_application_command', { command: 'add', input: { text: 'no' } }]), { code: 'write_not_permitted' });
});

test('the words before and after a command say where its page is', () => {
  assert.deepEqual(pageCommand(['--page', 'notes', 'data', 'query', 'notes', '--pretty', '--limit', '2']), { words: ['data', 'query', 'notes', '--limit', '2'], target: { page: 'notes', pretty: true } });
  assert.deepEqual(pageCommand(['chat', 'send', '--', '-p']), { words: ['chat', 'send', '--', '-p'], target: {} });
  // What this computer does its own way, and what is no command for a page
  for (const words of [['page', 'publish', 'notes'], ['page', 'publish', '--timeout'], ['page', 'errors'], ['source', 'push', 'notes'], ['source', 'upstream', 'list', 'notes'], ['os', 'env', 'add', 'figlet'], ['session', 'start']]) assert.equal(pageCommand(words), null, words.join(' '));
});

test('event watches follow the history from a cursor and deliver a write before it is final', async t => {
  const { owned } = await page(t);
  await tendril(owned, 'data', 'run', 'add', '{"text":"before"}');
  const stop = new AbortController(), seen: string[] = [];
  const watching = watchSession(owned, async delivery => {
    const value = delivery as { events: { parts: { input: { arguments: { text: string } } }[] }[] };
    seen.push(...value.events.map(e => e.parts[0].input.arguments.text));
    if (seen.length === 1) await tendril(owned, 'data', 'run', 'add', '{"text":"after"}');
    if (seen.length === 2) stop.abort();
  }, { signal: stop.signal, events: true });
  const result = await watching;
  assert.deepEqual(seen, ['before', 'after']);
  assert.equal(result.reason, 'interrupted');
  assert.equal(typeof result.cursor, 'string');
});

test('reducers inspect and publish bind topics on the log; members read the authority', async t => {
  const { owned } = await page(t);
  const run = (command: string, args: string[] = [], options: Record<string, string | boolean> = {}) => runSessionCommand(owned, command, args, options) as Promise<Answer>;
  const before = await run('reducers', ['inspect']);
  assert.deepEqual(Object.keys(before.topics), ['notes']);
  assert.match(before.topics.notes.programHash, /^[0-9a-f]{64}$/u);

  const dir = tempDir(t, 'tendril-log-reducer-');
  const file = join(dir, 'counter.mjs');
  await writeFile(file, COUNTER);
  const published = await run('reducers', ['publish', '@app/counter', file], { bind: 'counter=@app/counter' });
  assert.match(published.casUri, /^cas:sha256-[0-9a-f]{64}$/u);
  assert.deepEqual(Object.keys(published.topics).sort(), ['counter', 'notes']);
  // A topic the log does not have yet is bound into its default domain
  const added = await run('reducers', ['publish', '@app/counter', file], { bind: 'elsewhere=@app/counter' });
  assert.deepEqual(Object.keys(added.topics).sort(), ['counter', 'elsewhere', 'notes']);

  const inspected = await run('reducers', ['inspect']);
  assert.deepEqual(Object.keys(inspected.topics).sort(), ['counter', 'elsewhere', 'notes']);
  assert.ok(Array.isArray(inspected.sealed));

  // A member names itself for the others
  assert.deepEqual(await run('admission', ['name', 'Ada', 'Lovelace']), { displayName: 'Ada Lovelace' });
  await assert.rejects(run('admission', ['members']), /tendril page devices/u);
  const blueprint = await run('blueprint', ['export']);
  assert.equal(blueprint.format, 'tendriller-log-blueprint/v1');
  assert.deepEqual(Object.keys(blueprint.topics).sort(), ['counter', 'elsewhere', 'notes']);
});

test('tendril page admits a device with a role and an account, changes its role, and invites for a time', async t => {
  const { owned, owner } = await page(t);
  interface Devices { members: { principalId: string; self: boolean; role: string; accountId: string | null; displayName: string | null }[]; inviteId: string; expiresAtMs: number; invites: { inviteId: string; role: string; maxUses: number | null; expiresAtMs: number }[] }
  const workspace = fake<Parameters<typeof pageAdmission>[0]>({ config: { service: 'https://service.example' }, page: async () => ({ id: 'notesnotes12', page_url: 'https://notes.example/#k=secret' }) });
  const run = (action: string, value?: string, flags: Parameters<typeof pageAdmission>[4] = {}) =>
    pageAdmission(workspace, action, 'notes', value, flags, undefined, async () => ({ ...owned, detach: async () => {} }) as never) as unknown as Promise<Devices>;
  await runSessionCommand(owned, 'admission', ['name', 'Ada'], {});
  const before = await run('devices');
  assert.deepEqual(before.members.map(m => [m.principalId, m.self, m.displayName]), [[owner.id, true, 'Ada']]);

  const guest = createLogIdentity();
  const held = (state: Devices) => { const m = state.members.find(at => at.principalId === guest.id); return m && [m.role, m.accountId]; };
  assert.deepEqual(held(await run('approve', guest.publicKeyHex, { role: 'reader', account: 'guest-1' })), ['reader', 'guest-1']);
  assert.equal(held(await run('approve', guest.id, { role: 'writer' }))?.[0], 'writer');
  assert.equal(held((await run('remove-device', guest.id) as unknown as { state: Devices }).state), undefined);
  // A mistyped role lets nobody in with another one
  await assert.rejects(run('approve', guest.publicKeyHex, { role: 'raeder' }), /reader, writer or admin/u);
  await assert.rejects(run('approve', guest.publicKeyHex, { role: 'reader', inherit: true }), /either --role or --inherit/u);

  const start = Date.now();
  await run('invite', undefined, { public: true, max: '1', role: 'reader', expires: '30m' });
  const [invite] = (await run('devices')).invites;
  assert.deepEqual([invite?.role, invite?.maxUses], ['reader', 1]);
  assert.ok(invite && Math.abs(invite.expiresAtMs - start - 30 * 60_000) < 60_000);
  for (const expires of ['0', 'soon', '1.5']) await assert.rejects(run('invite', undefined, { public: true, expires }), /--expires takes days/u);
});

test('admission recovery-* names trusted contacts on the log, lists requests, and clears them', async t => {
  const { owned, app } = await page(t);
  const run = (command: string, args: string[] = []) => runSessionCommand(owned, command, args, {}) as Promise<Answer>;
  const none = await run('admission', ['recovery-status']);
  assert.equal(none.guardians, null);
  assert.match(none.self.publicKey ?? '', /^[0-9a-f]{64}$/u);
  const contacts = [createLogIdentity(), createLogIdentity()];
  const setup = JSON.stringify({ guardians: contacts.map((c, i) => ({ publicKey: c.publicKeyHex, wrapKey: bytesToHex(c.wrapPublicKey), label: `contact ${i}` })), threshold: 2 });
  const set = await run('admission', ['recovery-setup', setup]);
  assert.ok(set.guardians);
  assert.deepEqual([set.guardians.threshold, set.guardians.contacts.map(c => c.label)], [2, ['contact 0', 'contact 1']]);
  assert.equal(app.guardians?.threshold, 2);
  await assert.rejects(run('admission', ['recovery-setup', JSON.stringify({ guardians: [{ publicKey: 'ab', wrapKey: 'cd' }] })]), (error: Error & { code?: string; status?: number }) => error.code === 'RECOVERY_GUARDIAN_INVALID');
  await assert.rejects(run('admission', ['recovery-approve']), /publicKey/u);
  assert.deepEqual((await run('admission', ['recovery-status'])).requests, []);
  assert.equal((await run('admission', ['recovery-clear'])).guardians, null);
});

test('a removed device reads its removal from the log authority, so the runtime wipes it', async t => {
  const { admissionState } = await import('@tendriller/core/log-admission');
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity(), guest = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, finality: { signers: { roles: ['owner', 'admin'] }, quietMs: 3_000, intervalMs: 20 },  });
  const admin = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  t.after(() => admin.close());
  await admin.sync();
  await admin.admitMember({ principalHex: guest.publicKeyHex, role: 'writer' });
  const device = await LogApplicationSession.open({ genesis, identity: guest, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  t.after(() => device.close());
  await device.sync();
  assert.equal((await admissionState(device)).phase, 'admitted');
  assert.equal((await admissionState(device)).selfRemoved, undefined);
  await admin.removeDevice(guest.id);
  await device.sync().catch(() => {});
  const removed = await admissionState(device);
  assert.equal(removed.phase, 'removed');
  assert.equal(removed.selfRemoved, true);
});

test('a refused write is reported to the agent that made it: once with an answer, and in the list until it is dismissed', async t => {
  const { owned } = await page(t);
  const run = (command: string, args: string[] = [], options: Record<string, string | boolean> = {}) => runSessionCommand(owned, command, args, options) as Promise<{ refusedWrites: { operationId: string; code: string; text?: string }[] }>;
  assert.deepEqual((await run('refusals')).refusedWrites, []);
  // Its verdict is not read here (an answer that carries it has told it)
  await owned.session.command('add', { text: '' }, { operationId: 'empty-note' });
  const listed = async () => { for (;;) { const { refusedWrites } = await run('refusals', ['list']); if (refusedWrites.length) return refusedWrites; await new Promise(done => setTimeout(done, 20)); } };
  const [refused] = await listed();
  assert.equal(refused.operationId, 'empty-note');
  assert.equal(refused.code, 'BAD_NOTE');

  const pages = { open: async () => ({ ...owned, detach: async () => {} }) };
  const change = async (command: string) => (carrying(await handleStdioMcpMessage(pages, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'change', arguments: { page: 'notes', command } } }), 'result').result as { structuredContent: { stdout: string } }).structuredContent.stdout;
  assert.match(await change("tendril data run add '{\"text\":\"fine\"}'"), /empty-note/u, 'the next write says it');
  await run('refusals', ['dismiss', 'empty-note']);
  assert.doesNotMatch(await change("tendril data run add '{\"text\":\"fine too\"}'"), /empty-note/u);
  assert.deepEqual((await run('refusals')).refusedWrites, []);
});

test('publishReducers binds through the owner on a real page log; the same sources again change nothing; new topics are added', async t => {
  const { publishReducers, logBindings, liveReducerState, logTopics } = await import('../lib/reducer-publish.ts');
  const { conversationTopic } = await import('../../../docs/tutorial/shared/helpers/agent-consumer.ts');
  const { owned } = await page(t);
  const sources = { 'app/count': COUNTER };
  const topics = { counter: { module: 'app/count' } };
  const result = await publishReducers(owned.session, { sources, topics });
  assert.equal(result.bound, 1);
  const bindings = await logBindings(owned.session);
  assert.deepEqual([...logTopics(bindings)].sort(), ['counter', 'notes']);
  const live = liveReducerState(bindings);
  assert.equal(live.topics.counter.module, 'app/count');
  // The log names each import by content address, as `page sync-template` compares them
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  assert.equal(live.imports['app/count'], `cas:sha256-${await cas.put(new TextEncoder().encode(COUNTER), [], 'public')}`);
  assert.equal((await publishReducers(owned.session, { sources, topics })).bound, 0, 'binding the same module again changes nothing');
  // A topic the log does not have yet is bound into its default domain, and listed there
  assert.equal((await publishReducers(owned.session, { sources, topics: { 'tool/new': { module: 'app/count' } } })).bound, 1);
  assert.ok(logTopics(await logBindings(owned.session)).has('tool/new'));
  // A receiver finds the topic that carries the conversation by its binding, whatever its name
  assert.equal(await conversationTopic(owned.session), 'agent/message', 'none is bound: the usual name');
  await publishReducers(owned.session, { sources, topics: { hub: { module: 'app/count', config: { agentTopic: 'hub' } } } });
  assert.equal(await conversationTopic(owned.session), 'hub');
});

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
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { bytesToHex, defineApplication, defineCommand } from '@chronolog/peer-session';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { connectPageOwner, type PageOwnerSession } from '@tendriller/core/native-owner';
import { handleStdioMcpMessage } from '../lib/mcp-stdio.ts';
import type { AttachedSession } from '../lib/agent.ts';
import { runSessionCommand, watchSession } from '../lib/session.ts';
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
  id: 'notes', version: '1', queries: {},
  commands: { add: defineCommand({ description: 'Add a note', input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, topic: 'notes', command: 'add' }) },
});

/** What the session commands below answer, the members these tests read: each command has its own. */
interface Answer {
  id: string;
  operationId: string;
  finalized: boolean;
  commands: { name?: string }[];
  more: boolean;
  next: string;
  complete: boolean;
  identity: { publicKey: string };
  outcomes: { outcome: string; reason?: string }[];
  states: { notes: string[] };
  definition: { id: string };
  topics: Record<string, { programHash: string }>;
  casUri: string;
  sealed: unknown;
  members: { principalHex: string; displayName?: string }[];
  fragment: string;
  format: string;
  guardians: { threshold: number; contacts: { label: string }[] } | null;
  self: { matchCode?: string; publicKey?: string };
  requests: unknown[];
}

async function page(t: TestContext) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, finality: { signers: { roles: ['owner', 'admin'] }, quietMs: 3_000, intervalMs: 20 }, domains: [{ domain: 'notes', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes', 'counter'] }] });
  const store = new MemoryBytesStore();
  const cas = new ContentAddressedStore({ store });
  const setup = new LogSession({ logId: genesis.logId, identity: owner, host, domains: genesis.domains, modules: { cas, sandbox: new QuickJsSandbox() } });
  await setup.bootFromHost();
  const module = `cas:sha256-${await cas.put(new TextEncoder().encode(NOTES), [], 'public')}`;
  assert.equal((await setup.bindTopic({ domain: 'notes', topic: 'notes', module, initialState: [] })).ok, true);
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store, syncIntervalMs: 50 });
  await app.sync();
  const { port1, port2 } = new MessageChannel() as unknown as { port1: OwnerPort; port2: OwnerPort };
  const stop = serveLogApplication(app, port1, { access: 'admin', extensions: pageOwnerExtensions(app, { definition }) });
  let session: PageOwnerSession | null = null;
  t.after(async () => { session?.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
  session = await connectPageOwner(port2, { applicationId: 'notes-app' });
  return { owned: { mode: 'attach' as const, session: session as unknown as AttachedSession }, app, owner };
}

test('describe, commands, queries, events and topics go through the page log', async t => {
  const { owned, owner } = await page(t);
  const run = (command: string, args: string[] = [], options: Record<string, string | boolean> = {}) => runSessionCommand(owned, command, args, options) as Promise<Answer>;
  const described = await run('describe');
  assert.equal(described.id, 'notes');
  assert.deepEqual(described.commands.map(c => c.name), ['add']);
  assert.equal((await run('self')).identity.publicKey, owner.publicKeyHex);

  const added = await run('command', ['add', '{"text":"first"}'], { operation: 'note-1', wait: 'finalized' });
  assert.equal(added.operationId, 'note-1');
  assert.equal(added.finalized, true);
  // The same operation id is the same write
  await run('command', ['add', '{"text":"first"}'], { operation: 'note-1', wait: 'finalized' });
  await run('command', ['add', '{"text":"second"}'], { operation: 'note-2', 'author-time': String(Date.now()), wait: 'finalized' });
  assert.deepEqual(await run('topic', ['notes']), ['first', 'second']);
  assert.equal(await run('query', ['notes', '{"query":"count"}']), 2);
  assert.equal((await run('operation', ['note-2'])).finalized, true);

  const events = await run('events', [], { topics: '["notes"]', limit: '1' });
  assert.equal(events.commands.length, 1);
  assert.equal(events.more, true);
  const rest = await run('events', [], { cursor: events.next });
  assert.equal(rest.commands.length, 1);
  assert.equal(rest.more, false);

  const batch = await run('command-batch', [JSON.stringify([{ operationId: 'b-1', command: 'add', input: { text: 'third' } }])], { wait: 'finalized' });
  assert.equal(batch.complete, true);
  // A simulation runs the program on a fork: outcome and state, and nothing written
  const simulated = await run('simulate', ['add', '{"text":"maybe"}']);
  assert.deepEqual(simulated.outcomes.map(o => o.outcome), ['accepted']);
  assert.equal(simulated.states.notes.at(-1), 'maybe');
  const refused = await run('simulate', ['[{"topic":"notes","command":"add","input":{"command":"nope"}}]']);
  assert.deepEqual(refused.outcomes.map(o => [o.outcome, o.reason]), [['rejected', 'BAD_NOTE']]);
  assert.deepEqual(await run('topic', ['notes']), ['first', 'second', 'third']);
  const doctor = await run('doctor');
  assert.equal(doctor.definition.id, 'notes');
});

test('event watches follow the history from a cursor and deliver a write before it is final', async t => {
  const { owned } = await page(t);
  await runSessionCommand(owned, 'command', ['add', '{"text":"before"}'], { operation: 'w-1', wait: 'finalized' });
  const stop = new AbortController(), seen: string[] = [];
  const watching = watchSession(owned, async delivery => {
    const value = delivery as { events: { parts: { input: { arguments: { text: string } } }[] }[] };
    seen.push(...value.events.map(e => e.parts[0].input.arguments.text));
    if (seen.length === 1) await runSessionCommand(owned, 'command', ['add', '{"text":"after"}'], { operation: 'w-2' });
    if (seen.length === 2) stop.abort();
  }, { signal: stop.signal, events: true });
  const result = await watching;
  assert.deepEqual(seen, ['before', 'after']);
  assert.equal(result.reason, 'interrupted');
  assert.equal(typeof result.cursor, 'string');
});

test('reducers inspect and publish bind topics on the log; members read the authority', async t => {
  const { owned, owner } = await page(t);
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

  const members = await run('admission', ['members']);
  assert.deepEqual(members.members.map(m => m.principalHex), [owner.id]);
  // A member names itself for the others
  assert.deepEqual(await run('admission', ['name', 'Ada', 'Lovelace']), { displayName: 'Ada Lovelace' });
  assert.equal((await run('admission', ['members'])).members[0].displayName, 'Ada Lovelace');
  const invite = await run('admission', ['invite', '{"role":"reader","maxUses":1}']);
  assert.match(invite.fragment, /^invite=/u);
  const blueprint = await run('blueprint', ['export']);
  assert.equal(blueprint.format, 'tendriller-log-blueprint/v1');
  assert.deepEqual(Object.keys(blueprint.topics).sort(), ['counter', 'elsewhere', 'notes']);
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
  const genesis = await createLog(host, { creator: owner, finality: { signers: { roles: ['owner', 'admin'] }, quietMs: 3_000, intervalMs: 20 }, domains: [{ domain: 'notes', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['notes'] }] });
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

  const pages = { list: async () => [], open: async () => ({ ...owned, detach: async () => {} }) };
  const call = (name: string, args: Record<string, unknown>) => handleStdioMcpMessage(pages, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { page: 'notes', ...args } } });
  const told = async () => (carrying(await call('inspect_application_operation', { operationId: 'another' }), 'result').result as { structuredContent?: { refusedWrites?: { operationId: string }[] } } | undefined)?.structuredContent?.refusedWrites?.map((write: { operationId: string }) => write.operationId);
  assert.deepEqual(await told(), ['empty-note'], 'the next answer says it');
  assert.equal(await told(), undefined, 'and later answers do not repeat it');
  assert.deepEqual((carrying(await call('refused_writes', { dismiss: 'empty-note' }), 'result').result as { structuredContent?: { refusedWrites?: unknown[] } } | undefined)?.structuredContent?.refusedWrites, []);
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

// The session commands against a real page log: an in-process log service, the owner's
// application session serving its port with the page owner extensions (as `tendril agent run`
// does), and the CLI attached through `connectPageOwner`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import {
  ContentAddressedStore, LogApplicationSession, LogService, LogSession, MemoryBytesStore, QuickJsSandbox,
  createLog, createLogIdentity, serveLogApplication,
} from '@chronolog/peer-session/log-service';
import { bytesToHex, defineApplication, defineCommand } from '@chronolog/peer-session';
import { pageOwnerExtensions } from '@tendriller/core/log-admission';
import { connectPageOwner } from '@tendriller/core/native-owner';
import { runSessionCommand, watchSession } from '../lib/session.mjs';

const NOTES = `export default {
  reduce(state, tx) {
    const { command, arguments: args } = tx.payload;
    if (command !== 'add' || typeof args?.text !== 'string') return { ok: false, code: 'BAD_NOTE' };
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

async function page(t) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, domains: [{ domain: 'notes', label: 'public', isDefaultDomain: true, topics: ['notes', 'counter'], order: 'arrival' }] });
  const store = new MemoryBytesStore();
  const cas = new ContentAddressedStore({ store });
  const setup = new LogSession({ logId: genesis.logId, identity: owner, host, domains: genesis.domains, modules: { cas, sandbox: new QuickJsSandbox() } });
  await setup.bootFromHost();
  const module = `cas:sha256-${await cas.put(new TextEncoder().encode(NOTES), [], 'public')}`;
  assert.equal((await setup.bindTopic({ domain: 'notes', topic: 'notes', module, initialState: [] })).ok, true);
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store, syncIntervalMs: 0 });
  await app.sync();
  const { port1, port2 } = new MessageChannel();
  const stop = serveLogApplication(app, port1, { access: 'admin', extensions: pageOwnerExtensions(app, { definition }) });
  let session = null;
  t.after(async () => { session?.close?.(); stop(); port1.close(); port2.close(); await app.close(); });
  session = await connectPageOwner(port2, { applicationId: 'notes-app' });
  return { owned: { mode: 'attach', session }, app, owner };
}

test('describe, commands, queries, events and topics go through the page log', async t => {
  const { owned, owner } = await page(t);
  const run = (command, args = [], options = {}) => runSessionCommand(owned, command, args, options);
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

test('event watches follow the settled history from a cursor', async t => {
  const { owned } = await page(t);
  await runSessionCommand(owned, 'command', ['add', '{"text":"before"}'], { operation: 'w-1', wait: 'finalized' });
  const stop = new AbortController(), seen = [];
  const watching = watchSession(owned, async value => {
    seen.push(...value.events.map(e => e.parts[0].input.arguments.text));
    if (seen.length === 1) await runSessionCommand(owned, 'command', ['add', '{"text":"after"}'], { operation: 'w-2' });
    if (seen.length === 2) stop.abort();
  }, { signal: stop.signal, events: true });
  const result = await watching;
  assert.deepEqual(seen, ['before', 'after']);
  assert.equal(result.reason, 'interrupted');
  assert.equal(typeof result.cursor, 'string');
});

test('reducers inspect and publish bind topics on the log; seals and members read the authority', async t => {
  const { owned, owner } = await page(t);
  const run = (command, args = [], options = {}) => runSessionCommand(owned, command, args, options);
  const before = await run('reducers', ['inspect']);
  assert.deepEqual(Object.keys(before.topics), ['notes']);
  assert.match(before.topics.notes.programHash, /^[0-9a-f]{64}$/u);

  const dir = await mkdtemp(join(tmpdir(), 'tendril-log-reducer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'counter.mjs');
  await writeFile(file, COUNTER);
  const published = await run('reducers', ['publish', '@app/counter', file], { bind: 'counter=@app/counter' });
  assert.match(published.casUri, /^cas:sha256-[0-9a-f]{64}$/u);
  assert.deepEqual(Object.keys(published.topics).sort(), ['counter', 'notes']);
  await assert.rejects(run('reducers', ['publish', '@app/counter', file], { bind: 'elsewhere=@app/counter' }), error => error.code === 'PAGE_LOG_TOPIC_UNKNOWN');

  const seals = await run('seals', ['inspect']);
  assert.deepEqual(Object.keys(seals.programs).sort(), ['counter', 'notes']);
  assert.ok(Array.isArray(seals.sealed));

  const members = await run('admission', ['members']);
  assert.deepEqual(members.members.map(m => m.principalHex), [owner.publicKeyHex]);
  const invite = await run('admission', ['invite', '{"role":"reader","maxUses":1}']);
  assert.match(invite.fragment, /^invite=/u);
  const blueprint = await run('blueprint', ['export']);
  assert.equal(blueprint.format, 'tendriller-log-blueprint/v1');
  assert.deepEqual(Object.keys(blueprint.topics).sort(), ['counter', 'notes']);
});

test('admission recovery-* names trusted contacts on the log, lists requests, and clears them', async t => {
  const { owned, app } = await page(t);
  const run = (command, args = []) => runSessionCommand(owned, command, args, {});
  const none = await run('admission', ['recovery-status']);
  assert.equal(none.guardians, null);
  assert.match(none.self.matchCode, /^\d{6}$/u);
  const contacts = [createLogIdentity(), createLogIdentity()];
  const setup = JSON.stringify({ guardians: contacts.map((c, i) => ({ publicKey: c.publicKeyHex, wrapKey: bytesToHex(c.wrapPublicKey), label: `contact ${i}` })), threshold: 2 });
  const set = await run('admission', ['recovery-setup', setup]);
  assert.deepEqual([set.guardians.threshold, set.guardians.role, set.guardians.contacts.map(c => c.label)], [2, 'admin', ['contact 0', 'contact 1']]);
  assert.equal(app.guardians.threshold, 2);
  await assert.rejects(run('admission', ['recovery-setup', JSON.stringify({ guardians: [{ publicKey: 'ab', wrapKey: 'cd' }] })]), error => error.code === 'RECOVERY_GUARDIAN_INVALID');
  await assert.rejects(run('admission', ['recovery-approve']), /publicKey/u);
  assert.deepEqual((await run('admission', ['recovery-status'])).requests, []);
  assert.equal((await run('admission', ['recovery-clear'])).guardians, null);
});

test('commands of replaced mechanisms say what replaces them; unported ones say so, by code', async t => {
  const { owned } = await page(t);
  const run = (command, args = [], options = {}) => runSessionCommand(owned, command, args, options);
  for (const [command, args, code] of [
    ['admission', ['notarize'], 'session_command_replaced'],
    ['admission', ['set-open', '{}'], 'session_command_replaced'],
    ['publish', ['dir'], 'session_command_replaced'],
    ['reducers', ['set', '{}'], 'session_command_replaced'],
    ['publication-operation', ['x'], 'session_command_replaced'],
    ['forks', ['select', 'x'], 'session_command_replaced'],
    ['groups', ['create', '{}'], 'session_command_replaced'],
    ['groups', ['rotate', 'x'], 'session_command_replaced'],
    ['mount', [], 'session_command_unported'],
    ['builders', [], 'session_command_unported'],
    ['admission', ['multisig-propose'], 'session_command_unported'],
    ['sql', ['history', 'select 1'], 'session_command_unported'],
  ]) {
    await assert.rejects(run(command, args), error => error.code === code, `${command} ${args.join(' ')}`);
  }
});

test('a removed device reads its removal from the log authority, so the runtime wipes it', async t => {
  const { admissionState } = await import('@tendriller/core/log-admission');
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity(), guest = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, domains: [{ domain: 'notes', label: 'public', isDefaultDomain: true, topics: ['notes'], order: 'arrival' }] });
  const admin = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  t.after(() => admin.close());
  await admin.sync();
  await admin.admitMember({ principalHex: guest.publicKeyHex, role: 'writer' });
  const device = await LogApplicationSession.open({ genesis, identity: guest, host, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  t.after(() => device.close());
  await device.sync();
  assert.equal((await admissionState(device)).phase, 'admitted');
  assert.equal((await admissionState(device)).selfRemoved, undefined);
  await admin.removeMember(guest.publicKeyHex);
  await device.sync().catch(() => {});
  const removed = await admissionState(device);
  assert.equal(removed.phase, 'removed');
  assert.equal(removed.selfRemoved, true);
});

test('publishReducers binds through the owner on a real page log; a re-plan from log.bindings is current; unknown topics are refused', async t => {
  const { publishReducers, logBindings, liveReducerState, logTopics } = await import('../lib/reducer-publish.mjs');
  const { planReducerSync } = await import('@chronolog/peer-session/kernel');
  const { owned } = await page(t);
  const sources = { 'app/count': COUNTER };
  const topics = { counter: { module: 'app/count' } };
  const result = await publishReducers(owned.session, { sources, topics });
  assert.equal(result.bound, 1);
  const bindings = await logBindings(owned.session);
  assert.deepEqual([...logTopics(bindings)].sort(), ['counter', 'notes']);
  const live = liveReducerState(bindings);
  assert.equal(live.topics.counter.module, 'app/count');
  // Planning the same sources and bindings against the log finds nothing to change
  const plan = await planReducerSync({ current: live, imports: sources, topics, seals: { reducers: {} } });
  assert.equal(plan.input, null);
  // A page log's topics are fixed at creation
  await assert.rejects(publishReducers(owned.session, { sources, topics: { 'tool/new': { module: 'app/count' } } }), { code: 'PAGE_LOG_TOPIC_UNKNOWN' });
});

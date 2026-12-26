// The page's one presence (core session/presence.ts) and the kit's adapters over it
// (helpers/presence.ts): each "who is here" view reads its section of the devices' states.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { PrincipalId } from '@chronolog/peer-session';
import type { LogPresenceMember, PresenceSection, PresenceSession } from '../../session/presence.ts';
import { MAX_PRESENCE_STATE_BYTES, pagePresence } from '../../session/presence.ts';
import { agentCardOf, callParticipants, presenceAgents, presenceOf, presencePeople, presenceViewers } from '../../docs/tutorial/shared/helpers/presence.ts';
import { presenceNetwork } from './presence-fixture.ts';
import { fake } from './helpers/fake.ts';

// A deliberately partial member: a device entry (no `session`) is no participant
const entry = (device: string, state: unknown, extra: Record<string, unknown> = {}) =>
  fake<LogPresenceMember>({ device: device as PrincipalId, online: true, state, topics: [], links: [], issuedAtMs: 1, expiresAtMs: 2, ...extra });

test('pagePresence merges sections into one coalesced state, refuses unknown sections and states past 1 KiB', async () => {
  const net = presenceNetwork();
  const raw = net.raw('me');
  const presence = pagePresence({ publicKeyHex: 'me', presence: raw as unknown as PresenceSession['presence'] });
  assert.equal(pagePresence({ publicKeyHex: 'me', presence: raw as unknown as PresenceSession['presence'] }), presence, 'one presence per session');
  assert.equal(pagePresence({ presence }), presence, 'a page session wrapped again keeps it');
  assert.equal(presence.self, 'me');

  // Two sections set in one turn go out as one frame
  await Promise.all([presence.set('who', { label: 'Avery' }), presence.set('activity', { phase: 'editing', path: '/notes.md' })]);
  assert.deepEqual(raw.sets, [{ activity: { phase: 'editing', path: '/notes.md' }, who: { label: 'Avery' } }]);
  await presence.set('activity', null);
  assert.deepEqual(raw.sets.at(-1), { who: { label: 'Avery' } });
  assert.deepEqual(presence.section('who'), { label: 'Avery' });
  await presence.set('who', null);
  assert.equal(raw.sets.at(-1), null, 'no sections publish an empty state');

  await assert.rejects(presence.set('mood' as PresenceSection, 'happy'), { code: 'PRESENCE_SECTION_UNKNOWN' });
  const big = { label: 'x'.repeat(MAX_PRESENCE_STATE_BYTES) };
  assert.equal(presence.fits('who', big), false);
  assert.equal(presence.fits('who', { label: 'ok' }), true);
  await assert.rejects(presence.set('who', big), { code: 'PRESENCE_STATE_TOO_LARGE' });
  assert.equal(raw.sets.length, 3, 'a refused section publishes nothing');

  // The others' entries, never this device's own
  await net.presence('bob').set('who', { label: 'Bob' });
  assert.deepEqual(presence.entries().map(item => item.device), ['bob']);
  const heard: string[][] = [];
  const off = presence.onChange(list => heard.push(list.map(item => item.device)));
  net.offline('bob');
  assert.deepEqual(heard, [['bob']]);
  assert.deepEqual(presence.online(), []);
  off();

  const none = pagePresence({ publicKeyHex: 'x' });
  assert.equal(none.available, false);
  assert.equal(presenceOf({ presence: none }), null);
  await assert.rejects(none.set('who', {}), { code: 'PRESENCE_UNAVAILABLE' });
});

test('presencePeople lists the online devices newest first with checked labels and activity', () => {
  const people = presencePeople([
    entry('a', { who: { label: 'Avery' }, activity: { phase: 'editing', path: '/a.md', summary: 'fixing typos' } }, { issuedAtMs: 5, topics: ['window:/a.md'] }),
    entry('b', { who: { label: 'x'.repeat(65) }, agent: { handle: 'scribe', workers: [] } }, { issuedAtMs: 9 }),
    entry('c', { who: { label: 'Gone' } }, { online: false }),
    entry('d', null, { issuedAtMs: 3 }),
  ]);
  assert.deepEqual(people.map(p => [p.device, p.kind, p.label, p.phase]), [
    ['b', 'agent', '@scribe', 'online'],
    ['a', 'human', 'Avery', 'editing'],
    ['d', 'human', null, 'online'],
  ]);
  assert.equal(people[1].path, '/a.md');
  assert.equal(people[1].summary, 'fixing typos');
});

test('presenceViewers lists who joined a shared window\'s signal group', () => {
  const entries = [
    entry('a', { who: { label: 'A' } }, { topics: ['window:notes', 'window:chat'] }),
    entry('b', { who: { label: 'B' } }, { topics: ['window:chat'] }),
    entry('c', { who: { label: 'C' } }, { topics: ['window:notes'], online: false }),
  ];
  assert.deepEqual(presenceViewers(entries, 'window:notes').map(p => p.device), ['a']);
  assert.deepEqual(presenceViewers(entries, 'window:chat').map(p => p.device).sort(), ['a', 'b']);
  assert.deepEqual(presenceViewers(entries, 'window:other'), []);
});

test('callParticipants reads the call section of each online session, and a malformed one as absent', () => {
  const at = (c: string) => ({ session: c.repeat(32) });
  const list = callParticipants([
    entry('b', { call: { id: 'main', mode: 'av', camera: true, muted: true, screen: 'scr-1', speaking: true, saving: true, sfu: { session: 's-1', tracks: ['t-1'] } } }, at('b')),
    entry('a', { who: { kind: 'agent' }, call: { id: 'main', mode: 'transcript', handle: 'scribe' } }, at('a')),
    entry('c', { call: { id: 'other', mode: 'av' } }, at('c')),
    entry('d', { call: { id: 'main', mode: 'lobby' } }, at('d')),
    entry('e', { call: { id: 'main', mode: 'av' } }, { online: false, ...at('e') }),
    entry('f', { call: { id: 'main', mode: 'audio', handle: 'Not A Handle', sfu: { session: 's', tracks: 'nope' } } }, at('f')),
    // A device entry names no session: it is no participant
    entry('n', { call: { id: 'main', mode: 'av' } }),
  ], 'main');
  assert.deepEqual(list.map(p => p.peerId), ['a', 'b', 'f']);
  assert.deepEqual(list[0], {
    peerId: 'a',
    session: 'a'.repeat(32),
    kind: 'agent',
    handle: 'scribe',
    mode: 'transcript',
    muted: false,
    cameraOn: false,
    screenStreamId: null,
    speaking: false,
    savingTranscript: false,
    sfu: null,
    issuedAtMs: 1,
  });
  assert.deepEqual({ ...list[1], sfu: list[1].sfu ? { ...list[1].sfu, tracks: [...list[1].sfu.tracks] } : null }, {
    peerId: 'b',
    session: 'b'.repeat(32),
    kind: 'human',
    handle: null,
    mode: 'av',
    muted: true,
    cameraOn: true,
    screenStreamId: 'scr-1',
    speaking: true,
    savingTranscript: true,
    sfu: { session: 's-1', tracks: ['t-1'] },
    issuedAtMs: 1,
  });
  assert.equal(list[2].handle, null);
  assert.equal(list[2].sfu, null);
});

test('callParticipants from presence members: one participant per device, naming the session in the call', () => {
  const s = (n: number) => String(n).repeat(32);
  const list = callParticipants([
    // Two tabs of one profile: only the second is in the call
    entry('g', { who: { label: 'G' } }, { session: s(1), issuedAtMs: 9 }),
    entry('g', { call: { id: 'main', mode: 'av' } }, { session: s(2), issuedAtMs: 5 }),
    // Two tabs of another, both in the call: the same one every time, however they refresh
    entry('h', { call: { id: 'main', mode: 'av' } }, { session: s(4), issuedAtMs: 7 }),
    entry('h', { call: { id: 'main', mode: 'audio' } }, { session: s(3), issuedAtMs: 1 }),
    // A malformed session is no participant
    entry('k', { call: { id: 'main', mode: 'av' } }, { session: 'not-a-session' }),
  ], 'main');
  assert.deepEqual(list.map(p => [p.peerId, p.session, p.mode]), [['g', s(2), 'av'], ['h', s(3), 'audio']]);
});

test('agentCardOf checks every field of an agent card, and presenceAgents keeps only valid ones', () => {
  const worker = { consumerId: 'c1', role: 'reviewer', state: 'listening', topics: ['agent/request'], startedAtMs: 1 };
  const card = { handle: 'scribe', bio: 'Takes notes', capabilities: ['notes'], isPrimary: true, workers: [worker] };
  assert.deepEqual(JSON.parse(JSON.stringify(agentCardOf(card))), card);
  for (const bad of [
    { ...card, handle: 'Bad Handle' },
    { ...card, bio: 'x'.repeat(161) },
    { ...card, workers: [{ ...worker, state: 'sleeping' }] },
    { ...card, workers: [{ ...worker, topics: [] }] },
    { ...card, workers: Array.from({ length: 9 }, (_, i) => ({ ...worker, consumerId: `c${i}` })) },
    { ...card, isPrimary: 'yes' },
    { ...card, workers: undefined },
    [],
  ]) assert.equal(agentCardOf(bad), null, JSON.stringify(bad).slice(0, 80));
  const agents = presenceAgents([entry('a', { agent: card }), entry('b', { agent: { ...card, handle: '!' } }), entry('c', { who: { label: 'C' } })]);
  assert.deepEqual(agents.map(agent => agent.device), ['a']);
});

test('pagePresence observes and preserves sections updated through the shared owner state', async () => {
  let sharedState: unknown = null;
  const listeners = new Set<(list: unknown[]) => void>();
  const makeSource = () => ({
    get state() { return sharedState; },
    set(next: unknown) {
      sharedState = next ?? null;
      for (const l of listeners) l([]);
      return Promise.resolve();
    },
    list: () => [],
    members: () => [],
    onChange(l: (list: unknown[]) => void) { listeners.add(l); return () => listeners.delete(l); },
  });
  const owner = pagePresence({ publicKeyHex: 'me', presence: makeSource() as unknown as PresenceSession['presence'] });
  const consumer = pagePresence({ publicKeyHex: 'me', presence: makeSource() as unknown as PresenceSession['presence'] });
  await owner.set('who', { label: 'Steward', kind: 'agent' });
  assert.deepEqual(consumer.section('who'), { label: 'Steward', kind: 'agent' });
  const heard: unknown[] = [];
  const off = owner.onChange(() => heard.push(owner.section('agent')));
  const card = { handle: 'chronolog-os-v8', workers: [{ consumerId: 'ag1', role: 'conversation', topics: ['chat'], state: 'listening', startedAtMs: 1 }] };
  await consumer.set('agent', card);
  assert.deepEqual(owner.section('agent'), card);
  assert.deepEqual(owner.section('who'), { label: 'Steward', kind: 'agent' }, 'setting agent in attached process preserves owner who section');
  assert.deepEqual(heard.at(-1), card);
  await consumer.set('agent', null);
  assert.equal(owner.section('agent'), null);
  assert.deepEqual(owner.section('who'), { label: 'Steward', kind: 'agent' });
  off();
});

test('pagePresence drops a published section entry even when another process published meanwhile', async () => {
  let sharedState: unknown = { agent: { handle: 'old' } };
  let gate: (() => void) | null = null;
  const makeSource = ({ slow = false } = {}) => ({
    get state() { return sharedState; },
    set(next: unknown) {
      sharedState = next ?? null;
      if (!slow) return Promise.resolve();
      return new Promise<void>(resolve => { gate = resolve; });
    },
    list: () => [],
    members: () => [],
    onChange: () => () => {},
  });
  const owner = pagePresence({ publicKeyHex: 'me', presence: makeSource({ slow: true }) as unknown as PresenceSession['presence'] });
  const consumer = pagePresence({ publicKeyHex: 'me', presence: makeSource() as unknown as PresenceSession['presence'] });
  // The owner removes `agent`; before the owner hears its publish acknowledged, the consumer sets a new card
  const removing = owner.set('agent', null);
  while (gate === null) await new Promise(resolve => setImmediate(resolve));
  const card = { handle: 'new' };
  await consumer.set('agent', card);
  (gate as () => void)();
  await removing;
  assert.deepEqual(owner.section('agent'), card, 'the owner no longer overrides the later card with its old removal');
  gate = null;
  const later = owner.set('who', { label: 'Steward', kind: 'agent' });
  while (gate === null) await new Promise(resolve => setImmediate(resolve));
  (gate as () => void)();
  await later;
  assert.deepEqual(sharedState, { agent: card, who: { label: 'Steward', kind: 'agent' } });
});

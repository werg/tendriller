// Live presence in a shared window (kit helpers/live-presence.mjs): the merge of other viewers'
// untrusted frames, and two tabs exchanging their state over a window group's signals.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  attachLivePresence, createPresenceRoom, presenceColor, presenceInitials, readPresencePayload,
} from '../../docs/tutorial/shared/helpers/live-presence.mjs';

const A = 'a'.repeat(64), B = 'b'.repeat(64);
const frame = (authorId, payload) => ({ authorId, payload: { v: 1, ...payload } });

test('the room keeps each viewer\'s newest state, drops late and malformed frames, and forgets the silent', () => {
  let clock = 1_000;
  const room = createPresenceRoom({ selfTab: 'me', ttlMs: 5_000, now: () => clock });
  assert.equal(room.apply(frame(A, { tab: 't1', n: 2, label: 'Calm Otter 3f', at: [0.25, 0.5] })), true);
  // An older frame arriving late changes nothing
  assert.equal(room.apply(frame(A, { tab: 't1', n: 1, at: [0.9, 0.9] })), false, 'an older frame arriving late changes nothing');
  // A field left out keeps its value; null clears it
  assert.equal(room.apply(frame(A, { tab: 't1', n: 3, typing: 'ls -l' })), true);
  assert.deepEqual(room.list().map(v => [v.label, v.at, v.typing]), [['Calm Otter 3f', [0.25, 0.5], 'ls -l']]);
  assert.equal(room.apply(frame(A, { tab: 't1', n: 4, at: null })), true);
  assert.equal(room.list()[0].at, null);
  // Own frames, frames without an author and malformed ones are ignored
  assert.equal(room.apply(frame(B, { tab: 'me', n: 1, at: [0, 0] })), false, 'this tab\'s own frames are ignored');
  assert.equal(room.apply({ payload: { v: 1, tab: 'x', n: 1 } }), false);
  for (const bad of [{ tab: 'x', n: 1, at: [2, 0] }, { tab: 'x', n: -1 }, { tab: 'x y', n: 1 }, { tab: 'x', n: 1, label: 'x'.repeat(49) },
    { tab: 'x', n: 1, caret: [1.5, 0] }, { tab: 'x', n: 1, cell: 'a b' }, { tab: 'x', n: 1, typing: 'x'.repeat(161) }]) {
    assert.equal(room.apply(frame(B, bad)), false, JSON.stringify(bad));
  }
  assert.equal(readPresencePayload({ v: 2, tab: 'x', n: 1 }), null);
  // Two tabs of one device are two viewers; the list is ordered by device then tab on every screen
  room.apply(frame(B, { tab: 't2', n: 1, label: 'Brave Fox 10', cell: 'cell-3' }));
  room.apply(frame(A, { tab: 't0', n: 1, label: 'Calm Otter 3f' }));
  assert.deepEqual(room.list().map(v => v.key), [`${A}/t0`, `${A}/t1`, `${B}/t2`]);
  assert.equal(room.list()[2].cell, 'cell-3');
  // An app's own place (a Life board cell) and its own surface
  room.apply(frame(B, { tab: 't2', n: 2, cell: '12,7', at: [0.5, 0.25], on: 'app' }));
  assert.deepEqual([room.list()[2].cell, room.list()[2].on], ['12,7', 'app']);
  assert.equal(room.apply(frame(B, { tab: 't2', n: 3, on: 'iframe' })), false, 'an unknown surface is refused');
  // Control characters never reach a label
  room.apply(frame(B, { tab: 't2', n: 4, label: 'Evil\u202eGuy' }));
  assert.equal(room.list()[2].label, 'EvilGuy');
  // A viewer that leaves says so; a silent one fades out after ttlMs
  assert.equal(room.apply(frame(A, { tab: 't0', n: 2, gone: true })), true);
  clock += 4_000;
  room.apply(frame(B, { tab: 't2', n: 5, at: [0.1, 0.1] }));
  clock += 1_500;
  assert.equal(room.prune(), true);
  assert.deepEqual(room.list().map(v => v.key), [`${B}/t2`]);
});

test('colours and initials are stable per device and label', () => {
  assert.equal(presenceColor(A), presenceColor(A));
  assert.notEqual(presenceColor(A), presenceColor(B));
  assert.match(presenceColor(A), /^hsl\(\d{1,3} 68% 42%\)$/u);
  assert.equal(presenceInitials('Calm Otter 3f'), 'CO');
  assert.equal(presenceInitials('ada'), 'A');
  assert.equal(presenceInitials(''), '?');
});

// Two tabs on one window group: a fake group delivers each send to the other subscriber
function fakeGroup() {
  const subscribers = new Set();
  const sent = [];
  const member = authorId => ({
    async send(lane, payload) { sent.push({ authorId, lane, payload }); for (const s of subscribers) if (s.authorId !== authorId) s.push({ topic: lane, payload, authorId }); return 1; },
    async *subscribe({ topics, signal }) {
      const queue = [];
      let wake = null;
      const sub = { authorId, push: f => { if (topics.includes(f.topic)) { queue.push(f); wake?.(); } } };
      subscribers.add(sub);
      signal?.addEventListener('abort', () => wake?.(), { once: true });
      try {
        while (!signal?.aborted) {
          if (queue.length) { yield queue.shift(); continue; }
          await new Promise(resolve => { wake = resolve; });
          wake = null;
        }
      } finally { subscribers.delete(sub); }
    },
  });
  return { member, sent };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 30));

test('two tabs see each other\'s pointer and typing, throttled, and nothing is sent while alone', async () => {
  const group = fakeGroup();
  let alone = true;
  const seenByB = [];
  const a = attachLivePresence(group.member(A), { tab: 'ta', label: /** @type {any} */ ('Calm Otter 3f'), viewers: () => !alone, throttleMs: 10, heartbeatMs: 60_000 });
  const b = attachLivePresence(group.member(B), { tab: 'tb', label: () => 'Brave Fox 10', viewers: () => true, throttleMs: 10, heartbeatMs: 60_000,
    onChange: list => seenByB.push(list) });
  a.set({ at: [0.5, 0.5] });
  await settle();
  assert.equal(group.sent.length, 0, 'alone: the state is kept, not sent');
  alone = false;
  a.set({ at: [0.4, 0.6] });
  a.set({ at: [0.3, 0.7], typing: 'echo hi' });
  await settle();
  // Throttled: the two changes went out as one frame
  assert.equal(group.sent.filter(f => f.authorId === A).length, 1);
  assert.deepEqual(b.list().map(v => [v.label, v.at, v.typing]), [['Calm Otter 3f', [0.3, 0.7], 'echo hi']]);
  // A bad local value is never sent
  a.set({ at: [5, 5] });
  await settle();
  assert.equal(group.sent.filter(f => f.authorId === A).length, 1);
  // B answers A's arrival with its own state once it has one
  b.set({ cell: 'c1' });
  await settle();
  assert.deepEqual(a.list().map(v => [v.label, v.cell]), [['Brave Fox 10', 'c1']]);
  // Leaving clears A from B's list at once
  a.close();
  await settle();
  assert.deepEqual(b.list(), []);
  assert.ok(seenByB.length >= 2);
  b.close();
});

test('a cursor set while alone re-announces automatically on heartbeat once a viewer arrives without extra motion', async () => {
  const group = fakeGroup();
  let alone = true;
  const a = attachLivePresence(group.member(A), { tab: 'ta', label: /** @type {any} */ ('Ada'), viewers: () => !alone, throttleMs: 10, heartbeatMs: 25 });
  const b = attachLivePresence(group.member(B), { tab: 'tb', label: /** @type {any} */ ('Bob'), viewers: () => true, throttleMs: 10, heartbeatMs: 60_000 });
  a.set({ at: [0.25, 0.75] });
  await settle();
  assert.equal(group.sent.length, 0);
  // Bob joins while Ada's cursor stays completely still.
  alone = false;
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.deepEqual(b.list().map(v => [v.label, v.at]), [['Ada', [0.25, 0.75]]]);
  a.close();
  b.close();
});

test('a peer signal arriving before presence updates still triggers reply with bypassAloneGate, and leave frames pass force:true', async () => {
  const sent = [];
  const subscribers = new Set();
  const member = authorId => ({
    async send(lane, payload, opts) {
      sent.push({ authorId, lane, payload, opts });
      for (const s of subscribers) if (s.authorId !== authorId) s.push({ topic: lane, payload, authorId });
      return 1;
    },
    async *subscribe({ topics, signal }) {
      const queue = [];
      let wake = null;
      const sub = { authorId, push: f => { if (topics.includes(f.topic)) { queue.push(f); wake?.(); } } };
      subscribers.add(sub);
      signal?.addEventListener('abort', () => wake?.(), { once: true });
      try {
        while (!signal?.aborted) {
          if (queue.length) { yield queue.shift(); continue; }
          await new Promise(resolve => { wake = resolve; });
          wake = null;
        }
      } finally { subscribers.delete(sub); }
    },
  });
  // Ada's presence view still says alone (viewers() === false), yet Bob's live cursor frame arrives first.
  const a = attachLivePresence(member(A), { tab: 'ta', label: /** @type {any} */ ('Ada'), viewers: () => false, throttleMs: 10, heartbeatMs: 60_000 });
  const b = attachLivePresence(member(B), { tab: 'tb', label: /** @type {any} */ ('Bob'), viewers: () => true, throttleMs: 10, heartbeatMs: 60_000 });
  a.set({ at: [0.2, 0.3] });
  await settle();
  assert.equal(sent.filter(s => s.authorId === A).length, 0);
  b.set({ at: [0.8, 0.9] });
  await settle();
  const aReplies = sent.filter(s => s.authorId === A);
  assert.equal(aReplies.length, 1, 'Ada replies immediately even though viewers() lagged behind Bob signal');
  assert.equal(aReplies[0].opts?.bypassAloneGate, true);
  assert.equal(aReplies[0].opts?.force, true);
  assert.deepEqual(b.list().map(v => v.at), [[0.2, 0.3]]);
  // Leaving the window sets at: null with force: true so relay rate caps never strand a cursor.
  a.set({ at: null });
  await settle();
  const leaveSend = sent.filter(s => s.authorId === A).at(-1);
  assert.equal(leaveSend.payload.at, null);
  assert.equal(leaveSend.opts?.force, true);
  a.close();
  b.close();
});

// A shared window's live group (kit helpers/window-group.ts): opening the window joins its
// signal group and hiding or closing it leaves; drafts reach only the devices that have it open;
// the co-op's ordered lane survives lost, duplicated and reordered group frames.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrderedLane, joinWindowGroup, windowGroupTopic } from '../../docs/tutorial/shared/helpers/window-group.ts';
import { presenceNetwork } from './presence-fixture.ts';
import { fake } from './helpers/fake.ts';

interface BusFrame {
  topic: string;
  payload: unknown;
  authorId: string;
  via: string;
}

interface BusEntry {
  joins: Map<string, number>;
  subscribers: Set<{ topics: string[]; push: (item: BusFrame) => void }>;
  log: [string, string][];
  session: {
    signals: {
      available: true;
      join: (topic: string) => Promise<() => void>;
      send: (topic: string, payload: unknown) => Promise<void>;
      subscribe: (opts: { topics: string[]; signal?: AbortSignal }) => AsyncIterable<BusFrame>;
    };
    presence: ReturnType<ReturnType<typeof presenceNetwork>['presence']>;
  };
}

// Group signals as Chronolog serves them to a page: a frame of a topic reaches the other devices
// that joined it (by `join` or by subscribing), and each device's presence lists its topics.
function groupBus({ net = presenceNetwork(), deliver = (frame: BusFrame, push: (f: BusFrame) => void) => push(frame) } = {}) {
  const devices = new Map<string, BusEntry>();
  const device = (key: string): BusEntry => {
    const existing = devices.get(key);
    if (existing) return existing;
    const joins = new Map<string, number>(), subscribers = new Set<{ topics: string[]; push: (item: BusFrame) => void }>(), log: [string, string][] = [];
    // The device's presence lists the topics it is in
    const publish = (): void => {
      const listed = new Set(net.entry(key)?.topics ?? []);
      for (const topic of listed) if (!joins.has(topic)) net.leave(key, topic);
      for (const topic of joins.keys()) if (!listed.has(topic)) net.join(key, topic);
    };
    const join = (topic: string): (() => void) => {
      joins.set(topic, (joins.get(topic) ?? 0) + 1);
      log.push(['join', topic]);
      publish();
      let left = false;
      return () => {
        if (left) return;
        left = true;
        log.push(['leave', topic]);
        const count = (joins.get(topic) ?? 1) - 1;
        if (count) joins.set(topic, count); else joins.delete(topic);
        publish();
      };
    };
    const signals: BusEntry['session']['signals'] = {
      available: true,
      join: async topic => join(topic),
      async send(topic, payload) {
        const frame: BusFrame = { topic, payload, authorId: key, via: 'peer' };
        for (const [other, peer] of devices) {
          if (other === key || !peer.joins.has(topic)) continue;
          for (const sub of peer.subscribers) if (sub.topics.includes(topic)) deliver(frame, item => sub.push(item));
        }
      },
      subscribe({ topics, signal }) {
        return { async *[Symbol.asyncIterator]() {
          const leaves = topics.map(join);
          const queue: BusFrame[] = [];
          let wake: (() => void) | null = null;
          const sub = { topics, push(item: BusFrame) { queue.push(item); wake?.(); } };
          subscribers.add(sub);
          const end = (): void => { wake?.(); };
          signal?.addEventListener('abort', end, { once: true });
          try {
            while (!signal?.aborted) {
              if (queue.length) { yield queue.shift() as BusFrame; continue; }
              await new Promise<void>(resolve => { wake = resolve; });
              wake = null;
            }
          } finally { subscribers.delete(sub); for (const leave of leaves) leave(); }
        } };
      },
    };
    const entry: BusEntry = { joins, subscribers, log, session: { signals, presence: net.presence(key) } };
    devices.set(key, entry);
    return entry;
  };
  return { net, device };
}
const tick = (ms = 5): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

test('opening a shared window joins its group, hiding and closing leave, and drafts reach only who has it open', async () => {
  const bus = groupBus();
  const ada = bus.device('ada'), bob = bus.device('bob'), cy = bus.device('cy');
  assert.equal(windowGroupTopic('w 1/x'), 'window/w_1_x');
  const mine = joinWindowGroup(ada.session, { id: 'w1' });
  const theirs = joinWindowGroup(bob.session, { id: 'w1' });
  const elsewhere = joinWindowGroup(cy.session, { id: 'w2' });
  assert.equal(mine.isOpen, false);
  assert.equal(await mine.signals.send('draft', { text: 'nobody' }), 0, 'a window not open here sends nothing');

  mine.open(); theirs.open(); elsewhere.open();
  await tick();
  assert.deepEqual(ada.log, [['join', 'window/w1']]);
  assert.deepEqual(mine.viewers().map(person => person.device), ['bob'], 'the page presence lists who else has the window open');
  assert.deepEqual(elsewhere.viewers(), []);

  const got: BusFrame[] = [];
  const stop = new AbortController();
  const reading = (async () => { for await (const item of theirs.signals.subscribe({ topics: ['draft'], signal: stop.signal })) got.push(item as BusFrame); })();
  const strays: unknown[] = [];
  void (async () => { for await (const item of elsewhere.signals.subscribe({ topics: ['draft'], signal: stop.signal })) strays.push(item); })();
  await tick();
  assert.equal(await mine.signals.send('draft', { text: 'hello' }), 1);
  await mine.signals.send('cursor', { x: 1 });
  await tick();
  assert.deepEqual(got.map(item => [item.topic, item.payload, item.authorId]), [['draft', { text: 'hello' }, 'ada']], 'one lane, from its device');
  assert.deepEqual(strays, [], 'another window\'s viewers get nothing');

  // Bob hides the window: he leaves its group (his subscription with it), so Ada sees no viewer
  theirs.hide();
  await tick();
  assert.deepEqual(mine.viewers(), []);
  assert.equal(bob.joins.size, 0, 'hidden: not in the group at all');
  await mine.signals.send('draft', { text: 'unseen' });
  theirs.open();
  await tick();
  await mine.signals.send('draft', { text: 'back' });
  await tick();
  assert.deepEqual(got.map(item => (item.payload as { text: string }).text), ['hello', 'back'], 'nothing is buffered while hidden; reopening resubscribes');

  // Closing ends the subscription and leaves for good
  stop.abort();
  await reading;
  mine.close();
  theirs.close();
  await tick();
  assert.deepEqual(ada.log, [['join', 'window/w1'], ['leave', 'window/w1']]);
  assert.equal(bob.joins.size, 0);
  mine.open();
  assert.equal(mine.isOpen, false, 'a closed group stays closed');
  elsewhere.close();
});

test('a page without live signals has no window group', () => {
  assert.throws(() => joinWindowGroup(fake<Parameters<typeof joinWindowGroup>[0]>({ signals: { available: false, subscribe: async function* () {}, send: async () => 0 } }), { id: 'w' }), { code: 'WINDOW_GROUP_UNAVAILABLE' });
  assert.throws(() => joinWindowGroup({ signals: { available: true, join: () => () => {}, async *subscribe() {}, async send() { return 0; } } }, { id: '' }), /window id/);
});

test('the ordered lane delivers every packet once and in order across lost, duplicated and reordered frames', async () => {
  // Every third frame is lost the first time, every frame is duplicated, and pairs arrive swapped
  let count = 0, held: { frame: BusFrame; push: (f: BusFrame) => void } | null = null;
  const bus = groupBus({ deliver(frame, push) {
    count++;
    if (count % 3 === 0) return;
    if (held) { const late = held; held = null; push(frame); late.push(late.frame); late.push(late.frame); return; }
    held = { frame, push };
    setTimeout(() => { if (held?.frame === frame) { held = null; push(frame); } }, 2);
  } });
  const a = joinWindowGroup(bus.device('a').session, { id: 'game' }), b = joinWindowGroup(bus.device('b').session, { id: 'game' });
  a.open(); b.open();
  const stop = new AbortController();
  const atA: [string, unknown][] = [], atB: [string, { type: string; tick?: number }][] = [];
  const laneA = createOrderedLane(a.signals, 'lockstep', { signal: stop.signal, flushMs: 5, resendMs: 10, onMessage: (from, data) => atA.push([from, data]) });
  const laneB = createOrderedLane(b.signals, 'lockstep', { signal: stop.signal, flushMs: 5, resendMs: 10, onMessage: (from, data) => atB.push([from, data as { type: string; tick?: number }]) });
  await tick(20);
  // B speaks first, so A knows it before the run of ticks
  laneB.send({ type: 'ready' });
  await tick(40);
  for (let i = 0; i < 40; i++) laneA.send({ type: 'tick', tick: i });
  const deadline = Date.now() + 5_000;
  while (atB.filter(([, data]) => data.type === 'tick').length < 40 && Date.now() < deadline) await tick(10);
  assert.deepEqual(atA, [['b', { type: 'ready' }]]);
  assert.deepEqual(atB.filter(([, data]) => data.type === 'tick').map(([from, data]) => [from, data.tick]), Array.from({ length: 40 }, (_, i) => ['a', i]));
  stop.abort();
  a.close(); b.close();
});

test('an ordered lane batches packets into few frames, resends until acknowledged, and forgets a device that left', async () => {
  interface LaneBody { s: string; p?: [number, unknown][]; a?: Record<string, number> }
  interface LaneFrame { topic: string; authorId: string; payload: LaneBody }
  const sent: LaneBody[] = [];
  let deliver: ((frame: LaneFrame) => void) | null = null;
  const signals = {
    async send(_lane: string, body: unknown) { return sent.push(body as LaneBody); },
    async *subscribe({ signal }: { signal: AbortSignal }) {
      const queue: LaneFrame[] = [];
      let wake: (() => void) | null = null;
      deliver = frame => { queue.push(frame); wake?.(); };
      while (!signal.aborted) {
        if (queue.length) { yield queue.shift() as LaneFrame; continue; }
        await new Promise<void>(resolve => { wake = resolve; signal.addEventListener('abort', () => resolve(), { once: true }); });
      }
    },
  };
  const packetsOf = (n: number): number => sent.filter(body => body.p?.some(([m]) => m === n)).length;
  const stop = new AbortController();
  const lane = createOrderedLane(signals, 'lockstep', { signal: stop.signal, flushMs: 5, resendMs: 10, onMessage() {} });
  await tick();
  // The peer answers on the lane (its own packet 1, acknowledging nothing of ours yet)
  deliver!({ topic: 'lockstep', authorId: 'peer', payload: { s: 'peer-stream', p: [[1, 'hi']], a: {} } });
  await tick();
  for (let i = 1; i <= 10; i++) lane.send(`step-${i}`);
  await tick(8);
  const first = sent.find(body => body.p);
  assert.ok(first?.p);
  assert.equal(first.p.length, 10, 'ten packets sent in the same turn go out as one frame');
  assert.deepEqual(first.a, { 'peer-stream': 1 }, 'acknowledgements ride along');
  const own = first.s;
  await tick(60);
  assert.ok(packetsOf(1) >= 2, `unacknowledged packets are resent (${packetsOf(1)})`);
  deliver!({ topic: 'lockstep', authorId: 'peer', payload: { s: 'peer-stream', a: { [own]: 10 } } });
  await tick(30);
  const after = sent.length;
  await tick(60);
  assert.equal(sent.slice(after).filter(body => body.p).length, 0, 'acknowledged packets are not resent');
  // A device that left no longer holds packets back
  deliver!({ topic: 'lockstep', authorId: 'gone', payload: { s: 'gone-stream', a: { [own]: 0 } } });
  lane.send('step-11');
  await tick(30);
  lane.forget('gone');
  deliver!({ topic: 'lockstep', authorId: 'peer', payload: { s: 'peer-stream', a: { [own]: 11 } } });
  await tick(30);
  const settled = sent.length;
  await tick(60);
  assert.equal(sent.slice(settled).filter(body => body.p).length, 0);
  stop.abort();
});

test('process viewers share one tree address across windows and simulation incarnations never overlap', async () => {
  const { joinProcessGroup, joinSimulationGroup } = await import('../../docs/tutorial/shared/helpers/window-group.ts');
  const bus = groupBus();
  const a = bus.device('a'), b = bus.device('b'), c = bus.device('c');
  const left = joinProcessGroup(a.session, 'root-1');
  const right = joinProcessGroup(b.session, 'root-1');
  const other = joinProcessGroup(c.session, 'root-2');
  const old = joinSimulationGroup(a.session, { id: 'game', order: 4 });
  const fresh = joinSimulationGroup(b.session, { id: 'game', order: 5 });
  assert.notEqual(old.topic, fresh.topic);
  assert.throws(() => joinProcessGroup(a.session, 'root/1'), /invalid_pid/);
  assert.equal(left.topic, 'proc-tree/root-1');
  for (const g of [left, right, other, old, fresh]) g.open();
  await tick();
  assert.deepEqual(left.viewers().map(v => v.device), ['b']);
  assert.deepEqual(other.viewers(), []);
  assert.deepEqual(old.viewers(), []);
  right.hide();
  await tick();
  assert.deepEqual(left.viewers(), []);
  for (const g of [left, right, other, old, fresh]) g.close();
  await tick();
  for (const device of [a, b, c]) assert.equal(device.joins.size, 0);
});

test('a descendant follows its root and a bound address survives parent exit', async () => {
  const { processGroupRoot } = await import('../../docs/tutorial/shared/helpers/window-group.ts');
  const table: Record<string, { parentPid?: string }> = { child: { parentPid: 'parent' }, parent: { parentPid: 'root' }, root: {} };
  assert.equal(processGroupRoot('child', table), 'root');
  assert.equal(processGroupRoot('child', {}, 'proc-tree/root'), 'root');
  table.root.parentPid = 'child';
  assert.throws(() => processGroupRoot('child', table), /Cyclic/);
});

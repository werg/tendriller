import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AGENT_INTERRUPT_TOPIC,
  createAgentReplyStreamer,
  sendAgentInterrupt,
  watchAgentInterrupts,
  type AgentPresenceSession,
} from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import { roomAgents, type RoomAgentsOptions } from '../../docs/tutorial/shared/helpers/room-agents.ts';

type SignalFrame = { topic: string; authorId: string; payload: unknown };

function createMockSignalSession(selfAuthor = 'a'.repeat(16)): AgentPresenceSession & {
  sent: SignalFrame[];
  emit(frame: SignalFrame): void;
} {
  const sent: SignalFrame[] = [];
  const waiters: Array<{ topics: Set<string>; push(frame: SignalFrame): void; close(): void }> = [];
  return {
    sent,
    emit(frame: SignalFrame) {
      for (const w of [...waiters]) {
        if (w.topics.has(frame.topic)) w.push(frame);
      }
    },
    signals: {
      async send(topic: string, payload: unknown) {
        const frame = { topic, authorId: selfAuthor, payload };
        sent.push(frame);
        for (const w of [...waiters]) {
          if (w.topics.has(topic)) w.push(frame);
        }
      },
      subscribe({ topics, signal }: { topics?: readonly string[]; signal?: AbortSignal }) {
        const queue: SignalFrame[] = [];
        let notify: (() => void) | null = null;
        let done = false;
        const entry = {
          topics: new Set(topics ?? []),
          push(frame: SignalFrame) {
            queue.push(frame);
            notify?.();
            notify = null;
          },
          close() {
            done = true;
            notify?.();
            notify = null;
          },
        };
        waiters.push(entry);
        signal?.addEventListener('abort', () => entry.close(), { once: true });
        return (async function* () {
          try {
            while (!done) {
              if (queue.length > 0) {
                yield queue.shift()!;
                continue;
              }
              await new Promise<void>(resolve => { notify = resolve; });
            }
          } finally {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
          }
        })();
      },
    } as unknown as NonNullable<AgentPresenceSession['signals']>,
  };
}

test('createAgentReplyStreamer streams throttled frames and aborts on agent/interrupt', async () => {
  const session = createMockSignalSession();
  const userAuthor = '0123456789abcdef'.repeat(4);
  const interrupts: string[] = [];

  const watch = watchAgentInterrupts(session, {
    messageOperationId: 'op-42',
    room: 'design',
    onInterrupt: ev => { interrupts.push(`${ev.reason}:${ev.room}`); },
  });

  const streamer = createAgentReplyStreamer(session, {
    messageAuthor: userAuthor,
    messageOperationId: 'op-42',
    handle: 'coder',
    room: 'design',
    throttleMs: 1,
  });

  streamer.push('Hello ');
  await new Promise(r => setTimeout(r, 15));
  streamer.push('streaming world');
  await new Promise(r => setTimeout(r, 15));

  assert.equal(streamer.interrupted, false);
  assert.ok(session.sent.some(f => f.topic === 'agent/stream' && (f.payload as { text?: string }).text?.includes('Hello')));

  // Simulate browser user speech barge-in broadcasting agent/interrupt
  await sendAgentInterrupt(session, {
    messageAuthor: userAuthor,
    messageOperationId: 'op-42',
    room: 'design',
    reason: 'user_speech',
    spokenChars: 6,
  });
  await new Promise(r => setTimeout(r, 15));

  assert.equal(streamer.interrupted, true);
  assert.equal(streamer.signal.aborted, true);
  assert.equal(streamer.interruptEvent?.reason, 'user_speech');
  assert.deepEqual(interrupts, ['user_speech:design']);
  assert.equal(AGENT_INTERRUPT_TOPIC, 'agent/interrupt');

  await streamer.abort();
  watch.close();
  assert.ok(session.sent.some(f => f.topic === 'agent/stream' && (f.payload as { interrupted?: boolean; done?: boolean }).interrupted === true));
});

test('roomAgents requests SSE streaming by default and emits live deltas with AbortSignal support', async () => {
  const prevLoc = globalThis.location;
  Object.defineProperty(globalThis, 'location', { value: new URL('https://example.test/page/'), configurable: true });
  try {
    const requestId = '11111111-2222-4333-8444-555555555555';
    const seenHeaders: Record<string, string>[] = [];
    const seenBodies: Record<string, unknown>[] = [];
    const encoder = new TextEncoder();

    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (!init?.method || init.method === 'GET') {
        return new Response(JSON.stringify({ available: true, accountDailyLimit: 8 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      seenHeaders.push((init.headers ?? {}) as Record<string, string>);
      seenBodies.push(JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>);
      assert.ok(url.endsWith('_tendril/agents/cloud'));
      const sse = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('event: start\ndata: {"handle":"cloud"}\n\n'));
          controller.enqueue(encoder.encode('event: delta\ndata: {"delta":"Hello "}\n\n'));
          controller.enqueue(encoder.encode('event: delta\ndata: {"delta":"stream!"}\n\n'));
          controller.enqueue(encoder.encode(`event: done\ndata: ${JSON.stringify({ requestId, answer: 'Hello stream!' })}\n\n`));
          controller.close();
        },
      });
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    };

    const agents = roomAgents({
      configuration: { page_url: 'https://example.test/page/' },
      fetcher: fakeFetch as unknown as RoomAgentsOptions['fetcher'],
    });
    await agents.checkCloud();

    const deltas: string[] = [];
    const result = await agents.request('cloud', {
      requestId,
      text: '@cloud Say hello',
      onEvent(ev) {
        if (ev.type === 'delta' && ev.delta) deltas.push(ev.delta);
      },
    });

    assert.deepEqual(seenBodies[0], { requestId, text: '@cloud Say hello' });
    assert.match(seenHeaders[0]?.accept ?? '', /text\/event-stream/);
    assert.deepEqual(deltas, ['Hello ', 'stream!']);
    assert.equal(result.answer, 'Hello stream!');
  } finally {
    Object.defineProperty(globalThis, 'location', { value: prevLoc, configurable: true });
  }
});

test('createChatFeed watchStreams/interruptStream and RuntimeChat.interrupt work as first-class primitives', async () => {
  const { createChatFeed } = await import('../../session/chat-feed.ts');
  const { createChatStore } = await import('../src/chat.ts');

  const signalSession = createMockSignalSession('agent-hex');
  const fakeBackend = {
    async describe() { return { commands: ['agentMessage'], queries: ['agentFeed'] }; },
    async query() { return { value: { messages: [], activity: [], receipts: {}, controls: {} } }; },
    async *changes() {},
  };
  const feed = createChatFeed(fakeBackend as unknown as Parameters<typeof createChatFeed>[0], {
    signals: signalSession.signals as unknown as NonNullable<NonNullable<Parameters<typeof createChatFeed>[1]>['signals']>,
  });

  const receivedFrames: Array<{ authorId: string; text: string; room: string }> = [];
  const watch = feed.watchStreams(frame => {
    receivedFrames.push({ authorId: frame.authorId, text: frame.text, room: frame.room });
  });

  await signalSession.signals!.send('agent/stream', { text: 'Streaming hello', room: 'voice-room', seq: 1 });
  await new Promise(r => setTimeout(r, 15));
  assert.deepEqual(receivedFrames, [{ authorId: 'agent-hex', text: 'Streaming hello', room: 'voice-room' }]);

  await feed.interruptStream({ messageOperationId: 'op-9', room: 'voice-room', reason: 'user_speech', spokenChars: 9 });
  assert.ok(signalSession.sent.some(f => f.topic === 'agent/interrupt' && (f.payload as { reason?: string }).reason === 'user_speech'));
  watch.stop();

  const store = createChatStore({ id: 'page-1' } as unknown as Parameters<typeof createChatStore>[0]);
  const interruptEvents: Array<{ streamId?: string; reason: string }> = [];
  const off = store.api.onInterruptRequest!(req => interruptEvents.push(req));
  store.api.interrupt!('relay:1', 'user_speech');
  off();
  assert.deepEqual(interruptEvents, [{ streamId: 'relay:1', reason: 'user_speech' }]);
});

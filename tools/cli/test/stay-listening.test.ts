import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AttachedSession } from '../lib/agent.ts';
import type { Flags } from '../lib/args.ts';
import { harnessHook } from '../lib/companion.ts';
import type { HeardCommand } from '../lib/page-listening.ts';
import { holdTurn, quietLimit, readStay, stayOnPage } from '../lib/stay-listening.ts';
import type { Workspace } from '../lib/workspace.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';

const page = { slug: 'kitchen', id: 'abcdefghijkl', page_url: 'https://abcdefghijkl.pages.test/' };
const hex = (letter: string) => letter.repeat(3904);
const write = (author: string, text: string): HeardCommand => fake<HeardCommand>({ factId: `f-${text}`, authorHex: hex(author), authorTimeMs: 1, final: true,
  parts: [{ kind: 'command', topic: 'agent/message', command: 'agentMessage', input: { text }, outcome: 'accepted' }] });

function kitchen(t: TestContext, { chat = true } = {}) {
  const root = tempDir(t, 'stay-listening-'), secret = join(root, '.tendriller'), log: HeardCommand[] = [], waiting = new Set<() => void>();
  const posts = new Map<string, string>();
  let broken: Error | null = null, hang = false, cutOff = false, clock = 1_800_000_000_000;
  const ws = fake<Workspace>({ root, paths: { root, secret, agent: join(secret, 'agent'), owner: join(secret, 'agent', 'owner') }, config: { service: 'https://service.test', agent: { handle: 'cook' } },
    client: async () => ({ page: () => ({ request: async () => ({ agents: [] }) }) }) });
  const session = fake<AttachedSession>({ identity: { publicKey: hex('a') },
    history: async ({ final, limit = 100, cursor }: { final?: boolean; limit?: number; cursor?: string } = {}) => {
      const from = Number(cursor ?? 0), commands = final ? log.slice(from, from + limit) : [];
      return { commands, next: String(from + commands.length), more: final === true && from + commands.length < log.length } as never;
    },
    submit: async intent => {
      const { operationId, updates } = intent as unknown as { operationId: string; updates: { input: { arguments: { text: string } } }[] };
      if (chat) posts.set(operationId, updates[0].input.arguments.text);
      return { materialized: ({ signal }: { signal?: AbortSignal } = {}) => hang
        ? new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason), { once: true }); })
        : Promise.resolve({ outcome: chat ? 'accepted' : 'rejected' }) } as never;
    },
    async *changes({ signal }: { signal?: AbortSignal } = {}) {
      if (signal?.aborted) throw signal.reason;
      await new Promise<void>((resolve, reject) => {
        const done = () => { waiting.delete(done); resolve(); };
        waiting.add(done);
        signal?.addEventListener('abort', () => { waiting.delete(done); reject(signal.reason); }, { once: true });
      });
      yield {} as never;
    } });
  const waitUntil = async (ready: () => boolean | Promise<boolean>, timeoutMs = 10_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!(await ready())) {
      if (Date.now() >= deadline) throw Error('timed out waiting for stay listener readiness');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  // The first look at the clock after a message was read: there the command ends
  const now = () => {
    if (cutOff && (JSON.parse(readFileSync(join(ws.paths.agent, 'listening', `${page.id}.stay.json`), 'utf8')) as { heard: boolean }).heard) { cutOff = false; throw Error('cut off'); }
    return clock;
  };
  return { ws, posts, waiting, waitUntil, cut: () => { cutOff = true; }, broke: (error: Error | null) => { broken = error; }, slow: (value: boolean) => { hang = value; }, later: (ms: number) => { clock += ms; },
    person: (text: string) => { log.push(write('b', text)); for (const wake of [...waiting]) wake(); },
    stay: (flags: Flags = {}, { me = 'conversation-1' as string | null, say, env = {} }: { me?: string | null; say?: string; env?: Record<string, string> } = {}) =>
      stayOnPage(ws, page, { timeout: '1', stay: true, ...flags }, { sessionId: me, handle: 'cook', now, rescanMs: 50, env: { TENDRIL_NO_AUTO_AGENT: '1', ...env }, ...(say === undefined ? {} : { say }),
        attach: async () => { if (broken) throw broken; return { session, detach: async () => {} }; } }) };
}
const texts = (result: { heard?: { changes: { input: unknown }[] }[] }) => (result.heard ?? []).flatMap(event => event.changes.map(change => (change.input as { text: string }).text));

test('rounds go on until the agent leaves, and each result names the next command', async t => {
  const { stay, person, posts, ws } = kitchen(t);
  const first = await stay();
  assert.deepEqual([first.timedOut, first.stay.state, first.stay.round], [true, 'on', 2]);
  assert.match(first.next, /tendril listen kitchen --stay --round 2`.*Do not end your turn.*Tell the person once.*2 hours.*plan/u);
  person('is the soup ready?');
  const second = await stay({ round: '2' });
  assert.deepEqual([texts(second), second.stay.round], [['is the soup ready?'], 3]);
  assert.match(second.next, /--round 3 --say "…"/u);
  assert.doesNotMatch(second.next, /Tell the person once/u);
  // Answering and listening again are one command
  setTimeout(() => person('thanks'), 50);
  const third = await stay({ round: '3', timeout: '20' }, { say: 'In five minutes' });
  assert.deepEqual([[...posts.values()], texts(third)], [['In five minutes'], ['thanks']]);
  const left = await stay({ leave: true }, { say: 'Bye' });
  assert.deepEqual([left.stay, [...posts.values()].at(-1)], [{ state: 'ended', reason: 'left' }, 'Bye']);
  assert.equal(await readStay(ws, page.id), null);
});

test('a round whose result was lost is returned again, and what it posted is posted once', async t => {
  const { stay, person, posts } = kitchen(t);
  await stay();
  person('salt?');
  assert.deepEqual(texts(await stay({ round: '2' }, { say: 'Hello' })), ['salt?']);
  const again = await stay({ round: '2' }, { say: 'Hello' });
  assert.deepEqual([texts(again), again.repeated, again.stay.round, posts.size], [['salt?'], true, 3, 1]);
  assert.match(again.next, /look first whether you already did/u);
  assert.deepEqual(texts(await stay({ round: '3' })), []);
  // An older round, or an empty one, is not returned: the stay goes on from where it is
  person('pepper?');
  const older = await stay({ round: '2' });
  assert.deepEqual([texts(older), older.repeated, older.stay.round], [['pepper?'], undefined, 5]);
});

test('words the page did not confirm in time are asked for again, not reported as quiet', async t => {
  const { stay, posts, slow, ws } = kitchen(t);
  await stay();
  slow(true);
  await assert.rejects(stay({ round: '2' }, { say: 'Hello' }), { code: 'PAGE_MESSAGE_UNCONFIRMED', hint: /Run the same command again/u });
  assert.equal((await readStay(ws, page.id))?.round, 2);
  slow(false);
  assert.equal((await stay({ round: '2' }, { say: 'Hello' })).stay.round, 3);
  assert.equal(posts.size, 1);
});

test('a conversation that names itself is named in every next command', async t => {
  const { stay, ws } = kitchen(t);
  const named = { 'agent-session': 'night-shift' };
  assert.match((await stay(named, { me: 'night-shift' })).next, /--stay --agent-session night-shift --round 2.*--leave --agent-session night-shift/u);
  assert.match(await holdTurn(ws, 'night-shift', { host: 'codex' }) ?? '', /--stay --agent-session night-shift --round 2.*--leave --agent-session night-shift/u);
});

test('a stay ends when nobody wrote for its quiet limit, not before', async t => {
  const { stay, person, later, ws } = kitchen(t);
  await stay({ for: '30m' });
  later(20 * 60_000); person('still there?');
  assert.equal((await stay({ round: '2' })).stay.state, 'on');
  later(29 * 60_000);
  assert.equal((await stay({ round: '3' })).stay.state, 'on');
  later(2 * 60_000);
  const over = await stay({ round: '4' });
  assert.deepEqual(over.stay, { state: 'ended', reason: 'quiet' });
  assert.match(over.next, /no longer hear the page/u);
  assert.equal(await readStay(ws, page.id), null);
  assert.deepEqual([(await stay({ for: 'always' })).stay.quietUntil, quietLimit('8h'), quietLimit('always')], [null, 8 * 3_600_000, null]);
  for (const wrong of ['2', '0m', '8d', 'soon']) assert.throws(() => quietLimit(wrong), { code: 'invalid_arguments' });
});

test('one conversation stays at a time: the later one takes over and the earlier one is told, once', async t => {
  const { stay, waiting, waitUntil } = kitchen(t);
  await stay();
  // The first one is waiting when the second takes over
  const round = stay({ round: '2', timeout: '20' });
  await waitUntil(() => waiting.size === 1);
  assert.equal((await stay({}, { me: 'conversation-2' })).stay.state, 'on');
  const told = await round;
  assert.deepEqual(told.stay, { state: 'ended', reason: 'taken-over' });
  assert.match(told.next, /Do not listen again/u);
  // Between two rounds it learns it at its next one
  await stay({}, { me: 'conversation-3' });
  assert.equal((await stay({ round: '3' }, { me: 'conversation-2' })).stay.reason, 'taken-over');
  assert.equal((await stay({ round: '2' }, { me: 'conversation-3' })).stay.state, 'on');
  assert.equal((await stay({}, { me: 'conversation-2' })).stay.state, 'on', 'asked for again after that, it takes the page back');
});

test('what a person writes while a stay changes hands reaches the conversation that stays', async t => {
  const { stay, person, waiting, waitUntil, ws } = kitchen(t);
  await stay();
  const round = stay({ round: '2', timeout: '20' });
  await waitUntil(() => waiting.size === 1);
  const taking = stay({}, { me: 'conversation-2' });
  // Wait until the new holder has recorded takeover on disk before the message arrives
  await waitUntil(async () => (await readStay(ws, page.id))?.holder === 'conversation-2');
  person('who is there?');
  const [told, stays] = await Promise.all([round, taking]);
  assert.deepEqual([texts(told), told.stay.reason], [[], 'taken-over']);
  assert.deepEqual([texts(stays), stays.stay.state], [['who is there?'], 'on']);
});

test('a failed round is tried again; a page that is gone or stays out of reach ends the stay', async t => {
  const { stay, broke, ws } = kitchen(t);
  await stay();
  broke(Object.assign(Error('no answer'), { code: 'ECONNRESET' }));
  for (const _ of [1, 2]) await assert.rejects(stay({ round: '2' }), { code: 'ECONNRESET', hint: /You are still on the page/u });
  await assert.rejects(stay({ round: '2' }), { hint: /not listening any more/u });
  assert.equal(await readStay(ws, page.id), null);
  broke(null); await stay();
  broke(Object.assign(Error('gone'), { status: 404 }));
  await assert.rejects(stay({ round: '2' }), { hint: /page is gone/u });
  assert.equal(await readStay(ws, page.id), null);
});

test('two conversations that their host does not name are told apart, and the earlier one ends', async t => {
  const { stay } = kitchen(t);
  const name = (next: string) => /--agent-session (stay-[0-9a-f]{8}) --round 2/u.exec(next)?.[1] ?? assert.fail(next);
  const first = name((await stay({}, { me: null })).next), second = name((await stay({}, { me: null })).next);
  assert.notEqual(first, second);
  assert.equal((await stay({ round: '2', 'agent-session': first }, { me: first })).stay.reason, 'taken-over');
  assert.equal((await stay({ round: '2', 'agent-session': second }, { me: second })).stay.state, 'on');
});

test('a round that was cut off after it heard something can be asked for again', async t => {
  const { stay, person, cut } = kitchen(t);
  await stay();
  person('salt?');
  cut();
  await assert.rejects(stay({ round: '2' }), /cut off/u);
  const again = await stay({ round: '2' });
  assert.deepEqual([texts(again), again.repeated, again.stay.round], [['salt?'], true, 3]);
});

test('a page without a chat refuses the words and the stay goes on', async t => {
  const { stay, ws } = kitchen(t, { chat: false });
  await stay();
  for (const _ of [1, 2, 3, 4]) await assert.rejects(stay({ round: '2' }, { say: 'Hello' }), { code: 'PAGE_MESSAGE_REFUSED', message: /its own commands/u });
  assert.equal((await readStay(ws, page.id))?.round, 2);
});

test('the command each host is told to run fits what it allows', async t => {
  const { stay } = kitchen(t);
  assert.match((await stay({}, { env: { CLAUDE_CODE_REMOTE: 'true' } })).next, /--round 2 --timeout 270`.*300000 ms/u);
  assert.match((await stay({ round: '2' }, { env: { CODEX_THREAD_ID: 'x' } })).next, /--timeout 1500`.*write_stdin/u);
  assert.match((await stay({ round: '3' }, { env: { ANTIGRAVITY_CONVERSATION_ID: 'x' } })).next, /IsDaemon: false/u);
});

test('the Stop hook sends the staying conversation back, twice in a row at most, and no other', async t => {
  const { stay, ws, later, waiting, waitUntil } = kitchen(t);
  const stop = (id: string, input: Record<string, unknown> = {}, harness = 'claude') => harnessHook(ws, 'stop', { harness }, { input: { session_id: id, ...input } }) as Promise<{ decision: string; reason: string } | undefined>;
  assert.equal(await stop('conversation-1'), undefined);
  await stay({ for: 'always' });
  assert.equal(await stop('someone-else'), undefined);
  const held = await stop('conversation-1');
  assert.equal(held?.decision, 'block');
  assert.match(held?.reason ?? '', /tendril listen kitchen --stay --round 2.*--leave/u);
  assert.equal((await stop('conversation-1', { stop_hook_active: true }))?.decision, 'block', 'its own count, not the harness’s flag');
  assert.equal(await stop('conversation-1', { stop_hook_active: true }), undefined);
  await stay({ round: '2' });
  assert.equal((await stop('conversation-1'))?.decision, 'block', 'a round in between starts the count again');
  // A round waiting in the background is enough only where its exit wakes the conversation
  const record = await readStay(ws, page.id);
  const round = stay({ round: '3', timeout: '2' });
  await waitUntil(() => waiting.size === 1);
  assert.equal(await holdTurn(ws, 'conversation-1', { host: 'claude-code' }), null);
  assert.match(await holdTurn(ws, 'conversation-1', { host: 'codex' }) ?? '', /still staying/u);
  await round;
  assert.ok(record);
  await harnessHook(ws, 'session-end', { harness: 'claude' }, { input: { session_id: 'conversation-1' } });
  assert.equal(await readStay(ws, page.id), null, 'a conversation that ended stays nowhere');
  await stay({ for: '1m' }); later(61_000);
  assert.equal(await holdTurn(ws, 'conversation-1', { host: 'codex', now: 1_800_000_000_000 + 10 * 86_400_000 }), null, 'past its quiet limit');
  assert.ok(!existsSync(join(ws.paths.agent, 'listening', `${page.id}.stay.json`)));
});

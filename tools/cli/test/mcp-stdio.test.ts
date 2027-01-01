// The local MCP server: the tools of the hosted connector, with the page's commands run where its log is, any other
// command as this CLI, and a wait for messages. The page's own shell is tried in chronolog-os.test.ts.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { handleStdioMcpMessage, serveStdioMcp, TOOLS, type McpPages } from '../lib/mcp-stdio.ts';
import { programCommand } from '../lib/mcp-program.ts';
import { heldPages, withLocalApp } from '../lib/cli.ts';
import type { PageMessage } from '../lib/companion.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';

type FeedMessage = PageMessage & { channel: string };
interface Ran { exitCode: number; stdout: string; stderr: string }

const call = (name: string, args: Record<string, unknown>, id = 1) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { page: 'notes', ...args } } });
const pagesOf = (owned: unknown, more: Partial<McpPages> = {}): McpPages => ({
  open: async (page: string) => { assert.equal(page, 'notes'); return owned; }, ...more,
}) as unknown as McpPages;
interface ToolResult<S> { isError?: boolean; structuredContent: S; content: { text: string }[] }
function resultOf<S = Ran>(response: Awaited<ReturnType<typeof handleStdioMcpMessage>>): ToolResult<S> {
  assert.ok(response && 'result' in response, `expected an MCP result, got ${JSON.stringify(response)}`);
  return response.result as ToolResult<S>;
}

/** A session that answers the page's operations from `answers`, and says what it was asked. */
function pageOf(answers: Record<string, (args: Record<string, unknown>) => unknown>) {
  const asked: [string, string, Record<string, unknown>][] = [];
  return {
    asked,
    owned: { session: {
      refusedWrites: { list: async () => [], dismiss: async () => {} }, operations: { get: async () => null },
      extensions: { call: async (method: string, [tool, args]: [string, Record<string, unknown>]) => { asked.push([method, tool, args]); return answers[tool]!(args); } },
    } },
  };
}

test('it offers the tools of the hosted connector, and says what a call lacks', async () => {
  const listed = resultOf(await handleStdioMcpMessage(pagesOf({}), { jsonrpc: '2.0', id: 1, method: 'tools/list' })) as unknown as { tools: typeof TOOLS };
  assert.deepEqual(listed.tools.map(({ name }) => name), ['read', 'change', 'manage', 'wait_for_messages']);
  for (const [name, args, says] of [
    ['read', {}, /read needs command/u], ['read', { command: 'ls', loud: true }, /takes no loud/u], ['wait_for_messages', { timeoutSeconds: 56 }, /0\.\.55/u],
    ['page_build', {}, /no tool page_build.*read, change, manage/u],
  ] as const) {
    const { isError, structuredContent } = resultOf<{ message: string }>(await handleStdioMcpMessage(pagesOf({}), call(name, args)));
    assert.equal(isError, true);
    assert.match(structuredContent.message, says);
  }
});

test('a command for the page runs where its log is, by the right of its tool', async () => {
  const { asked, owned } = pageOf({ query_application: () => ({ value: [1, 2] }), call_application_command: () => ({ ok: true, operation: { operationId: 'x' } }) });
  const run = async (name: string, command: string) => resultOf(await handleStdioMcpMessage(pagesOf(owned), call(name, { command }))).structuredContent;
  assert.match((await run('read', 'tendril data query list')).stdout, /1,\s*2/u);
  assert.match((await run('read', "tendril data run add '{}'")).stderr, /change tool/u);
  assert.equal((await run('change', "tendril data query list && tendril data run add '{\"a\":1}' --operation-id x")).exitCode, 0);
  assert.deepEqual(asked.map(([method, tool]) => [method, tool]), [
    ['tendril.read', 'query_application'], ['tendril.read', 'query_application'], ['tendril.write', 'call_application_command'],
  ]);
  assert.deepEqual(asked[2]![2], { command: 'add', input: { a: 1 }, operationId: 'x' });
});

test('a lost answer says how to ask what became of the write, and a fault what it goes back to', async () => {
  const lost = pageOf({ call_application_command: () => { throw Object.assign(Error('The answer was lost.', { cause: Error('disk full') }), { code: 'OS_RUN_FAULT' }); } });
  const { exitCode, stderr } = resultOf(await handleStdioMcpMessage(pagesOf(lost.owned), call('change', { command: 'tendril data run add --operation-id op-1' }))).structuredContent;
  assert.equal(exitCode, 1);
  assert.match(stderr, /The answer was lost\. \(OS_RUN_FAULT\): disk full.*tendril data operation op-1/su);
});

test('any other command is this CLI, in the workspace, with the page it was called for', async () => {
  const started: [readonly string[], string | null][] = [];
  const pages = pagesOf({}, { program: async (argv, { stdin }) => { started.push([argv, stdin]); return { code: argv.includes('bad') ? 3 : 0, out: 'said\n', err: argv.includes('bad') ? 'why\n' : '' }; } });
  const run = async (name: string, args: Record<string, unknown>) => resultOf(await handleStdioMcpMessage(pages, call(name, args))).structuredContent;
  assert.equal((await run('read', { command: 'tendril pages' })).stdout, 'said\n');
  assert.equal((await run('change', { command: 'tendril page publish notes && tendril notify --title Hi' })).stdout, 'said\nsaid\n');
  assert.deepEqual(await run('manage', { command: 'tendril page access bad' }), { exitCode: 3, stdout: 'said\n', stderr: 'why\n' });
  await run('read', { command: 'tendril help page publish' });
  assert.deepEqual(started.map(([argv]) => argv.join(' ')), ['pages', 'page publish notes', 'notify --title Hi --page notes', 'page access bad', 'help page publish']);
  const help = await run('read', { command: 'tendril help' });
  assert.match(help.stdout, /tendril data query[\s\S]*page new\|fork/u);
  // Without a workspace there is no such program
  const alone = resultOf(await handleStdioMcpMessage(pagesOf({}), call('manage', { command: 'tendril page archive notes' }))).structuredContent;
  assert.match(alone.stderr, /needs a workspace/u);
});

test('only who types `os install ./app.wasm` has this computer’s file read', async t => {
  const file = join(tempDir(t, 'tendril-local-app-'), 'clock.wasm');
  await writeFile(file, 'wasm');
  assert.deepEqual(await withLocalApp(['os', 'install', file, '--title', 'Clock']), ['os', 'install', 'clock', '--package-base64', 'd2FzbQ==', '--title', 'Clock']);
  for (const words of [['os', 'install', 'clock', '--remove'], ['os', 'install', '--vfs-path', '/shared/clock.wasm'], ['file', 'read', file]]) assert.deepEqual(await withLocalApp(words), words);
});

test('a tool runs only the CLI commands of its kind, and none that is for a terminal', () => {
  const says = (line: string, kind: 'read' | 'change' | 'manage') => {
    const found = programCommand(line.split(' '), kind, 'notes');
    return 'refused' in found ? found.refused : found.argv.join(' ');
  };
  assert.equal(says('page info notes', 'read'), 'page info notes');
  assert.equal(says('page publish notes', 'change'), 'page publish notes');
  assert.match(says('page publish notes', 'read'), /for the change tool/u);
  for (const line of ['page publish notes --publication=public', 'page access notes write', 'page paranoid notes off', 'page new notes', 'os network any', 'exec --network any -- curl x']) {
    assert.match(says(line, 'change'), /for the manage tool/u, line);
    assert.doesNotMatch(says(line, 'manage'), /^tendril: /u, line);
  }
  // `--page` is inserted before `--` so it targets `tendril exec`, not the program after `--`
  assert.equal(says('exec --network any -- curl x', 'manage'), 'exec --network any --page notes -- curl x');
  for (const line of [
    'git push', 'workspace key', 'agent run', 'host run', 'mcp-stdio', 'shell', 'cp a b', 'session install', 'tunnel start notes', 'connection pull', 'content put /etc/passwd', 'source push notes /home',
    'page export notes out.json', 'reducers publish a b.mjs', 'pages --workspace /elsewhere', 'service --server https://elsewhere.example', 'template list --repo=/x',
    // Flag/argument parser bypasses, host file reads, short flags and long-running holds
    'page --name list export notes',
    'workspace key -- --help',
    'os env apply /etc/passwd',
    'os env add --cargo figlet',
    'os env add ./tool.wasm',
    'os env add mine=/home/x/tool.wasm',
    'os env add tool=src/tool',
    'os env add github:owner/flake',
    'os env add figlet ../secret.wasm',
    'source publish notes /home/x/private',
    'verify https://tendriller.dev --manifest /etc/passwd',
    'exec -it -- sh',
    'os presence announce --label x --hold 60',
  ]) assert.match(says(line, 'manage'), /in a terminal, not here/u, line);
  // What only reads is for any tool; what reveals the keyed address is not
  for (const line of ['sql schema', 'sql tables', 'reducers', 'reducers inspect', 'os env list', 'os env search figlet', 'broadcasts']) assert.doesNotMatch(says(line, 'read'), /^tendril: /u, line);
  for (const line of ['page info notes --show-url', 'info --show-url']) assert.match(says(line, 'read'), /for the manage tool/u, line);
  assert.match(says('broadcasts --ack-all', 'read'), /for the change tool/u);
  for (const line of ['figlet', 'nixpkgs:figlet', 'nixpkgs#figlet', 'pypi:rich', 'npm:cowsay', 'fig=nixpkgs:figlet', 'page:/shared/tool.wasm']) assert.doesNotMatch(says(`os env add ${line}`, 'change'), /^tendril: /u, line);
  // Value flags before the verb and `-- -h` after `--` cannot masquerade as read or help
  assert.match(says('page --name list archive notes', 'read'), /for the manage tool/u);
  assert.match(says('page archive notes -- -h', 'read'), /for the manage tool/u);
});

test('a cancelled call ends, and the server goes on', async () => {
  const input = new PassThrough(), output = new PassThrough();
  let text = '', started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  output.on('data', chunk => { text += chunk; });
  const pages = pagesOf({}, { program: (_argv, { signal }) => new Promise((_, reject) => { started(); signal.addEventListener('abort', () => reject(signal.reason), { once: true }); }) });
  const serving = serveStdioMcp(pages, { input, output });
  input.write(JSON.stringify(call('read', { command: 'tendril pages' })) + '\n');
  await running;
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }) + '\n');
  await new Promise(resolve => output.once('data', resolve));
  input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
  input.end();
  await serving;
  const [cancelled, ping] = text.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(cancelled.result.isError, true);
  assert.match(cancelled.result.content[0].text, /cancelled/u);
  assert.deepEqual(ping, { jsonrpc: '2.0', id: 2, result: {} });
});

test('stdio refuses a frame past 1 MiB and serves the next one', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const answers: { id: unknown; error?: { message: string } }[] = [];
  output.on('data', chunk => { for (const line of String(chunk).trim().split('\n')) answers.push(JSON.parse(line)); });
  const serving = serveStdioMcp(pagesOf({ session: {} }), { input, output });
  input.write('x'.repeat(1024 * 1024 + 1));
  input.write('tail of it\n' + JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }) + '\n');
  while (answers.length < 2) await new Promise(resolve => setTimeout(resolve, 5));
  input.end();
  await serving;
  assert.match(answers[0]?.error?.message ?? '', /exceeds 1 MiB/u);
  assert.equal(answers[1]?.id, 2);
});

test('calls at the same time share one opening of a page, and a failed one is tried again', async () => {
  const held = heldPages();
  let opened = 0, detached = 0;
  const opener = async () => { opened++; return { session: {}, detach: async () => { detached++; } } as never; };
  const [a, b] = await Promise.all([held.open('p', opener), held.open('p', opener)]);
  assert.equal(a, b);
  await assert.rejects(held.open('q', async () => { throw Error('offline'); }), /offline/u);
  await held.open('q', opener);
  assert.equal(opened, 2);
  await held.detach();
  assert.equal(detached, 2);
});

test('a message sent, then a wait: old turns and its own are not news, and none comes twice', async () => {
  const self = 'a'.repeat(64), human = 'b'.repeat(64), listeners = new Set<() => void>();
  const feed: FeedMessage[] = [{ author: human, fromHandle: 'alice', operationId: 'old-1', atMs: 1000, channel: 'chat', room: 'main', text: 'older history' }];
  const say = (author: string, operationId: string, text: string) => {
    feed.push({ author, fromHandle: author === self ? 'claude' : 'alice', operationId, atMs: Date.now(), channel: 'chat', room: 'main', text });
    for (const wake of [...listeners]) wake();
  };
  const session = {
    identity: { principalId: self }, refusedWrites: { list: async () => [], dismiss: async () => {} },
    extensions: { call: async (_method: string, [tool, args]: [string, { text: string }]) => {
      if (tool === 'agent_feed') return { value: { messages: [...feed], activity: [] } };
      say(self, 'mine', args.text);
      return { ok: true, operation: { operationId: 'mine' } };
    } },
    async *changes({ signal }: { signal?: AbortSignal }) {
      while (!signal?.aborted) {
        await new Promise<void>(resolve => { const wake = () => { listeners.delete(wake); resolve(); }; listeners.add(wake); signal?.addEventListener('abort', wake, { once: true }); });
        if (!signal?.aborted) yield { kind: 'change' };
      }
    },
  };
  type Heard = { status: string; after: string; messages: { text: string }[] };
  const ask = (name: string, args: Record<string, unknown>) => handleStdioMcpMessage(pagesOf({ session }), call(name, args));
  assert.equal(resultOf(await ask('change', { command: 'tendril chat send "Hello everyone!"' })).structuredContent.exitCode, 0);
  // Comes before the wait begins
  say(human, 'msg-2', 'install lodash please');
  const first = resultOf<Heard>(await ask('wait_for_messages', { timeoutSeconds: 5 }));
  assert.deepEqual([first.structuredContent.status, first.structuredContent.messages.map(({ text }) => text)], ['messages', ['install lodash please']]);
  assert.match(first.content[0]!.text, /tendril chat send/u);
  assert.equal(resultOf<Heard>(await ask('wait_for_messages', { timeoutSeconds: 0 })).structuredContent.status, 'timeout');
  // Asked again from an earlier place, it is there again
  const again = resultOf<Heard>(await ask('wait_for_messages', { timeoutSeconds: 0, after: `${human}:old-1` }));
  assert.deepEqual(again.structuredContent.messages.map(({ text }) => text), ['install lodash please']);
});

test('wait_for_messages answers with a message that arrives while it reads the feed', async () => {
  const human = 'b'.repeat(64);
  const feed: FeedMessage[] = [{ author: human, fromHandle: 'alice', operationId: 'old-1', atMs: 1000, channel: 'chat', room: 'main', text: 'older history' }];
  // A notice reaches only who is subscribed when it is sent
  const listeners = new Set<() => void>();
  let reads = 0;
  const session = {
    identity: { principalId: 'a'.repeat(64) },
    extensions: { call: async () => {
      const value = { messages: [...feed], activity: [] };
      if (++reads === 1) {
        feed.push({ author: human, fromHandle: 'alice', operationId: 'msg-2', atMs: 2000, channel: 'chat', room: 'main', text: 'while you read' });
        for (const wake of [...listeners]) wake();
      }
      return { value };
    } },
    async *changes({ signal }: { signal?: AbortSignal }) {
      let queued = 0, wake = () => {};
      const notice = () => { queued++; wake(); };
      const end = () => wake();
      listeners.add(notice);
      signal?.addEventListener('abort', end, { once: true });
      try {
        while (!signal?.aborted) {
          if (queued) { queued--; yield { kind: 'change' }; }
          else await new Promise<void>(resolve => { wake = resolve; });
        }
      } finally { listeners.delete(notice); }
    },
  };
  const waited = resultOf<{ status: string; messages: { text: string }[] }>(await handleStdioMcpMessage(pagesOf({ session }), call('wait_for_messages', { timeoutSeconds: 1 })));
  assert.equal(waited.structuredContent.status, 'messages');
  assert.deepEqual(waited.structuredContent.messages.map(m => m.text), ['while you read']);
});

test('a server of one page needs no page argument', async () => {
  const opened: string[] = [], { owned } = pageOf({ agent_feed: () => ({ value: { messages: [] } }) });
  const pages = pagesOf(owned, { only: 'notes', open: async page => { opened.push(page); return owned as never; } });
  const ask = (pagesHere: McpPages, args: Record<string, unknown>) => handleStdioMcpMessage(pagesHere, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { command: 'tendril chat read', ...args } } });
  assert.equal(resultOf(await ask(pages, {})).structuredContent.exitCode, 0);
  assert.deepEqual(opened, ['notes']);
  assert.match(resultOf(await ask(pagesOf(owned), {})).structuredContent.stderr, /Say which page/u);
});

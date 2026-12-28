import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PassThrough } from 'node:stream';
import { rmSync } from 'node:fs';
import { handleStdioMcpMessage, serveStdioMcp, type McpPages } from '../lib/mcp-stdio.ts';
import type { PageMessage } from '../lib/companion.ts';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

type FeedMessage = PageMessage & { channel: string };

const call = (name: string, args: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: { page: 'notes', ...args } },
});
const pagesOf = (owned: unknown): McpPages => ({
  list: async () => [{ slug: 'notes', id: 'aaaaaaaaaaaa' }],
  open: async (page: string) => { assert.equal(page, 'notes'); return owned; },
}) as unknown as McpPages;
const stored = (operationId: string) => ({
  opId: 'a'.repeat(64),
  operationId,
  stored: true,
  pending: 'materializer',
  materialized: null,
  finalized: false,
  excluded: false,
});
type McpResponse = Awaited<ReturnType<typeof handleStdioMcpMessage>>;
type McpToolResult<S = Record<string, unknown>> = { isError?: boolean; structuredContent: S; tools?: { name: string; inputSchema: { required?: string[] } }[] };
function mcpResult<S = Record<string, unknown>>(response: McpResponse): McpToolResult<S> {
  assert.ok(response && 'result' in response, `expected MCP result, got ${JSON.stringify(response)}`);
  return response.result as McpToolResult<S>;
}

const mcp = (owned: unknown, message: Parameters<typeof handleStdioMcpMessage>[1]) => handleStdioMcpMessage(pagesOf(owned), message);

test('invalid complete batches submit no commands, including malformed later entries', async () => {
  let calls = 0;
  const owned = { session: { command: async () => { calls++; } } };
  for (const commands of [null, {}, [null], [{ command: 'add', input: {}, operationId: 'first' }, null]]) {
    const result = await handleStdioMcpMessage(pagesOf(owned), call('call_application_commands_batch', { commands }));
    assert.equal(mcpResult(result).isError, true);
  }
  assert.equal(calls, 0);
});

test('batch materialization wait failures preserve durable work and never assert rejection', async () => {
  const state = stored('original');
  const owned = {
    session: {
      command: async () => ({ materialized: async () => { throw Error('response lost'); } }),
      operations: { get: async () => ({ inspect: () => state }) },
    },
  };
  const response = mcpResult<{ results: { operation: unknown; error: { code: string } }[] }>(await mcp(owned, call('call_application_commands_batch', {
    commands: [{ command: 'add', input: {}, operationId: 'original' }],
    wait: 'materialized',
  })));
  assert.deepEqual(response.structuredContent.results[0].operation, state);
  assert.equal(response.structuredContent.results[0].error.code, 'operation_uncertain');
});

test('a lost command admission response remains inspectable under its original long identity', async () => {
  const operationId = 'scope#' + 'x'.repeat(506);
  const state = stored(operationId);
  const response = mcpResult<{ operation: unknown; error: { code: string } }>(await mcp({
    session: {
      command: async () => { throw Error('admission reply lost'); },
      operations: { get: async (id: string) => { assert.equal(id, operationId); return { inspect: () => state }; } },
    },
  }, call('call_application_command', { command: 'add', input: {}, operationId })));
  assert.deepEqual(response.structuredContent.operation, state);
  assert.equal(response.structuredContent.error.code, 'operation_uncertain');
});

test('default command success acknowledges storage without network, materializer or finality waits', async () => {
  const state = stored('original');
  let waits = 0;
  const response = mcpResult<{ stored: boolean; materialized: unknown }>(await mcp({
    session: {
      command: async () => ({
        id: state.opId,
        operationId: 'original',
        inspect: () => state,
        materialized: async () => { waits++; throw Error('offline'); },
        finalized: async () => { waits++; throw Error('unsupported'); },
      }),
    },
  }, call('call_application_command', { command: 'add', input: {}, operationId: 'original' })));
  assert.equal(response.structuredContent.stored, true);
  assert.equal(response.structuredContent.materialized, null);
  assert.equal(waits, 0);
});

test('an unknown wait is refused before anything is submitted, naming the values', async () => {
  let calls = 0;
  const response = await mcp({ session: { command: async () => { calls++; } } }, call('call_application_command', { command: 'add', input: {}, operationId: 'original', wait: 'retained' }));
  assert.match(JSON.stringify(response), /wait must be stored, materialized or finalized/);
  assert.equal(calls, 0);
});

test('no-finality explicit waits report unsupported while preserving the stored operation', async () => {
  const state = stored('original');
  const response = mcpResult<{ error: { code: string }; operation: { stored: boolean } }>(await mcp({
    session: {
      operations: { get: async () => ({ inspect: () => state }) },
      command: async () => ({
        finalized: async () => { throw Object.assign(Error('No finality configured'), { code: 'FINALITY_UNSUPPORTED' }); },
      }),
    },
  }, call('call_application_command', { command: 'add', input: {}, operationId: 'original', wait: 'finalized' })));
  assert.equal(response.structuredContent.error.code, 'FINALITY_UNSUPPORTED');
  assert.equal(response.structuredContent.operation.stored, true);
});

test('stdio accepts cancellation while a tool awaits materialization without discarding stored work', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  let submitted!: () => void;
  const started = new Promise<void>((resolve) => { submitted = resolve; });
  output.on('data', (chunk) => { text += chunk; });
  const state = stored('original');
  const owned = {
    session: {
      command: async () => ({
        materialized: async ({ signal }: { signal: AbortSignal }) => {
          submitted();
          await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
        },
      }),
      operations: { get: async () => ({ inspect: () => state }) },
    },
  };
  const serving = serveStdioMcp(pagesOf(owned), { input, output });
  input.write(JSON.stringify(call('call_application_command', { command: 'add', input: {}, operationId: 'original', wait: 'materialized' })) + '\n');
  await started;
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }) + '\n');
  await new Promise((resolve) => output.once('data', resolve));
  input.end();
  await serving;
  const reply = JSON.parse(text.trim());
  assert.equal(reply.id, 1);
  assert.equal(reply.result.structuredContent.operation.stored, true);
});

test('stdio bounds individual input frames', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const serving = serveStdioMcp(pagesOf({ session: {} }), { input, output });
  input.end('x'.repeat(1024 * 1024 + 1));
  await assert.rejects(serving, /exceeds 1 MiB/);
});

test('page lifecycle tools list, search, archive, restore and pin without attaching a session', async () => {
  const calls: unknown[][] = [];
  const pages = {
    ...pagesOf({}),
    open: async () => { throw Error('lifecycle tools must not attach'); },
    search: async (filters: unknown) => { calls.push(['search', filters]); return { pages: [{ id: 'aaaaaaaaaaaa', lifecycle: 'archived' }], total: 1, next_cursor: null }; },
    lifecycle: async (action: string, page: string) => { calls.push([action, page]); return { id: 'aaaaaaaaaaaa', lifecycle: action === 'archive' ? 'archived' : 'active' }; },
  } as unknown as McpPages;
  const run = (name: string, args: Record<string, unknown>, id: number) =>
    handleStdioMcpMessage(pages, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(mcpResult<{ pages: { slug: string }[] }>(await run('list_pages', {}, 0)).structuredContent.pages[0].slug, 'notes');
  assert.equal(mcpResult<{ total: number }>(await run('list_pages', { state: 'archived', search: 'session' }, 1)).structuredContent.total, 1);
  assert.equal(mcpResult<{ lifecycle: string }>(await run('archive_page', { page: 'notes' }, 2)).structuredContent.lifecycle, 'archived');
  assert.equal(mcpResult<{ lifecycle: string }>(await run('restore_page', { page: 'notes' }, 3)).structuredContent.lifecycle, 'active');
  await run('pin_page', { page: 'notes', pinned: false }, 4);
  assert.deepEqual(calls, [['search', { state: 'archived', search: 'session' }], ['archive', 'notes'], ['restore', 'notes'], ['unpin', 'notes']]);
  assert.equal(mcpResult(await run('pin_page', { page: 'notes' }, 5)).isError, true);
});

test('a feedback report is forwarded, with its token, only to the workspace\'s own HTTPS service', async (t) => {
  const dir = ownedTempDir('tendril-feedback-forward-');
  const saved = {
    fetch: globalThis.fetch,
    url: process.env.TENDRIL_FEEDBACK_URL,
    token: process.env.TENDRIL_FEEDBACK_TOKEN,
    dir: process.env.TENDRILLER_FEEDBACK_DIR,
  };
  const restore = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  t.after(() => {
    globalThis.fetch = saved.fetch;
    restore('TENDRIL_FEEDBACK_URL', saved.url);
    restore('TENDRIL_FEEDBACK_TOKEN', saved.token);
    restore('TENDRILLER_FEEDBACK_DIR', saved.dir);
    rmSync(dir, { recursive: true, force: true });
  });
  const sent: [string, string | undefined][] = [];
  globalThis.fetch = async (url, init) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
    sent.push([String(url), auth]);
    return new Response('{}', { status: 200 });
  };
  process.env.TENDRILLER_FEEDBACK_DIR = dir;
  process.env.TENDRIL_FEEDBACK_TOKEN = 'secret-token';
  const report = async (forward: string, service: string | null = 'https://tendriller.dev') => {
    process.env.TENDRIL_FEEDBACK_URL = forward;
    const result = await handleStdioMcpMessage({ ...pagesOf({}), service }, call('report_feedback', { title: 'Slow search', description: 'The first page takes ten seconds.' }));
    return mcpResult<{ ok: boolean; forwarded: boolean; forwardRefused?: unknown; stored: string }>(result).structuredContent;
  };
  // Its own origin: forwarded with the token
  assert.equal((await report('https://tendriller.dev')).forwarded, true);
  assert.deepEqual(sent, [['https://tendriller.dev/api/feedback', 'Bearer secret-token']]);
  // Another host, plain HTTP, embedded credentials, a path: kept locally, never sent, and the answer says why
  for (const forward of ['https://evil.example', 'http://tendriller.dev', 'https://user:pw@tendriller.dev', 'https://tendriller.dev/x']) {
    const answer = await report(forward);
    assert.equal(answer.ok, true, forward);
    assert.equal(answer.forwarded, false, forward);
    assert.ok(answer.forwardRefused, forward);
    assert.ok(answer.stored.endsWith('reports.jsonl'), 'the report is still kept');
  }
  assert.equal(sent.length, 1, 'no request, and no token, went to any other origin');
  // A workspace with no service origin forwards nowhere
  assert.equal((await report('https://tendriller.dev', null)).forwarded, false);
  assert.equal(sent.length, 1);
});

test('page_access reads and sets who reads and writes without an invite', async () => {
  const calls: [string, unknown[]][] = [];
  const owned = {
    session: {
      extensions: {
        call: async (method: string, args: unknown[]) => {
          calls.push([method, args]);
          return {
            access: args[0] ?? 'private',
            openRole: args[0] === 'write' ? 'reader' : null,
            signedInRole: args[0] === 'write' ? 'reader' : 'writer',
            state: { ignored: true },
          };
        },
      },
    },
  };
  assert.deepEqual(mcpResult(await mcp(owned, call('page_access', {}))).structuredContent, { page: 'notes', access: 'private', openRole: null, signedInRole: 'writer' });
  assert.deepEqual(mcpResult(await mcp(owned, call('page_access', { access: 'write' }))).structuredContent, { page: 'notes', access: 'write', openRole: 'reader', signedInRole: 'reader' });
  assert.deepEqual(calls, [['admission.access', [null]], ['admission.access', ['write']]]);
});

test('page computer tools use the attached session and hide process input by default', async () => {
  const owned = {
    session: {
      async simulate({ updates }: { updates: unknown[] }) {
        assert.deepEqual(updates, [{
          topic: 'procs',
          command: 'deliver',
          input: { command: 'deliver', arguments: { pid: 'watch', data: 'ping' } },
        }]);
        return { outcomes: [{ outcome: 'accepted' }], states: { procs: { inbox: ['private'] } } };
      },
    },
  };
  const response = mcpResult<{ preview: boolean; accepted: boolean }>(await mcp(owned, call('page_proc_deliver', { pid: 'watch', data: 'ping' })));
  assert.equal(response.structuredContent.preview, true);
  assert.equal(response.structuredContent.accepted, true);
  assert.equal(JSON.stringify(response).includes('private'), false);
  const unsupported = mcpResult<{ code: string }>(await mcp(owned, call('page_proc_deliver', { pid: 'watch', data: 'ping', preview: false })));
  assert.equal(unsupported.structuredContent.code, 'invalid_arguments');
});

test('wait_for_messages and agent_message listenAfter hold the listen loop without replaying turns', async () => {
  const selfKey = 'a'.repeat(3904);
  const humanKey = 'b'.repeat(3904);
  const feedMessages: FeedMessage[] = [
    { author: humanKey, fromHandle: 'alice', operationId: 'old-1', atMs: 1000, channel: 'chat', room: 'main', text: 'older history' },
  ];
  const changeListeners = new Set<() => void>();
  const notifyChange = () => { for (const fn of [...changeListeners]) fn(); };

  const session = {
    identity: { publicKey: selfKey },
    async query(name: string) {
      assert.equal(name, 'agentFeed');
      return { value: { messages: [...feedMessages], activity: [] } };
    },
    async command(name: string, input: { channel: string; text: string }, { operationId }: { operationId: string }) {
      assert.equal(name, 'agentMessage');
      feedMessages.push({
        author: selfKey,
        fromHandle: 'claude',
        operationId,
        atMs: Date.now(),
        channel: input.channel,
        room: 'main',
        text: input.text,
      });
      notifyChange();
      const state = { ...stored(operationId), materialized: { outcome: 'accepted' } };
      return { id: state.opId, operationId, inspect: () => state, materialized: async () => state.materialized };
    },
    async *changes({ signal }: { signal?: AbortSignal }) {
      while (!signal?.aborted) {
        await new Promise<void>((resolve) => {
          const wake = () => { changeListeners.delete(wake); signal?.removeEventListener('abort', wake); resolve(); };
          changeListeners.add(wake);
          signal?.addEventListener('abort', wake, { once: true });
        });
        if (!signal?.aborted) yield { kind: 'change' };
      }
    },
  };
  const owned = { session };

  // 1. agent_message defaults listenAfter: true on chat turns (auto-generating operationId if omitted),
  //    skips older history & self messages, and wakes as soon as a human replies
  const replyPromise = mcp(owned, call('agent_message', { text: 'Hello everyone!', timeoutSeconds: 5 }));
  await new Promise((resolve) => setTimeout(resolve, 40));
  feedMessages.push({ author: humanKey, fromHandle: 'alice', operationId: 'msg-2', atMs: 2000, channel: 'chat', room: 'main', text: 'install lodash please' });
  notifyChange();

  const reply1 = mcpResult<{ listened: boolean; listen: { status: string; messages: { text: string }[] } }>(await replyPromise);
  assert.equal(reply1.isError, undefined);
  assert.equal(reply1.structuredContent.listened, true);
  assert.equal(reply1.structuredContent.listen.status, 'messages');
  assert.equal(reply1.structuredContent.listen.messages.length, 1);
  assert.equal(reply1.structuredContent.listen.messages[0].text, 'install lodash please');

  // 2. Consumed turns are never replayed on a subsequent wait_for_messages
  const idle = mcpResult<{ status: string; timedOut: boolean }>(await mcp(owned, call('wait_for_messages', { timeoutSeconds: 0 })));
  assert.equal(idle.structuredContent.status, 'timeout');
  assert.equal(idle.structuredContent.timedOut, true);

  // 3. Explicit listenAfter: false (for a quick ack before running tools) returns immediately with a continuation nudge
  const ack = mcpResult<{ listened: boolean }>(await mcp(owned, call('agent_message', { text: 'Installing lodash now...', listenAfter: false })));
  assert.equal(ack.structuredContent.listened, false);

  // 4. channel: "agents" and expectReply: false default to listenAfter: false
  const backchannel = mcpResult<{ listened: boolean }>(await mcp(owned, call('agent_message', { channel: 'agents', text: 'handoff note' })));
  assert.equal(backchannel.structuredContent.listened, false);
  const goodbye = mcpResult<{ listened: boolean }>(await mcp(owned, call('agent_message', { text: 'Goodbye!', expectReply: false })));
  assert.equal(goodbye.structuredContent.listened, false);
});

test('wait_for_messages answers with a message that arrives while it reads the feed', async () => {
  const human = 'b'.repeat(64);
  const feed: FeedMessage[] = [{ author: human, fromHandle: 'alice', operationId: 'old-1', atMs: 1000, channel: 'chat', room: 'main', text: 'older history' }];
  // A notice reaches only who is subscribed when it is sent
  const listeners = new Set<() => void>();
  let reads = 0;
  const session = {
    identity: { publicKey: 'a'.repeat(64) },
    async query() {
      const value = { messages: [...feed], activity: [] };
      if (++reads === 1) {
        feed.push({ author: human, fromHandle: 'alice', operationId: 'msg-2', atMs: 2000, channel: 'chat', room: 'main', text: 'while you read' });
        for (const wake of [...listeners]) wake();
      }
      return { value };
    },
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
  const waited = mcpResult<{ status: string; messages: { text: string }[] }>(await mcp({ session }, call('wait_for_messages', { timeoutSeconds: 1 })));
  assert.equal(waited.structuredContent.status, 'messages');
  assert.deepEqual(waited.structuredContent.messages.map(m => m.text), ['while you read']);
});

test('a server of one page needs no page argument and takes no other page', async () => {
  const opened: string[] = [];
  const pages = fake<McpPages>({
    only: 'notes',
    list: async () => [{ slug: 'notes', id: 'notes' }],
    open: async (page: string) => {
      opened.push(page);
      if (page !== 'notes') throw Object.assign(new Error('Unknown page'), { code: 'page_not_found' });
      return { session: { operations: { get: async () => null } } };
    },
  });
  const inspect = (args: Record<string, unknown>) => handleStdioMcpMessage(pages, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'inspect_application_operation', arguments: { operationId: 'x', ...args } },
  });
  assert.equal(mcpResult(await inspect({})).isError, undefined);
  assert.equal(mcpResult(await inspect({ page: 'other' })).isError, true);
  assert.deepEqual(opened, ['notes', 'other']);
  const result = mcpResult(await handleStdioMcpMessage(pages, { jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  assert.ok(result.tools);
  assert.deepEqual(result.tools.find((tool) => tool.name === 'inspect_application_operation')?.inputSchema.required, ['operationId']);
  // Namlu tools are omitted when pages.namlu is absent, and legacy combined/observation names are gone
  const names: string[] = result.tools.map((t) => t.name);
  for (const absent of ['namlu_sql', 'page_fs', 'page_notebook', 'page_env', 'page_observations', 'pages_list', 'app_discover', 'command_submit', 'state_query', 'operation_inspect']) {
    assert.equal(names.includes(absent), false, `expected ${absent} to be absent`);
  }
  for (const present of ['list_pages', 'describe_application', 'query_application', 'call_application_command', 'page_fs_read', 'page_fs_write', 'page_notebook_read', 'page_notebook_run', 'page_env_read', 'page_env_write']) {
    assert.equal(names.includes(present), true, `expected ${present} to be present`);
  }
  // A server of several pages still asks which
  const several = mcpResult<{ code: string }>(await handleStdioMcpMessage(pagesOf({}), {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'inspect_application_operation', arguments: { operationId: 'x' } },
  }));
  assert.equal(several.structuredContent.code, 'invalid_arguments');
});

test('a failed call says what it goes back to', async () => {
  const fault = new Error('OS_RUN_FAULT: This device could not finish this command.', { cause: new Error('FOLD_INTERRUPTED: host fault', { cause: new Error('disk full') }) });
  const refused = mcpResult(await mcp({ session: { operations: { get: async () => { throw Object.assign(fault, { code: 'OS_RUN_FAULT' }); } } } }, call('inspect_application_operation', { operationId: 'x' })));
  assert.equal(refused.isError, true);
  assert.deepEqual(refused.structuredContent, { code: 'OS_RUN_FAULT', message: fault.message, details: 'disk full' });
});

test('Chronolog 0.4.1 64-hex principal ids work across device_approve, device_remove, agent_message, and wait_for_messages', async () => {
  const { deviceSubjectOf, principalOfSubject } = await import('@chronolog/peer-session');
  const selfPk = 'a'.repeat(3904);
  const selfPid = principalOfSubject(deviceSubjectOf(selfPk));
  const otherPid = 'b'.repeat(64);
  const approved: unknown[][] = [];
  const removed: unknown[][] = [];
  const submitted: { cmd: string; input: { to?: string[]; inReplyTo?: { author?: string } }; opts: { operationId: string } }[] = [];
  const feedMessages = [{ author: selfPid, operationId: 'self-op-1', atMs: 1000, channel: 'chat', room: 'main', text: 'my own 64-hex message' }];
  const owned = {
    session: {
      identity: { publicKey: selfPk },
      query: async (q: string) => q === 'agentFeed' ? { messages: feedMessages, activity: [] } : null,
      subscribe: () => () => {},
      command: async (cmd: string, input: { to?: string[]; inReplyTo?: { author?: string } }, opts: { operationId: string }) => {
        submitted.push({ cmd, input, opts });
        return { id: 'c'.repeat(64), operationId: opts.operationId, inspect: () => stored(opts.operationId), materialized: async () => ({ outcome: 'accepted' }) };
      },
      extensions: {
        call: async (method: string, args: unknown[]) => {
          if (method === 'admission.approve') { approved.push(args); return { ok: true }; }
          if (method === 'admission.remove') { removed.push(args); return { ok: true }; }
          return { ok: true };
        },
      },
    },
  };
  const appRes = mcpResult(await mcp(owned, call('device_approve', { publicKey: otherPid, role: 'writer' })));
  assert.equal(appRes.isError, undefined);
  assert.equal(approved[0]?.[0], otherPid);

  const remRes = mcpResult(await mcp(owned, call('device_remove', { publicKey: otherPid })));
  assert.equal(remRes.isError, undefined);
  assert.equal(removed[0]?.[0], otherPid);

  const msgRes = mcpResult(await mcp(owned, call('agent_message', {
    text: 'replying to 64-hex principal',
    to: [otherPid],
    inReplyTo: { author: otherPid, operationId: 'prev-1' },
    listenAfter: false,
  })));
  assert.equal(msgRes.isError, undefined);
  assert.deepEqual(submitted[0]?.input?.to, [otherPid]);
  assert.equal(submitted[0]?.input?.inReplyTo?.author, otherPid);

  // Own 64-hex messages must never self-echo in wait_for_messages even when session.identity only holds 3904-hex publicKey.
  const waited = mcpResult<{ status: string; messages: unknown[] }>(await mcp(owned, call('wait_for_messages', { after: 'earlier:0', timeoutSeconds: 0 })));
  assert.equal(waited.structuredContent.status, 'timeout');
  assert.equal(waited.structuredContent.messages.length, 0);
});

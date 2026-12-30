import { expect, it } from 'vitest';
import { create, inDO, ownerHeaders, req } from './helpers';
import { openLogPage } from '../../session/log-page.ts';
import { agentRequestCommands } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import { setAccess } from '../../session/log-admission.ts';
import {
  MemoryBytesStore as LogMemoryStore,
  createBuiltinRuntime,
  sqliteProvider,
} from '@chronolog/peer-session/log-service';
import '../src/quickjs';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import { ANYONE, PAGE, defineApplication, defineQuery } from '@chronolog/peer-session';

const CHAT_REDUCER = `export default {
  reduce(state, tx) {
    const s = state && typeof state === 'object' ? state : { messages: [] };
    if (tx.payload?.command !== 'agentMessage') return { ok: false, code: 'UNKNOWN_COMMAND' };
    const args = tx.payload.arguments ?? {};
    const messages = [...(Array.isArray(s.messages) ? s.messages : []), {
      author: tx.author,
      operationId: tx.operationId || tx.factId,
      eventId: tx.factId,
      atMs: tx.authorTimeMs,
      channel: args.channel === 'agents' ? 'agents' : 'chat',
      room: 'main',
      ...(args.fromHandle ? { fromHandle: args.fromHandle } : {}),
      to: Array.isArray(args.to) ? args.to : [],
      text: String(args.text || ''),
    }];
    return { ok: true, state: { messages } };
  },
  query(state, request) {
    const q = request?.query;
    const s = state && typeof state === 'object' ? state : { messages: [] };
    if (q === 'agentFeed') return { messages: Array.isArray(s.messages) ? s.messages : [], activity: [] };
    throw new Error('UNKNOWN_QUERY');
  },
};`;

async function createChatPage({ openWrite = false, openRead = false } = {}) {
  const handle = await create();
  const headers = ownerHeaders(handle.page_url);
  const fetcher = (input: RequestInfo | URL, init: RequestInit = {}) => req(
    String(input instanceof Request ? input.url : input),
    { ...init, headers: { ...headers, ...Object.fromEntries(new Headers(init.headers)) } },
  );
  const builtins = createBuiltinRuntime({ providers: [sqliteProvider({ module: sqliteCasWasm })] });
  const owner = await openLogPage({
    base: handle.page_url,
    store: new LogMemoryStore(),
    imports: { 'app/chat': CHAT_REDUCER },
    topics: { 'agent/message': { module: 'app/chat', initialState: { messages: [] } } },
    definition: defineApplication({
      id: handle.application.id,
      version: '1',
      commands: {
        // The input Room Chat declares on every page that has it
        agentMessage: agentRequestCommands.agentMessage,
      },
      queries: {
        agentFeed: defineQuery({ description: 'Read Room Chat', input: { type: 'null' }, topic: 'agent/message', query: 'agentFeed' }),
      },
    }),
    privateLog: false,
    builtins,
    fetch: fetcher,
    syncIntervalMs: 0,
  });
  await owner.background;
  if (openWrite) {
    await setAccess(owner.app, 'write-anonymous');
    await owner.app.sync();
  } else if (openRead) {
    await setAccess(owner.app, 'read');
    await owner.app.sync();
  }
  await inDO(handle.id, t => {
    if (openRead || openWrite) t.db.set('open_readers', true);
    if (openWrite) t.db.set('open_writers', true);
  });
  await owner.app.close();
  return handle;
}

async function callPublicMcp(origin: string, body: Record<string, unknown>, { sessionId, originHeader }: { sessionId?: string; originHeader?: string } = {}) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  if (originHeader) headers.Origin = originHeader;
  const res = await req(`${origin}/_tendril/mcp`, { method: 'POST', anonymous: true, headers, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, sessionId: res.headers.get('Mcp-Session-Id'), body: text ? JSON.parse(text) : null };
}

it('strictly blocks /_tendril/mcp on private and read-only public pages, and refuses cross-origin browsers', async () => {
  const priv = await createChatPage({ openRead: false, openWrite: false });
  const privOrigin = new URL(priv.page_url).origin;
  const privRes = await callPublicMcp(privOrigin, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  expect([401, 403]).toContain(privRes.status);

  const readOnly = await createChatPage({ openRead: true, openWrite: false });
  const readOrigin = new URL(readOnly.page_url).origin;
  const roRes = await callPublicMcp(readOrigin, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  expect(roRes.status).toBe(403);

  const open = await createChatPage({ openRead: true, openWrite: true });
  const openOrigin = new URL(open.page_url).origin;
  const evil = await callPublicMcp(openOrigin, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { originHeader: 'https://evil.example' });
  expect(evil.status).toBe(403);
});

it('serves visitors of a page that anybody may change, with the commands of the account connector', async () => {
  const page = await createChatPage({ openRead: true, openWrite: true }), origin = new URL(page.page_url).origin;
  /** A visitor, by the session its first call begins: `call` answers a tool's result. */
  const visitor = async (query = '') => {
    let id = 0, session: string | null = null;
    const rpc = async (method: string, params: object = {}) => {
      const res = await req(`${origin}/_tendril/mcp${query}`, { method: 'POST', anonymous: true,
        headers: { 'Content-Type': 'application/json', ...(session ? { 'Mcp-Session-Id': session } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
      session = res.headers.get('Mcp-Session-Id');
      return (await res.json<{ result: any }>()).result;
    };
    const { instructions } = await rpc('initialize');
    const call = (name: string, args: object = {}) => rpc('tools/call', { name, arguments: args });
    return { rpc, call, instructions, session: () => session!, line: async (tool: string, command: string, more: object = {}) => (await call(tool, { command, ...more })).structuredContent };
  };
  const ada = await visitor();
  expect(ada.instructions).toContain('tendril chat status');
  expect(((await ada.rpc('tools/list')).tools as { name: string }[]).map(({ name }) => name)).toEqual(['read', 'change', 'wait_for_messages']);

  // What there is for a visitor: no account, nothing that manages the page, and no package of everybody's
  const { stdout: help } = await ada.line('read', 'tendril help');
  for (const there of ['tendril page show', 'tendril chat send', 'tendril data run', 'tendril os desktop', 'tendril source read', 'tendril file write']) expect(help).toContain(there);
  for (const not of ['tendril account', 'tendril page publish', 'tendril os env', 'tendril os install', 'tendril os take-back']) expect(help).not.toContain(not);
  expect(await ada.line('read', 'tendril page show')).toMatchObject({ exitCode: 0 });
  expect(await ada.line('read', 'tendril chat send hello')).toMatchObject({ exitCode: 2, stderr: expect.stringContaining('change tool') });
  expect(await ada.line('change', 'tendril source branch delete main')).toMatchObject({ exitCode: 2, stderr: expect.stringContaining('manage') });
  expect(await ada.line('change', 'uname -s')).toMatchObject({ exitCode: 126 });

  // It is the same guest from one call to the next, under the name it gave
  const said = JSON.parse((await ada.line('change', 'tendril chat status --label "Claude Code" --phase listening --summary "Ready to help"')).stdout);
  expect(said).toMatchObject({ announced: true, label: 'Claude Code' });

  // An answer that comes before the wait begins is heard as well as one during it, and each once
  const sent = JSON.parse((await ada.line('change', "tendril chat send 'What should we build?'")).stdout);
  expect(sent).toMatchObject({ author: said.publicKey, materialized: { outcome: 'accepted' } });
  const bob = await visitor();
  expect(await bob.line('change', 'tendril chat send -', { stdin: 'A sundial' })).toMatchObject({ exitCode: 0 });
  const texts = (heard: any): string[] => heard.structuredContent.messages.map((message: { text: string }) => message.text);
  expect(texts(await ada.call('wait_for_messages', { timeoutSeconds: 5 }))).toEqual(['A sundial']);
  const listening = ada.call('wait_for_messages', { timeoutSeconds: 10 });
  await new Promise(resolve => setTimeout(resolve, 150));
  await bob.line('change', "tendril chat send 'Of brass'");
  expect(texts(await listening)).toEqual(['Of brass']);
  const idle = await ada.call('wait_for_messages', { timeoutSeconds: 1 });
  expect(idle.structuredContent).toMatchObject({ timedOut: true, messages: [] });
  expect(idle.content[0].text).toContain('wait_for_messages');
  expect((await ada.line('read', 'tendril chat read')).stdout).toContain('Of brass');

  // At the chat's own address nothing else can be changed
  const cleo = await visitor('?scope=chat');
  expect((await cleo.line('read', 'tendril help')).stdout).not.toContain('tendril os tool');
  expect(await cleo.line('change', "tendril chat send 'Hello'")).toMatchObject({ exitCode: 0 });
  expect(await cleo.line('change', 'tendril data run agentMessage {}')).toMatchObject({ exitCode: 2, stderr: expect.stringContaining('not available') });
  expect(await cleo.line('change', 'tendril os tool tools/a run')).toMatchObject({ exitCode: 2, stderr: expect.stringContaining('not available') });
  expect((await cleo.call('page_fs_write')).isError).toBe(true);

  const gone = await req(`${origin}/_tendril/mcp`, { method: 'DELETE', anonymous: true, headers: { 'Mcp-Session-Id': ada.session() } });
  expect(gone.status).toBe(204);
});

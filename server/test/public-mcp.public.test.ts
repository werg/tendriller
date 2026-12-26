import { expect, it } from 'vitest';
import { create, inDO, ownerHeaders, req } from './helpers';
import { openLogPage } from '../../session/log-page.mjs';
import { agentRequestCommands } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import { setAccess } from '../../session/log-admission.mjs';
import {
  MemoryBytesStore as LogMemoryStore,
  createBuiltinRuntime,
  sqliteProvider,
} from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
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
    sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm, builtins }),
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

it('serves zero-install page-scoped anonymous MCP on write-anonymous pages with presence, Room Chat, and listenAfter loop', async () => {
  const page = await createChatPage({ openRead: true, openWrite: true });
  const origin = new URL(page.page_url).origin;

  // 1. Initialize without any account, OAuth, or local binary
  const init = await callPublicMcp(origin, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  expect(init.status, JSON.stringify(init.body)).toBe(200);
  expect(init.sessionId).toBeTruthy();
  const sid1 = init.sessionId!;

  // 2. Tool list exposes guest sandbox + chat + listen tools and ZERO admin tools
  const listed = await callPublicMcp(origin, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { sessionId: sid1 });
  const names = (listed.body.result.tools as Array<{ name: string }>).map(t => t.name);
  for (const expected of ['announce_presence', 'agent_feed', 'agent_message', 'wait_for_messages', 'desktop_snapshot', 'page_fs_read', 'page_fs_write', 'page_notebook_read', 'page_notebook_run']) {
    expect(names).toContain(expected);
  }
  // A server runs none of a page's programs: such a tool is not offered, and a call says what does run it
  expect(names).not.toContain('page_os_exec');
  const command = await callPublicMcp(origin, { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'page_os_exec', arguments: { cmd: 'uname -s' } } }, { sessionId: sid1 });
  expect(command.body.result).toMatchObject({ isError: true, structuredContent: { code: 'needs_own_device' } });
  expect(command.body.result.structuredContent.message).toContain('tendril mcp-stdio --url');
  for (const forbidden of ['page_fs', 'page_notebook', 'page_env', 'page_env_read', 'page_env_write', 'desktop_install_app', 'page_devices', 'account_action', 'device_remove']) {
    expect(names).not.toContain(forbidden);
  }

  // 3. Announce presence
  const pres = await callPublicMcp(origin, {
    jsonrpc: '2.0', id: 3, method: 'tools/call',
    params: { name: 'announce_presence', arguments: { label: 'Claude Code', phase: 'listening', summary: 'Ready to help' } },
  }, { sessionId: sid1 });
  expect(pres.body.result.isError).toBe(false);
  expect(pres.body.result.structuredContent).toMatchObject({ announced: true, label: 'Claude Code' });

  // 4. Post a quick ack with listenAfter: false -> returns immediately with continuation reminder
  const ack = await callPublicMcp(origin, {
    jsonrpc: '2.0', id: 4, method: 'tools/call',
    params: { name: 'agent_message', arguments: { text: 'Checking files...', listenAfter: false } },
  }, { sessionId: sid1 });
  expect(ack.body.result.isError).toBe(false);
  expect(ack.body.result.structuredContent.listened).toBe(false);
  expect(ack.body.result.content[0].text).toContain('listenAfter: false');

  // 5. Post a reply with default listenAfter: true -> blocks and wakes when a second guest posts in Room Chat
  const init2 = await callPublicMcp(origin, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const sid2 = init2.sessionId!;

  const listeningReply = callPublicMcp(origin, {
    jsonrpc: '2.0', id: 5, method: 'tools/call',
    params: { name: 'agent_message', arguments: { text: 'Hello everyone! What should we build?', timeoutSeconds: 5 } },
  }, { sessionId: sid1 });

  await new Promise(resolve => setTimeout(resolve, 120));
  const guestPost = await callPublicMcp(origin, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'agent_message', arguments: { text: 'can you install lodash?', fromHandle: 'visitor', listenAfter: false } },
  }, { sessionId: sid2 });
  expect(guestPost.body.result.isError, JSON.stringify(guestPost.body)).toBe(false);
  expect(guestPost.body.result.structuredContent.materialized, JSON.stringify(guestPost.body.result.structuredContent)).toMatchObject({ outcome: 'accepted' });

  const got = await listeningReply;
  expect(got.body.result.isError).toBe(false);
  expect(got.body.result.structuredContent.listened).toBe(true);
  expect(got.body.result.structuredContent.listen.status, JSON.stringify(got.body.result.structuredContent.listen)).toBe('messages');
  expect(got.body.result.structuredContent.listen.messages.some((m: { text: string }) => m.text === 'can you install lodash?')).toBe(true);
  expect(got.body.result.content[0].text).toContain('Then listened (listenAfter)');
  expect(got.body.result.content[0].text).toContain('can you install lodash?');

  // 6. Idle timeout nudge on wait_for_messages(timeoutSeconds: 0)
  const idle = await callPublicMcp(origin, {
    jsonrpc: '2.0', id: 6, method: 'tools/call',
    params: { name: 'wait_for_messages', arguments: { timeoutSeconds: 0 } },
  }, { sessionId: sid1 });
  expect(idle.body.result.isError).toBe(false);
  expect(idle.body.result.structuredContent.timedOut).toBe(true);
  expect(idle.body.result.content[0].text).toContain('wait_for_messages');
  expect(idle.body.result.content[0].text).toContain('keep listening');

  // The Worker holds a wait: it lasts its time, and none of the page's internals reach the guest
  const held = await callPublicMcp(origin, {
    jsonrpc: '2.0', id: 61, method: 'tools/call',
    params: { name: 'wait_for_messages', arguments: { after: idle.body.result.structuredContent.after, timeoutSeconds: 1 } },
  }, { sessionId: sid1 });
  expect(held.body).toMatchObject({ jsonrpc: '2.0', id: 61, result: { isError: false, structuredContent: { status: 'timeout', timedOut: true, ownerWrote: false } } });
  expect(held.body.result.structuredContent.elapsedSeconds).toBeGreaterThanOrEqual(1);
  expect(held.body.result.content[0].text).toContain('keep listening');

  // 7. Guest identity & label are deterministic and persist for the same Mcp-Session-Id
  const desc1 = await callPublicMcp(origin, {
    jsonrpc: '2.0', id: 7, method: 'tools/call',
    params: { name: 'describe_application', arguments: {} },
  }, { sessionId: sid1 });
  expect(desc1.body.result.structuredContent.guestPublicKey).toBe(pres.body.result.structuredContent.publicKey);
  expect(desc1.body.result.structuredContent.label).toBe('Claude Code');

  // 8. Chat-only scope (?scope=chat) exposes chat/presence/snapshot and blocks file/shell write tools
  const chatList = await req(`${origin}/_tendril/mcp?scope=chat`, {
    method: 'POST',
    anonymous: true,
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid1 },
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/list', params: {} }),
  });
  const chatTools = ((await chatList.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map(t => t.name);
  expect(chatTools).toContain('announce_presence');
  expect(chatTools).toContain('agent_message');
  expect(chatTools).toContain('wait_for_messages');
  expect(chatTools).toContain('desktop_snapshot');
  expect(chatTools).not.toContain('page_os_exec');
  expect(chatTools).not.toContain('page_fs_read');
  expect(chatTools).not.toContain('page_fs_write');

  const blockedExec = await req(`${origin}/_tendril/mcp?scope=chat`, {
    method: 'POST',
    anonymous: true,
    headers: { 'Content-Type': 'application/json', 'Mcp-Session-Id': sid1 },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'page_os_exec', arguments: { cmd: 'ls' } } }),
  });
  expect(((await blockedExec.json()) as { result: { isError: boolean } }).result.isError).toBe(true);

  // 9. DELETE cleanly withdraws presence and drops the guest session
  const del = await req(`${origin}/_tendril/mcp`, {
    method: 'DELETE',
    anonymous: true,
    headers: { 'Mcp-Session-Id': sid1 },
  });
  expect(del.status).toBe(204);
});

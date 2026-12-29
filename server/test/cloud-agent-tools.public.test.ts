// The tools a Cloud Agent is given do what they say: the same names and arguments as every other
// agent of a server has, run in the page's Durable Object.
import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';
import quickJsWasm from '@chronolog/peer-session/quickjs.wasm';
import { defineApplication, defineQuery } from '@chronolog/peer-session';
import { createLogIdentity, MemoryBytesStore, type LogApplicationSession } from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { PROGRAM_TOOLS } from '../../contract/page-mcp.ts';
import { agentRequestCommands } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import { setAccess } from '../../session/log-admission.ts';
import { openLogPage } from '../../session/log-page.ts';
import { createTendrillerExtension, invokeTendrilCloudTool, type CloudAgentToolContext } from '../src/cloud-agents/extension';
import { hostedCallError } from '../src/mcp-programs';
import { create, ownerHeaders, req } from './helpers';

const CHAT = `export default {
  reduce(state, tx) { return { ok: true, state: { texts: [...state.texts, tx.payload.arguments.text] } }; },
  query(state) { return state.texts; },
};`;
const DRIVE = `const files = { '/shared/a.txt': 'aGVsbG8=' };
export default {
  reduce(state, tx) { return tx.payload.arguments.path === '/shared/locked.txt' ? { ok: false, code: 'vfs:admin_only' } : { ok: true, state }; },
  query(state, { query, arguments: { path } }) {
    if (!files[path]) return null;
    if (query === 'stat') return { kind: 'file', size: 5, version: 7 };
    if (query === 'readRange') return { base64: files[path] };
    throw new Error('UNKNOWN_QUERY');
  },
};`;

const hex = (bytes: Uint8Array) => [...bytes].map(b => b.toString(16).padStart(2, '0')).join('');

/** An open page with a chat and a drive, and the agent's tools as its model calls them. */
async function agentOnPage() {
  const page = await create();
  const headers = ownerHeaders(page.page_url);
  const owner = await openLogPage({
    base: page.page_url,
    store: new MemoryBytesStore(),
    imports: { 'app/chat': CHAT, 'app/drive': DRIVE },
    topics: { 'agent/message': { module: 'app/chat', initialState: { texts: [] } }, vfs: { module: 'app/drive', initialState: {} } },
    definition: defineApplication({
      id: page.application.id,
      version: '1',
      commands: { agentMessage: agentRequestCommands.agentMessage },
      queries: { texts: defineQuery({ description: 'What was said', input: { type: 'null' }, topic: 'agent/message', query: 'texts' }) },
    }),
    privateLog: false,
    sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }),
    fetch: (input: RequestInfo | URL, init: RequestInit = {}) => req(String(input instanceof Request ? input.url : input),
      { ...init, headers: { ...headers, ...Object.fromEntries(new Headers(init.headers)) } }),
    syncIntervalMs: 0,
  });
  await owner.background;
  await setAccess(owner.app, 'write-anonymous');
  await owner.app.sync();
  await owner.app.close();

  const signingSeed = crypto.getRandomValues(new Uint8Array(32)), wrapSeed = crypto.getRandomValues(new Uint8Array(64));
  const signingSeedHex = hex(signingSeed), wrapSeedHex = hex(wrapSeed);
  const ctx: CloudAgentToolContext = {
    env, agentId: crypto.randomUUID(), accountId: null, handle: 'pilot', bio: '', publicKey: createLogIdentity({ signingSeed, wrapSeed }).publicKeyHex,
    signingSeedHex, wrapSeedHex, watchdogMs: 2_000, activePageId: page.id, room: 'main',
    attachments: [{ pageId: page.id, pageName: 'Page', capabilities: { read: true, write: true, os: true, source: true, desktop: true, publish: false, createPages: false } }],
  };
  const tools = createTendrillerExtension(ctx).tools ?? [];
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = tools.find(item => item.name === name)!;
    const result = await tool.execute(args as never, {} as never, {} as never) as { isError?: boolean; output: { text: string }[] };
    return { isError: result.isError, text: result.output[0]!.text };
  };
  return { ctx, page, tools, call };
}

it('a Cloud Agent reads a file of the page and speaks only to agents the page has', { timeout: 60_000 }, async () => {
  const { call } = await agentOnPage();
  const read = await call('page_fs_read', { path: '/shared/a.txt' });
  expect(read.isError, read.text).toBe(false);
  expect(JSON.parse(read.text)).toMatchObject({ op: 'read', path: '/shared/a.txt', version: 7, content: 'hello' });
  expect(await call('page_fs_read', { path: '/shared/none.txt' })).toMatchObject({ isError: true, text: expect.stringContaining('File not found') });

  expect(await call('agent_message', { text: 'hi', to: ['@nobody'] })).toEqual({ isError: true, text: 'No agent @nobody on this page.' });
  const said = await call('agent_message', { text: 'hello all', to: ['*'] });
  expect(said.isError, said.text).toBe(false);
  expect(JSON.parse((await call('query_application', { query: 'texts', input: null })).text)).toMatchObject({ value: ['hello all'] });
});

it('a call that fails names its reason, whichever code it carries', { timeout: 60_000 }, async () => {
  const { ctx, page } = await agentOnPage();
  const call = (name: string, args: Record<string, unknown>) => invokeTendrilCloudTool(ctx, page.id, name, args);
  await expect(call('page_fs_write', { op: 'write', path: '/mnt/shared/locked.txt', content: 'x' })).rejects.toMatchObject({ status: 409, code: 'vfs:admin_only' });
  await expect(call('page_notebook_run', { pid: 'nb1', source: 'print(1)' })).rejects.toMatchObject({ message: expect.stringContaining('UNKNOWN_TOPIC:procs') });
});

it('a write that is on the log, though its result is not known here, is not said to have changed nothing', () => {
  const app = { session: { interruptedFolds: new Map([['/', { message: 'CompileError: Wasm code generation disallowed by embedder' }]]) } } as unknown as LogApplicationSession;
  const stop = (sent: boolean) => hostedCallError(app, Object.assign(new Error('The page stopped.'), { code: 'FOLD_STOPPED', sent }));
  expect(stop(true)).toMatchObject({ code: 'needs_own_device', message: expect.stringMatching(/^This change is saved, so do not send it again\./u) });
  expect(stop(false)).toMatchObject({ code: 'needs_own_device', message: expect.stringMatching(/^Nothing was changed\./u) });
});

it('a Cloud Agent is offered no tool that runs a program of the page, and a call says what does', { timeout: 60_000 }, async () => {
  const { ctx, page, tools } = await agentOnPage();
  const names = tools.map(tool => tool.name);
  expect(names).toEqual(expect.arrayContaining(['page_fs_read', 'page_fs_write', 'page_notebook_run', 'page_env_write', 'source_commit']));
  expect(names.filter(name => PROGRAM_TOOLS.has(name))).toEqual([]);
  await expect(invokeTendrilCloudTool(ctx, page.id, 'page_os_exec', { cmd: 'uname' })).rejects.toMatchObject({ status: 409, code: 'needs_own_device' });
});

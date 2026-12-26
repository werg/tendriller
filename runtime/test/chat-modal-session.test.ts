import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';
import { defineApplication } from '@chronolog/peer-session';
import { createApplicationBackend } from '@chronolog/peer-session/browser';
import { pageClient, pageLogHost } from '../../scripts/test/page-log-fixture.ts';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.ts';
import { agentRequestCommands, agentRequestQueries } from '../../docs/tutorial/shared/helpers/agent-requests.ts';
import { fake } from '../../scripts/test/helpers/fake.ts';

// The modal and the chat store in one bundle, as the runtime ships them (the store's view writer is
// module-private)
const built = await build({
  stdin: {
    contents: "export { createChatModal } from './utility/chat-modal.ts'; export { createChatStore } from './chat.ts';",
    resolveDir: new URL('../src', import.meta.url).pathname,
    loader: 'ts',
  },
  bundle: true,
  format: 'iife',
  globalName: 'ChatModal',
  platform: 'browser',
  write: false,
});

const flush = async (ticks = 12): Promise<void> => {
  for (let i = 0; i < ticks; i++) await new Promise(r => setImmediate(r));
};

interface FakeNode {
  textContent: string;
  parentNode: FakeElement | null;
  remove(): void;
  tagName?: string;
  className?: string;
  findAll?: (predicate: (el: FakeElement) => boolean, out?: FakeElement[]) => FakeElement[];
}

interface FakeEvent {
  type?: string;
  target?: FakeElement;
  key?: string;
  preventDefault?: () => void;
  stopPropagation?: () => void;
}
type FakeEventListener = (event: FakeEvent) => void;
type FakeStyle = { setProperty(key: string, value: string): void } & Record<string, string | ((key: string, value: string) => void)>;

class FakeElement {
  tagName: string;
  children: Array<FakeElement | FakeNode | string> = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  listeners = new Map<string, Set<FakeEventListener>>();
  style: FakeStyle = { setProperty(k: string, v: string) { this[k] = v; } };
  className = '';
  hidden = false;
  disabled = false;
  value = '';
  placeholder = '';
  href = '';
  tabIndex = 0;
  scrollHeight = 42;
  scrollTop = 0;
  clientHeight = 42;
  parentNode: FakeElement | null = null;
  private _text = '';

  constructor(tag: string) {
    this.tagName = String(tag).toUpperCase();
  }
  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map(c => typeof c === 'string' ? c : c.textContent).join('');
  }
  set textContent(v: string) {
    this._text = String(v ?? '');
    this.children = [];
  }
  append(...nodes: Array<FakeElement | FakeNode | string>): void {
    for (const n of nodes) {
      if (n && typeof n === 'object') n.parentNode = this;
      this.children.push(n);
    }
  }
  remove(): void {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  removeChild(child: FakeElement | FakeNode | string): void {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      if (child && typeof child === 'object') child.parentNode = null;
    }
  }
  get firstChild(): FakeElement | FakeNode | string | null { return this.children[0] ?? null; }
  setAttribute(k: string, v: string): void {
    this.attributes.set(k, String(v));
    if (k.startsWith('data-')) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      this.dataset[camel] = String(v);
    }
  }
  getAttribute(k: string): string | null { return this.attributes.get(k) ?? null; }
  addEventListener(type: string, fn: FakeEventListener): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: FakeEventListener): void { this.listeners.get(type)?.delete(fn); }
  dispatch(type: string, event: FakeEvent = {}): void {
    const e: FakeEvent = { type, target: this, preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  focus(): void {}
  setSelectionRange(): void {}
  getRootNode() { return { activeElement: null }; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  contains(node: unknown): boolean { return node === this || this.children.some(c => c instanceof FakeElement && c.contains(node)); }
  closest() { return null; }
  scrollIntoView(): void {}
  replaceChildren(...nodes: Array<FakeElement | FakeNode | string>): void { this.children = []; this._text = ''; this.append(...nodes); }
  prepend(...nodes: Array<FakeElement | FakeNode | string>): void { for (const n of nodes) if (n && typeof n === 'object') n.parentNode = this; this.children.unshift(...nodes); }
  get classList() {
    const el = this;
    return {
      add: (...c: string[]) => { el.className = [...new Set([...el.className.split(' ').filter(Boolean), ...c])].join(' '); },
      remove: (...c: string[]) => { el.className = el.className.split(' ').filter(x => !c.includes(x)).join(' '); },
      toggle: (c: string, on?: boolean) => {
        const has = el.className.split(' ').includes(c);
        const want = on ?? !has;
        if (want && !has) el.className = `${el.className} ${c}`.trim();
        if (!want && has) el.className = el.className.split(' ').filter(x => x !== c).join(' ');
        return want;
      },
      contains: (c: string) => el.className.split(' ').includes(c),
    };
  }
  findAll(predicate: (el: FakeElement) => boolean, out: FakeElement[] = []): FakeElement[] {
    if (predicate(this)) out.push(this);
    for (const c of this.children) {
      if (c instanceof FakeElement) c.findAll(predicate, out);
    }
    return out;
  }
}

function createFakeDom() {
  const document = {
    visibilityState: 'visible',
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    createTextNode: (text: string): FakeNode => ({
      textContent: String(text),
      parentNode: null,
      remove() { if (this.parentNode) this.parentNode.removeChild(this); },
    }),
    addEventListener() {},
    removeEventListener() {},
  };
  return { document, FakeElement };
}

interface ChatModalController {
  body: FakeElement;
  headerSub: FakeElement;
  headerExtra: FakeElement;
  onOpen(): void;
  dispose(): void;
  getDockState(): { presenceStatus: string; assistantUnavailable?: boolean; hideTalkPill?: boolean; chatTitle?: string };
  toggleDockVoice(): void;
}

interface ChatRosterAgent {
  id: string;
  handle: string;
  bio?: string;
  public_key: string;
  kind?: string;
  is_primary?: boolean;
}
interface ChatRosterLiveEntry {
  state: string;
  route?: string;
  routeReachable?: boolean;
}
interface ChatRoster {
  primary_agent_id?: string | null;
  agents?: ChatRosterAgent[];
  people?: unknown[];
  live?: Record<string, ChatRosterLiveEntry>;
  viewer?: { role: string; handle: string };
}
interface ChatConfigureNotice {
  message: string;
  actionLabel?: string;
  actionUrl?: string;
  disableComposer?: boolean;
}
interface ChatConfigureOptions {
  title?: string;
  notice?: ChatConfigureNotice | null;
  resolveAuthor?: (key: string, info: { self: boolean }) => string;
}
interface ChatStoreApi {
  configure(config: ChatConfigureOptions): () => void;
}
interface ChatModalApi {
  identity: { page: string; base: string };
  assetUrl: (path: string) => string;
  application: unknown;
  agents: {
    snapshot: () => ChatRoster;
    refresh: () => Promise<ChatRoster>;
    setPrimary: (id: string) => Promise<ChatRoster>;
    onChange: (fn: (roster: ChatRoster) => void) => () => void;
  };
  chat: ChatStoreApi | null;
  local?: { signInUrl?: string };
  signals: { available: boolean };
  errors?: { report: (error: unknown, context: unknown) => void };
}
interface ChatModalOptions {
  onDockStateChange: (state: unknown) => void;
  onOpenAgentsModal: () => void;
  onOpenVoiceModal: () => void;
  onRequestOpen: () => void;
}
interface ChatModalBundle {
  createChatStore(opts: { id: string }): { api: ChatStoreApi };
  createChatModal(api: ChatModalApi, opts: ChatModalOptions): ChatModalController;
}

interface MountOptions {
  backend?: unknown;
  application?: unknown;
  roster?: ChatRoster;
  configure?: ChatConfigureOptions | null;
  local?: { signInUrl?: string } | null;
  sessionStorageMap?: Map<string, string>;
  diagnostics?: { report: (error: unknown, context: unknown) => void };
}

function mountModal({ backend, application = null, roster, configure = null, local = null, sessionStorageMap = new Map(), diagnostics }: MountOptions) {
  const { document } = createFakeDom();
  const localMap = new Map<string, string>();
  const agentListeners = new Set<(r: ChatRoster) => void>();
  let currentRoster: ChatRoster = {
    primary_agent_id: null,
    agents: [],
    live: {},
    viewer: { role: 'owner', handle: 'owner' },
    ...roster,
  };
  const dockStates: unknown[] = [];
  let openedCount = 0;

  const api: ChatModalApi = {
    identity: { page: 'page-v2-test', base: '/p/' },
    assetUrl: (p: string) => `https://test.example/runtime/${p}`,
    application: application ?? { available: true, backend },
    agents: {
      snapshot: () => currentRoster,
      refresh: async () => currentRoster,
      setPrimary: async (id: string) => { currentRoster = { ...currentRoster, primary_agent_id: id }; return currentRoster; },
      onChange: (fn: (r: ChatRoster) => void) => { agentListeners.add(fn); return () => agentListeners.delete(fn); },
    },
    chat: null,
    ...(local ? { local } : {}),
    signals: { available: false },
    errors: diagnostics,
  };

  const context: { [key: string]: unknown; ChatModal?: ChatModalBundle } = {
    document,
    window: { addEventListener() {}, removeEventListener() {}, speechSynthesis: null },
    navigator: { language: 'en-US' },
    sessionStorage: {
      getItem: (k: string) => sessionStorageMap.get(k) ?? null,
      setItem: (k: string, v: string) => sessionStorageMap.set(k, String(v)),
      removeItem: (k: string) => sessionStorageMap.delete(k),
    },
    localStorage: {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => localMap.set(k, String(v)),
      removeItem: (k: string) => localMap.delete(k),
    },
    crypto, AbortController, setTimeout, clearTimeout, URL, Date, atob, TextEncoder, TextDecoder, Promise, Map, Set,
    fetch: async () => new Response(null, { status: 204 }),
  };
  runInNewContext(built.outputFiles[0].text, context);
  const ChatModal = context.ChatModal!;
  const chat = ChatModal.createChatStore({ id: 'page-v2-test' }).api;
  api.chat = chat;
  if (configure) chat.configure(configure);
  const controller = ChatModal.createChatModal(api, {
    onDockStateChange: (st: unknown) => dockStates.push(st),
    onOpenAgentsModal() {},
    onOpenVoiceModal() {},
    onRequestOpen() { openedCount++; },
  });
  const textarea = controller.body.findAll(el => el.tagName === 'TEXTAREA')[0];
  const sendBtn = controller.body.findAll(el => el.className === 'send-btn')[0];
  const statusStrip = controller.body.findAll(el => el.className.startsWith('chat-status'))[0];
  const pageSendNotice = controller.body.findAll(el => el.getAttribute('data-chat-page-access') === 'true')[0];
  const feed = controller.body.findAll(el => el.className === 'chat-feed')[0];
  const updateRoster = (next: Partial<ChatRoster>) => {
    currentRoster = { ...currentRoster, ...next };
    for (const fn of agentListeners) fn(currentRoster);
  };
  return { chat, controller, textarea, sendBtn, statusStrip, pageSendNotice, feed, dockStates, sessionStorageMap, updateRoster, get openedCount() { return openedCount; } };
}

/** A public page log with the agent pipe on `topic`, and the owner's page session on it. */
async function openChatPage(t: TestContext, definition: ReturnType<typeof defineApplication>, topic = 'agent/message') {
  const host = pageLogHost();
  t.after(() => host.close());
  const { imports, topics } = agentPipe({ topic });
  const open = async (account: string) => pageClient(await host.open({ account, imports, topics, definition, privateLog: false }), definition);
  const session = await open('acct:owner');
  return { host, session, identity: session.identity, open };
}

const mountedBackend = (session: { command: (name: string, input: unknown, opts?: unknown) => unknown } & Parameters<typeof createApplicationBackend>[0]) => ({
  ...createApplicationBackend(session),
  command: (name: string, input: unknown, opts?: unknown) =>
    session.command(name, JSON.parse(JSON.stringify(input)), opts ? JSON.parse(JSON.stringify(opts)) : undefined),
});

const noticeOf = (mounted: ReturnType<typeof mountModal>) =>
  mounted.controller.body.findAll(el => el.getAttribute?.('data-assistant-unavailable') === 'true')[0];

interface FeedValue {
  messages: Array<{ author: string; operationId: string; text: string }>;
}

test('built-in chat routes through the page log agentMessage command, reads replies, and distinguishes saved/seen/answered', async t => {
  const definition = defineApplication({
    id: 'chat-standard',
    version: '1',
    commands: { ...agentRequestCommands },
    queries: { ...agentRequestQueries },
  });
  const { host, session, open } = await openChatPage(t, definition);
  const agentSession = await open('agent:atlas');
  const agentIdentity = agentSession.identity;
  const mounted = mountModal({
    backend: mountedBackend(session),
    roster: {
      primary_agent_id: 'ag_1',
      agents: [{ id: 'ag_1', handle: 'atlas', bio: 'Helper', public_key: agentIdentity.publicKey, kind: 'workspace', is_primary: true }],
      live: {},
    },
  });
  t.after(() => mounted.controller.dispose());
  mounted.controller.onOpen();
  await flush();

  assert.equal(mounted.controller.getDockState().presenceStatus, 'unknown');
  assert.match(mounted.controller.headerSub.textContent, /Status unknown/);
  assert.doesNotMatch(mounted.controller.headerSub.textContent, /Offline/);

  mounted.textarea.value = 'Hello from the page chat';
  mounted.textarea.dispatch('input');
  mounted.sendBtn.dispatch('click');
  let feedAfterSend: FeedValue = { messages: [] };
  for (let i = 0; i < 40; i++) {
    await flush(10);
    feedAfterSend = ((await session.query('agentFeed', null)) as { value: FeedValue }).value;
    if (feedAfterSend.messages.length > 0 && /Saved here/.test(mounted.feed.textContent)) break;
    await new Promise(r => setTimeout(r, 25));
  }

  assert.equal(mounted.statusStrip.hidden, true, `must not fail with OPERATION_UPDATES_REQUIRED (got: ${mounted.statusStrip.textContent})`);
  assert.equal(mounted.textarea.value, '', 'draft clears once stored locally');
  assert.equal(feedAfterSend.messages.length, 1);
  assert.equal(feedAfterSend.messages[0].text, 'Hello from the page chat');
  assert.equal(feedAfterSend.messages[0].author, session.id);
  assert.match(mounted.feed.textContent, /Saved here/, 'local storage is distinct from receipt/answer');
  assert.doesNotMatch(mounted.feed.textContent, /Seen by agent|Answered/);

  const msg = feedAfterSend.messages[0];
  await session.command('agentReceipt', { messageAuthor: msg.author, messageOperationId: msg.operationId, runId: 'run-1', state: 'seen' });
  await host.syncAll();
  await agentSession.command('agentReceipt', { messageAuthor: msg.author, messageOperationId: msg.operationId, runId: 'agent-run-1', state: 'seen' });
  await host.syncAll();
  for (let i = 0; i < 40 && !/Seen by agent/.test(mounted.feed.textContent); i++) { await flush(5); await new Promise(r => setTimeout(r, 25)); }
  assert.match(mounted.feed.textContent, /Seen by agent/);

  await agentSession.command('agentMessage', {
    channel: 'chat', to: [], text: 'Here is the agent reply!',
    inReplyTo: { author: msg.author, operationId: msg.operationId }, replyToUser: true,
  });
  await host.syncAll();
  for (let i = 0; i < 40 && !/Answered/.test(mounted.feed.textContent); i++) { await flush(5); await new Promise(r => setTimeout(r, 25)); }
  assert.match(mounted.feed.textContent, /Here is the agent reply!/);
  assert.match(mounted.feed.textContent, /Answered/);
});

test('built-in chat respects custom reducer topic mapping declared via agentMessage/agentFeed', async t => {
  const custom = agentPipe({ topic: 'custom_chat_log' });
  const definition = defineApplication({ id: 'custom-chat-topic', version: '1', commands: custom.commands, queries: custom.queries });
  const { session } = await openChatPage(t, definition, 'custom_chat_log');
  const mounted = mountModal({ backend: mountedBackend(session) });
  t.after(() => mounted.controller.dispose());
  mounted.controller.onOpen();
  await flush();

  mounted.textarea.value = 'Message on custom reducer topic';
  mounted.textarea.dispatch('input');
  mounted.sendBtn.dispatch('click');
  await flush(25);
  let feed = ((await session.query('agentFeed', null)) as { value: FeedValue }).value;
  for (let i = 0; i < 40 && feed.messages.length < 1; i++) {
    await new Promise(r => setTimeout(r, 10));
    feed = ((await session.query('agentFeed', null)) as { value: FeedValue }).value;
  }

  assert.equal(mounted.statusStrip.hidden, true);
  assert.match(mounted.feed.textContent, /Message on custom reducer topic/);
  assert.equal(feed.messages.length, 1);
  assert.equal(feed.messages[0].text, 'Message on custom reducer topic');
});

test('built-in chat preserves exact operationId across failures and reload, keeps drafts, and never duplicates stored writes', async t => {
  interface AgentMessagePayload {
    channel?: string;
    to?: string[];
    text?: string;
  }
  const seenCalls: Array<{ name: string; input: AgentMessagePayload; operationId: string }> = [];
  let shouldFail = true;
  const storedOps = new Map<string, { input: AgentMessagePayload; operationId: string }>();
  const backend = {
    applicationId: 'a'.repeat(64),
    identity: { publicKey: '1'.repeat(64) },
    status: { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 0, pendingOperations: 0, materializationError: null },
    onStatus: () => () => {},
    describe: () => ({ commands: [{ name: 'agentMessage' }], queries: [{ name: 'agentFeed' }] }),
    async command(name: string, input: AgentMessagePayload, options?: { operationId?: string }) {
      const operationId = options?.operationId ?? '';
      seenCalls.push({ name, input, operationId });
      if (shouldFail) throw Object.assign(new Error('ENDPOINT_CLOSED'), { code: 'ENDPOINT_CLOSED' });
      storedOps.set(operationId, { input, operationId });
      return { id: operationId, operationId, stored: true };
    },
    async query(name: string) {
      assert.equal(name, 'agentFeed');
      return {
        value: {
          messages: [...storedOps.values()].map(entry => ({
            author: '1'.repeat(64), operationId: entry.operationId,
            channel: entry.input.channel, to: entry.input.to, text: entry.input.text,
          })),
          activity: [], receipts: {},
        },
      };
    },
    operations: {
      get: (id: string) => storedOps.has(id) ? { id, operationId: id, stored: true, inspect: () => ({ stored: true }) } : null,
      retry: async (id: string) => storedOps.get(id),
      async *subscribe() {},
    },
    async *changes() {},
    readView() { throw new Error('The chat renders the declared agentFeed query, never its own event paging'); },
    submit() { throw new Error('Must route through declared agentMessage command, not legacy submit'); },
  };

  const sessionStorageMap = new Map<string, string>();
  const first = mountModal({ backend, sessionStorageMap });
  first.controller.onOpen();
  await flush();

  first.textarea.value = 'Retry with exact operation id';
  first.textarea.dispatch('input');
  first.sendBtn.dispatch('click');
  await flush(20);

  assert.equal(seenCalls.length, 1);
  assert.equal(seenCalls[0].name, 'agentMessage');
  assert.equal(first.textarea.value, 'Retry with exact operation id', 'draft preserved after send error');
  assert.equal(first.statusStrip.hidden, false);
  const retainedOpId = seenCalls[0].operationId;
  first.controller.dispose();

  shouldFail = false;
  const reloaded = mountModal({ backend, sessionStorageMap });
  t.after(() => reloaded.controller.dispose());
  reloaded.controller.onOpen();
  await flush(20);
  assert.equal(reloaded.textarea.value, 'Retry with exact operation id', 'draft restored after reload');

  reloaded.sendBtn.dispatch('click');
  await flush(20);
  assert.equal(seenCalls.length, 2);
  assert.equal(seenCalls[1].operationId, retainedOpId, 'exact operationId preserved across reload and retry');
  assert.equal(JSON.stringify(seenCalls[1].input), JSON.stringify(seenCalls[0].input), 'exact payload preserved across reload and retry');
  assert.equal(reloaded.textarea.value, '');
  assert.match(reloaded.feed.textContent, /Retry with exact operation id/);
});

test('built-in chat preserves a draft and guards click and Enter until this browser can write', async t => {
  interface GuardBackendStatus {
    canAuthor: boolean;
    canAuthorData: boolean;
    keyState: string;
    extensions: { history: string };
    phase: string;
    database: string;
    connectedPeers: number;
    pendingOperations: number;
    materializationError: string | null;
    awaitingKeys?: boolean;
  }
  const calls: Array<{ name: string; text: unknown }> = [];
  const errors: Array<{ error: Error; context: unknown }> = [];
  const listeners = new Set<(s: GuardBackendStatus) => void>();
  let rotateDuringSend = false;
  const initialStatus: GuardBackendStatus = {
    canAuthor: true, canAuthorData: false, keyState: 'missing-keys', extensions: { history: 'awaiting-admission' },
    phase: 'ready', database: 'ready', connectedPeers: 0, pendingOperations: 0, materializationError: null,
  };
  const backend = {
    applicationId: 'c'.repeat(64),
    identity: { publicKey: '1'.repeat(64) },
    status: initialStatus,
    onStatus(listener: (s: GuardBackendStatus) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    describe: () => ({ commands: [{ name: 'agentMessage' }], queries: [{ name: 'agentFeed' }] }),
    async command(name: string, input: { text: unknown }) {
      calls.push({ name, text: input.text });
      if (rotateDuringSend) throw Object.assign(Error('EPOCH_KEY_REQUIRED'), { code: 'EPOCH_KEY_REQUIRED' });
      return { stored: true };
    },
    async query() { return { value: { messages: [], activity: [], receipts: {} } }; },
    operations: { get: () => null, retry: async () => null, async *subscribe() {} },
    async *changes() {},
    readView() { throw Error('Must use the declared agentFeed query'); },
    submit() { throw Error('Must use the declared agentMessage command'); },
  };
  const emit = (state: Partial<GuardBackendStatus>) => {
    backend.status = { ...backend.status, ...state };
    for (const listener of listeners) listener(backend.status);
  };
  const mounted = mountModal({
    backend,
    diagnostics: { report: (error, context) => errors.push({ error: error as Error, context }) },
  });
  const { controller, textarea, sendBtn, pageSendNotice, statusStrip, sessionStorageMap } = mounted;
  t.after(() => controller.dispose());
  controller.onOpen();
  await flush();

  textarea.value = 'Draft from this device';
  textarea.dispatch('input');
  assert.equal(textarea.disabled, false);
  assert.equal(sendBtn.disabled, true);
  assert.equal(pageSendNotice.hidden, false);
  assert.match(pageSendNotice.textContent, /Keep an admitted device or the page’s agent online/);
  assert.match(pageSendNotice.textContent, /No page device or agent is connected/);
  textarea.dispatch('keydown', { key: 'Enter' });
  sendBtn.dispatch('click');
  await flush();
  assert.equal(calls.length, 0);
  assert.equal(textarea.value, 'Draft from this device');
  assert.equal(sessionStorageMap.get('tendril:utility-chat-draft:page-v2-test'), textarea.value);

  emit({ awaitingKeys: true, canAuthorData: true, connectedPeers: 1 });
  assert.equal(sendBtn.disabled, false, 'a key on its way holds nothing up');
  assert.equal(pageSendNotice.hidden, true);
  await new Promise(done => setTimeout(done, 4_200));
  assert.equal(sendBtn.disabled, true);
  assert.match(pageSendNotice.textContent, /Waiting for the page key/);
  emit({ awaitingKeys: false, keyState: 'ready', canAuthorData: true, connectedPeers: 0 });
  assert.equal(sendBtn.disabled, false, 'admitted browsers can still write offline');
  assert.equal(pageSendNotice.hidden, true);
  textarea.dispatch('keydown', { key: 'Enter' });
  await flush();
  assert.deepEqual(calls, [{ name: 'agentMessage', text: 'Draft from this device' }]);

  rotateDuringSend = true;
  textarea.value = 'Draft during a key rotation';
  textarea.dispatch('input'); sendBtn.dispatch('click');
  await flush();
  assert.equal(textarea.value, 'Draft during a key rotation');
  assert.match(statusStrip.textContent, /waits for the page key/);
  assert.doesNotMatch(statusStrip.textContent, /EPOCH_KEY_REQUIRED/);
  assert.equal(errors[0].error.message, 'EPOCH_KEY_REQUIRED');

  controller.dispose();
  assert.equal(listeners.size, 0);
});

test('chat presence distinguishes online, busy, stopped, offline, and unknown honestly', async t => {
  const agentKey = 'a'.repeat(64);
  const backend = {
    applicationId: 'b'.repeat(64),
    status: { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 1, pendingOperations: 0, materializationError: null },
    onStatus: () => () => {},
    async *changes() {},
    async readView() { return { async query() { return { events: [], cursor: '0', hasMore: false }; }, async release() {} }; },
    operations: { get: () => null, retry: async () => null, async *subscribe() {} },
    submit: async () => ({ id: '1', operationId: '1', stored: true }),
  };
  const mounted = mountModal({
    backend,
    roster: {
      primary_agent_id: 'ag_1',
      agents: [{ id: 'ag_1', handle: 'atlas', bio: '', public_key: agentKey, kind: 'workspace', is_primary: true }],
      live: {},
    },
  });
  t.after(() => mounted.controller.dispose());

  assert.equal(mounted.controller.getDockState().presenceStatus, 'unknown');
  assert.match(mounted.controller.headerSub.textContent, /Status unknown/);

  mounted.updateRoster({ live: { [agentKey]: { state: 'online', route: 'same-conversation', routeReachable: true } } });
  assert.equal(mounted.controller.getDockState().presenceStatus, 'online');
  assert.match(mounted.controller.headerSub.textContent, /Online/);

  mounted.updateRoster({ live: { [agentKey]: { state: 'busy', route: 'same-conversation' } } });
  assert.equal(mounted.controller.getDockState().presenceStatus, 'busy');
  assert.match(mounted.controller.headerSub.textContent, /Thinking…/);

  mounted.updateRoster({ live: { [agentKey]: { state: 'stopped' } } });
  assert.equal(mounted.controller.getDockState().presenceStatus, 'stopped');
  assert.match(mounted.controller.headerSub.textContent, /Stopped/);

  mounted.updateRoster({ live: { [agentKey]: { state: 'offline' } } });
  assert.equal(mounted.controller.getDockState().presenceStatus, 'offline');
  assert.match(mounted.controller.headerSub.textContent, /Offline/);
});

test('the Assistant is disabled before anyone types when the page declares no agentMessage command, with a hint for the author only', async t => {
  const definition = defineApplication({ id: 'no-chat', version: '1', commands: {}, queries: {} });
  const { session } = await openChatPage(t, definition, 'notes');
  const cases: Array<[string, RegExp]> = [
    ['owner', /does not declare agentMessage.*agentRequestCommands.*BUILD_AN_APP/s],
    ['guest', /not available on this page/],
  ];
  for (const [role, expected] of cases) {
    const mounted = mountModal({ backend: mountedBackend(session), roster: { viewer: { role, handle: 'v' } } });
    t.after(() => mounted.controller.dispose());
    mounted.controller.onOpen();
    await flush();
    assert.equal(mounted.controller.getDockState().assistantUnavailable, true);
    assert.equal(mounted.textarea.disabled, true, 'the composer is off before any message is typed');
    assert.equal(mounted.sendBtn.disabled, true);
    assert.equal(noticeOf(mounted).hidden, false);
    assert.match(noticeOf(mounted).textContent, expected);
    assert.match(mounted.textarea.placeholder, /unavailable/);
    mounted.controller.toggleDockVoice();
    assert.match(mounted.statusStrip.textContent, /unavailable on this page/);
  }
});

test('the Assistant is disabled when the standard pipe is declared but the page log lacks its chat topics', async t => {
  const definition = defineApplication({ id: 'unbound-chat', version: '1', commands: { ...agentRequestCommands }, queries: { ...agentRequestQueries } });
  const { session } = await openChatPage(t, definition, 'notes');
  const mounted = mountModal({ backend: mountedBackend(session) });
  t.after(() => mounted.controller.dispose());
  mounted.controller.onOpen();
  for (let i = 0; i < 40 && !mounted.textarea.disabled; i++) { await flush(5); await new Promise(r => setTimeout(r, 25)); }
  assert.equal(mounted.textarea.disabled, true);
  assert.equal(mounted.controller.getDockState().assistantUnavailable, true);
  assert.match(noticeOf(mounted).textContent, /agent\/message is not bound in this page's reducer configuration/);
  assert.match(noticeOf(mounted).textContent, /without changing its privacy settings/);
  assert.doesNotMatch(noticeOf(mounted).textContent, /\$reducers|tendril reducers publish/);
});

test('hideTalkPill hides the floating chat pill when the page has no conversation, and a page notice gates the composer', async t => {
  const definition = defineApplication({ id: 'no-chat-hide', version: '1', commands: {}, queries: {} });
  const { session } = await openChatPage(t, definition, 'notes');

  const hiddenModal = mountModal({ backend: mountedBackend(session), roster: { agents: [] } });
  t.after(() => hiddenModal.controller.dispose());
  hiddenModal.controller.onOpen();
  await flush();
  assert.equal(hiddenModal.controller.getDockState().hideTalkPill, true);

  const chatDefinition = defineApplication({ id: 'room-chat-notice', version: '1', commands: { ...agentRequestCommands }, queries: { ...agentRequestQueries } });
  const room = await openChatPage(t, chatDefinition);
  const roomModal = mountModal({
    backend: mountedBackend(room.session), roster: { agents: [] },
    configure: { title: 'Room Chat', notice: { message: 'Sign in to join the room chat.', actionLabel: 'Sign in', actionUrl: 'https://tendriller.dev/auth/page?tendril=abc', disableComposer: true } },
  });
  t.after(() => roomModal.controller.dispose());
  roomModal.controller.onOpen();
  await flush();
  assert.equal(roomModal.controller.getDockState().hideTalkPill, false);
  assert.equal(roomModal.controller.getDockState().chatTitle, 'Room Chat');
  const notice = roomModal.controller.body.findAll(el => el.getAttribute?.('data-chat-provider-notice') === 'true')[0];
  assert.equal(notice.hidden, false);
  assert.match(notice.textContent, /Sign in to join the room chat/);
  const link = notice.findAll(el => el.tagName === 'A')[0];
  assert.equal(link.hidden, false);
  assert.equal(link.href, 'https://tendriller.dev/auth/page?tendril=abc');
  assert.equal(roomModal.textarea.disabled, true);
  assert.equal(roomModal.sendBtn.disabled, true);

  roomModal.chat.configure({ notice: null });
  await flush();
  assert.equal(notice.hidden, true);
  assert.equal(roomModal.textarea.disabled, false);
  roomModal.textarea.value = 'Hello room!';
  roomModal.textarea.dispatch('input');
  roomModal.sendBtn.dispatch('click');
  let feed: FeedValue = { messages: [] };
  for (let i = 0; i < 40 && !feed.messages.length; i++) {
    await flush(10);
    feed = ((await room.session.query('agentFeed', null)) as { value: FeedValue }).value;
  }
  assert.deepEqual(feed.messages.map(m => m.text), ['Hello room!']);
});

test('built-in chat shows a direct Sign in CTA for anonymous open-public visitors when canAuthorData is false', async t => {
  const definition = defineApplication({
    id: 'guest-signin-chat',
    version: '1',
    commands: { ...agentRequestCommands },
    queries: { ...agentRequestQueries },
  });
  const { session } = await openChatPage(t, definition);
  let status = { phase: 'ready', keyState: 'ready', canAuthor: false, canAuthorData: false, connectedPeers: 1, openPublic: true };
  const listeners = new Set<(s: typeof status) => void>();
  const backend = {
    get status() { return status; },
    onStatus(fn: (s: typeof status) => void) { listeners.add(fn); return () => listeners.delete(fn); },
    describe: () => session.describe?.() ?? { commands: Object.keys(definition.commands), queries: Object.keys(definition.queries) },
    readView: () => session.readView(),
    command: (...args: Parameters<typeof session.command>) => session.command(...args),
    query: (...args: Parameters<typeof session.query>) => session.query(...args),
    extensions: session.extensions,
  };
  const mounted = mountModal({
    backend,
    roster: { viewer: { role: 'guest', handle: 'guest' }, agents: [{ id: 'ag1', handle: 'steward', public_key: 'a'.repeat(64) }] },
    local: { signInUrl: 'https://tendriller.dev/auth/page?tendril=guest1' },
  });
  t.after(() => mounted.controller.dispose());
  mounted.controller.onOpen();
  await flush();
  assert.equal(mounted.pageSendNotice.hidden, false);
  assert.match(mounted.pageSendNotice.textContent, /Sign in to send messages on this page/);
  const link = mounted.pageSendNotice.findAll(el => el.tagName === 'A')[0];
  assert.equal(link.hidden, false);
  assert.equal(link.textContent, 'Sign in');
  assert.equal(link.href, 'https://tendriller.dev/auth/page?tendril=guest1');

  status = { ...status, canAuthor: true, canAuthorData: true };
  for (const fn of listeners) fn(status);
  await flush();
  assert.equal(mounted.pageSendNotice.hidden, true);
});

test('on a page without an application backend, chat settings open and the handle can be set', () => {
  const application = { available: false, get backend() { throw new Error("Install this page's selected application backend before accessing application data"); } };
  const { controller } = mountModal(fake({
    application,
    roster: {
      primary_agent_id: 'ag_1',
      agents: [{ id: 'ag_1', handle: 'e2e-agent', bio: '', public_key: 'a'.repeat(64), kind: 'workspace', is_primary: true }],
    },
  }));
  controller.onOpen();
  const settings = controller.headerExtra.findAll(el => el.getAttribute('aria-label') === 'Voice and chat settings')[0];
  settings.dispatch('click');
  assert.equal(settings.getAttribute('aria-pressed'), 'true');
  const handle = controller.body.findAll(el => el.getAttribute('aria-label') === 'Your chat handle')[0];
  for (let node: FakeElement | null = handle; node && node !== controller.body; node = node.parentNode) {
    assert.equal(node.hidden, false, `${node.className} is shown`);
  }
  handle.value = 'x';
  controller.body.findAll(el => el.tagName === 'BUTTON' && el.textContent === 'Save')[0].dispatch('click');
  assert.match(controller.body.textContent, /Handle must be at least 2 characters/u);
});

test('anonymous room visitors show their resolved name or per-device anon alias instead of @guest', async t => {
  const definition = defineApplication({
    id: 'anon-room-names',
    version: '1',
    commands: { ...agentRequestCommands },
    queries: { ...agentRequestQueries },
  });
  const { session } = await openChatPage(t, definition);
  const selfHex = typeof session.publicKeyHex === 'string'
    ? session.publicKeyHex
    : Buffer.from(session.identity.publicKey).toString('hex');
  const mounted = mountModal({
    backend: mountedBackend(session),
    roster: { viewer: { role: 'guest', handle: 'guest' }, people: [], agents: [] },
  });
  t.after(() => mounted.controller.dispose());
  mounted.controller.onOpen();
  await flush();

  mounted.textarea.value = 'hi from anon';
  mounted.textarea.dispatch('input');
  mounted.sendBtn.dispatch('click');
  await flush(40);
  const anonText = mounted.controller.body.textContent;
  assert.doesNotMatch(anonText, /@guest\b/u);
  assert.ok(anonText.includes(`@anon-${selfHex.slice(0, 4)}`), `expected @anon-${selfHex.slice(0, 4)} in: ${anonText}`);

  mounted.chat.configure({
    title: 'Room Chat',
    resolveAuthor: (_key: string, { self }: { self: boolean }) => (self ? 'Merry Robin 8b' : 'Brave Fox 46'),
  });
  await flush(20);
  const namedText = mounted.controller.body.textContent;
  assert.doesNotMatch(namedText, /@guest\b/u);
  assert.ok(namedText.includes('Merry Robin 8b'), `expected Merry Robin 8b in: ${namedText}`);
});

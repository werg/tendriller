import test from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.mjs';
import { defineApplication } from '@chronolog/peer-session';
import { createApplicationBackend } from '@chronolog/peer-session/browser';
import { pageClient, pageLogHost } from '../../scripts/test/page-log-fixture.mjs';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';
import { agentRequestCommands, agentRequestQueries } from '../../docs/tutorial/shared/helpers/agent-requests.mjs';
import { fake } from '../../scripts/test/helpers/fake.mjs';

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

const flush = async (ticks = 12) => {
  for (let i = 0; i < ticks; i++) await new Promise(r => setImmediate(r));
};

function createFakeDom() {
  class FakeElement {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this.children = [];
      this.attributes = new Map();
      this.dataset = {};
      this.listeners = new Map();
      this.style = { setProperty(k, v) { this[k] = v; } };
      this.className = '';
      this.hidden = false;
      this.disabled = false;
      this.value = '';
      this.tabIndex = 0;
      this.scrollHeight = 42;
      this.scrollTop = 0;
      this.clientHeight = 42;
      this._text = '';
    }
    get textContent() {
      if (this.children.length === 0) return this._text;
      return this.children.map(c => typeof c === 'string' ? c : c.textContent).join('');
    }
    set textContent(v) {
      this._text = String(v ?? '');
      this.children = [];
    }
    append(...nodes) {
      for (const n of nodes) {
        if (n && typeof n === 'object') n.parentNode = this;
        this.children.push(n);
      }
    }
    remove() {
      const { parentNode } = /** @type {{ parentNode?: { removeChild(child: unknown): unknown } }} */ (/** @type {object} */ (this));
      if (parentNode) parentNode.removeChild(this);
    }
    removeChild(child) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        if (child && typeof child === 'object') child.parentNode = null;
      }
    }
    get firstChild() { return this.children[0] ?? null; }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
      if (k.startsWith('data-')) {
        const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = String(v);
      }
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn); }
    dispatch(type, event = {}) {
      const e = { type, target: this, preventDefault() {}, stopPropagation() {}, ...event };
      for (const fn of this.listeners.get(type) ?? []) fn(e);
    }
    focus() {}
    setSelectionRange() {}
    getRootNode() { return { activeElement: null }; }
    querySelector() { return null; }
    querySelectorAll() { return []; }
    contains(node) { return node === this || this.children.some(c => c instanceof FakeElement && c.contains(node)); }
    closest() { return null; }
    scrollIntoView() {}
    replaceChildren(...nodes) { this.children = []; this._text = ''; this.append(...nodes); }
    prepend(...nodes) { for (const n of nodes) if (n && typeof n === 'object') n.parentNode = this; this.children.unshift(...nodes); }
    get classList() { const el = this; return { add: (...c) => { el.className = [...new Set([...el.className.split(' ').filter(Boolean), ...c])].join(' '); }, remove: (...c) => { el.className = el.className.split(' ').filter(x => !c.includes(x)).join(' '); }, toggle: (c, on) => { const has = el.className.split(' ').includes(c); const want = on ?? !has; if (want && !has) el.className = `${el.className} ${c}`.trim(); if (!want && has) el.className = el.className.split(' ').filter(x => x !== c).join(' '); return want; }, contains: c => el.className.split(' ').includes(c) }; }
    findAll(predicate, out = []) {
      if (predicate(this)) out.push(this);
      for (const c of this.children) {
        if (c instanceof FakeElement) c.findAll(predicate, out);
      }
      return out;
    }
  }
  const document = {
    visibilityState: 'visible',
    createElement: tag => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    createTextNode: text => ({
      textContent: String(text),
      parentNode: null,
      remove() { const { parentNode } = /** @type {{ parentNode?: { removeChild(child: unknown): unknown } }} */ (/** @type {object} */ (this));
      if (parentNode) parentNode.removeChild(this); },
    }),
    addEventListener() {},
    removeEventListener() {},
  };
  return { document, FakeElement };
}

function mountModal({ backend, application = null, roster, configure = null, local = null, sessionStorageMap = new Map(), diagnostics }) {
  const { document } = createFakeDom();
  const localMap = new Map();
  const agentListeners = new Set();
  let currentRoster = {
    primary_agent_id: null,
    agents: [],
    live: {},
    viewer: { role: 'owner', handle: 'owner' },
    ...roster,
  };
  const dockStates = [];
  let openedCount = 0;

  const api = {
    identity: { page: 'page-v2-test', base: '/p/' },
    assetUrl: p => `https://test.example/runtime/${p}`,
    application: application ?? {
      available: true,
      backend,
    },
    agents: {
      snapshot: () => currentRoster,
      refresh: async () => currentRoster,
      setPrimary: async id => { currentRoster = { ...currentRoster, primary_agent_id: id }; return currentRoster; },
      onChange: fn => { agentListeners.add(fn); return () => agentListeners.delete(fn); },
    },
    chat: null,
    ...(local ? { local } : {}),
    signals: { available: false },
    errors: diagnostics,
  };

  const context = {
    document,
    window: { addEventListener() {}, removeEventListener() {}, speechSynthesis: null },
    navigator: { language: 'en-US' },
    sessionStorage: {
      getItem: k => sessionStorageMap.get(k) ?? null,
      setItem: (k, v) => sessionStorageMap.set(k, String(v)),
      removeItem: k => sessionStorageMap.delete(k),
    },
    localStorage: {
      getItem: k => localMap.get(k) ?? null,
      setItem: (k, v) => localMap.set(k, String(v)),
      removeItem: k => localMap.delete(k),
    },
    crypto,
    AbortController,
    setTimeout,
    clearTimeout,
    URL,
    Date,
    atob,
    TextEncoder,
    TextDecoder,
    Promise,
    Map,
    Set,
    fetch: async () => new Response(null, { status: 204 }),
  };
  runInNewContext(built.outputFiles[0].text, context);
  api.chat = context.ChatModal.createChatStore({ id: api.identity.page }).api;
  if (configure) api.chat.configure(configure);
  const controller = context.ChatModal.createChatModal(api, {
    onDockStateChange: st => dockStates.push(st),
    onOpenAgentsModal() {},
    onOpenVoiceModal() {},
    onRequestOpen() { openedCount++; },
  });
  const textarea = controller.body.findAll(el => el.tagName === 'TEXTAREA')[0];
  const sendBtn = controller.body.findAll(el => el.className === 'send-btn')[0];
  const statusStrip = controller.body.findAll(el => el.className.startsWith('chat-status'))[0];
  const pageSendNotice = controller.body.findAll(el => el.getAttribute('data-chat-page-access') === 'true')[0];
  const feed = controller.body.findAll(el => el.className === 'chat-feed')[0];
  const updateRoster = next => {
    currentRoster = { ...currentRoster, ...next };
    for (const fn of agentListeners) fn(currentRoster);
  };
  return { chat: api.chat, controller, textarea, sendBtn, statusStrip, pageSendNotice, feed, dockStates, sessionStorageMap, updateRoster, get openedCount() { return openedCount; } };
}

/** A public page log with the agent pipe on `topic`, and the owner's page session on it. */
async function openChatPage(t, definition, topic = 'agent/message') {
  const host = pageLogHost();
  t.after(() => host.close());
  const { imports, topics } = agentPipe({ topic });
  const open = async account => pageClient(await host.open({ account, imports, topics, definition, privateLog: false }), definition);
  const session = await open('acct:owner');
  return { host, session, identity: session.identity, open };
}

test('built-in chat routes through the page log agentMessage command, reads replies, and distinguishes saved/seen/answered', async t => {
  const definition = defineApplication({
    id: 'chat-standard',
    version: '1',
    commands: { ...agentRequestCommands },
    queries: { ...agentRequestQueries },
  });
  const { host, session, identity, open } = await openChatPage(t, definition);
  // The page's agent: another device of the same page log
  const agentSession = await open('agent:atlas');
  const agentIdentity = agentSession.identity;
  const backend = {
    ...createApplicationBackend(session),
    // Normalize VM-realm objects/arrays across Node's vm.runInNewContext boundary.
    command: (name, input, opts) => session.command(name, JSON.parse(JSON.stringify(input)), opts ? JSON.parse(JSON.stringify(opts)) : undefined),
  };
  const mounted = mountModal(fake({
    backend,
    roster: {
      primary_agent_id: 'ag_1',
      agents: [{ id: 'ag_1', handle: 'atlas', bio: 'Helper', public_key: agentIdentity.publicKey, kind: 'workspace', is_primary: true }],
      live: {},
    },
  }));
  t.after(() => mounted.controller.dispose());
  mounted.controller.onOpen();
  await flush();

  // Absent worker presence must report "Status unknown", never falsely "Offline".
  assert.equal(mounted.controller.getDockState().presenceStatus, 'unknown');
  assert.match(mounted.controller.headerSub.textContent, /Status unknown/);
  assert.doesNotMatch(mounted.controller.headerSub.textContent, /Offline/);

  // Send a typed message through the built-in chat modal.
  mounted.textarea.value = 'Hello from the page chat';
  mounted.textarea.dispatch('input');
  mounted.sendBtn.dispatch('click');
  let feedAfterSend = { messages: [] };
  for (let i = 0; i < 40; i++) {
    await flush(10);
    feedAfterSend = (await session.query('agentFeed', null)).value;
    if (feedAfterSend.messages.length > 0 && /Saved here/.test(mounted.feed.textContent)) break;
    await new Promise(r => setTimeout(r, 25));
  }

  assert.equal(mounted.statusStrip.hidden, true, `must not fail with OPERATION_UPDATES_REQUIRED (got: ${mounted.statusStrip.textContent})`);
  assert.equal(mounted.textarea.value, '', 'draft clears once stored locally');
  assert.equal(feedAfterSend.messages.length, 1);
  assert.equal(feedAfterSend.messages[0].text, 'Hello from the page chat');
  assert.equal(feedAfterSend.messages[0].author, identity.publicKey);
  assert.match(mounted.feed.textContent, /Saved here/, 'local storage is distinct from receipt/answer');
  assert.doesNotMatch(mounted.feed.textContent, /Seen by agent|Answered/);

  // Agent records a durable seen receipt, then replies (simulated via second admitted session on same log).
  const msg = feedAfterSend.messages[0];
  await session.command('agentReceipt', {
    messageAuthor: msg.author,
    messageOperationId: msg.operationId,
    runId: 'run-1',
    state: 'seen',
  });
  // A self-authored receipt is ignored by messageDelivery/chat-modal; the agent's device receipts and replies.
  await host.syncAll();
  await agentSession.command('agentReceipt', {
    messageAuthor: msg.author,
    messageOperationId: msg.operationId,
    runId: 'agent-run-1',
    state: 'seen',
  });
  await host.syncAll();
  for (let i = 0; i < 40 && !/Seen by agent/.test(mounted.feed.textContent); i++) { await flush(5); await new Promise(r => setTimeout(r, 25)); }
  assert.match(mounted.feed.textContent, /Seen by agent/);

  await agentSession.command('agentMessage', {
    channel: 'chat',
    to: [],
    text: 'Here is the agent reply!',
    inReplyTo: { author: msg.author, operationId: msg.operationId },
    replyToUser: true,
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

  const backend = {
    ...createApplicationBackend(session),
    // Normalize VM-realm objects/arrays across Node's vm.runInNewContext boundary.
    command: (name, input, opts) => session.command(name, JSON.parse(JSON.stringify(input)), opts ? JSON.parse(JSON.stringify(opts)) : undefined),
  };
  const mounted = mountModal(fake({ backend }));
  t.after(() => mounted.controller.dispose());
  mounted.controller.onOpen();
  await flush();

  mounted.textarea.value = 'Message on custom reducer topic';
  mounted.textarea.dispatch('input');
  mounted.sendBtn.dispatch('click');
  await flush(25);
  let feed = (await session.query('agentFeed', null)).value;
  for (let i = 0; i < 40 && feed.messages.length < 1; i++) {
    await new Promise(r => setTimeout(r, 10));
    feed = (await session.query('agentFeed', null)).value;
  }

  assert.equal(mounted.statusStrip.hidden, true);
  assert.match(mounted.feed.textContent, /Message on custom reducer topic/);
  assert.equal(feed.messages.length, 1);
  assert.equal(feed.messages[0].text, 'Message on custom reducer topic');
});

test('built-in chat preserves exact operationId across failures and reload, keeps drafts, and never duplicates stored writes', async t => {
  const seenCalls = [];
  let shouldFail = true;
  const storedOps = new Map();
  const backend = {
    applicationId: 'a'.repeat(64),
    identity: { publicKey: '1'.repeat(64) },
    status: { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 0, pendingOperations: 0, materializationError: null },
    onStatus: () => () => {},
    describe: () => ({ commands: [{ name: 'agentMessage' }], queries: [{ name: 'agentFeed' }] }),
    async command(name, input, options) {
      seenCalls.push({ name, input, operationId: options?.operationId });
      if (shouldFail) throw Object.assign(new Error('ENDPOINT_CLOSED'), { code: 'ENDPOINT_CLOSED' });
      storedOps.set(options.operationId, { input, operationId: options.operationId });
      return { id: options.operationId, operationId: options.operationId, stored: true };
    },
    async query(name) {
      assert.equal(name, 'agentFeed');
      return {
        value: {
          messages: [...storedOps.values()].map(entry => ({
            author: '1'.repeat(64),
            operationId: entry.operationId,
            channel: entry.input.channel,
            to: entry.input.to,
            text: entry.input.text,
          })),
          activity: [],
          receipts: {},
        },
      };
    },
    operations: {
      get: id => storedOps.has(id) ? { id, operationId: id, stored: true, inspect: () => ({ stored: true }) } : null,
      retry: async id => storedOps.get(id),
      async *subscribe() {},
    },
    async *changes() {},
    readView() { throw new Error('The chat renders the declared agentFeed query, never its own event paging'); },
    submit() { throw new Error('Must route through declared agentMessage command, not legacy submit'); },
  };

  const sessionStorageMap = new Map();
  const first = mountModal(fake({ backend, sessionStorageMap }));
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

  // Simulate reload with retained pending send in sessionStorage; retry must reuse exact operationId.
  shouldFail = false;
  const reloaded = mountModal(fake({ backend, sessionStorageMap }));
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
  const calls = [], errors = [], listeners = new Set();
  let rotateDuringSend = false;
  const backend = {
    applicationId: 'c'.repeat(64),
    identity: { publicKey: '1'.repeat(64) },
    status: { canAuthor: true, canAuthorData: false, keyState: 'missing-keys', extensions: { history: 'awaiting-admission' }, phase: 'ready',
      database: 'ready', connectedPeers: 0, pendingOperations: 0, materializationError: null },
    onStatus(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    describe: () => ({ commands: [{ name: 'agentMessage' }], queries: [{ name: 'agentFeed' }] }),
    async command(name, input) {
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
  const emit = state => {
    backend.status = { ...backend.status, ...state };
    for (const listener of listeners) listener(backend.status);
  };
  const mounted = mountModal(fake({ backend,
    diagnostics: { report: (error, context) => errors.push({ error, context }) },
  }));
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
  sendBtn.dispatch('click'); // Synthetic click reaches our guard even though the button is disabled.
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
  const mounted = mountModal(fake({
    backend,
    roster: {
      primary_agent_id: 'ag_1',
      agents: [{ id: 'ag_1', handle: 'atlas', bio: '', public_key: agentKey, kind: 'workspace', is_primary: true }],
      live: {},
    },
  }));
  t.after(() => mounted.controller.dispose());

  // No live signal -> unknown (not offline)
  assert.equal(mounted.controller.getDockState().presenceStatus, 'unknown');
  assert.match(mounted.controller.headerSub.textContent, /Status unknown/);

  // Confirmed online
  mounted.updateRoster({ live: { [agentKey]: { state: 'online', route: 'same-conversation', routeReachable: true } } });
  assert.equal(mounted.controller.getDockState().presenceStatus, 'online');
  assert.match(mounted.controller.headerSub.textContent, /Online/);

  // Confirmed busy
  mounted.updateRoster({ live: { [agentKey]: { state: 'busy', route: 'same-conversation' } } });
  assert.equal(mounted.controller.getDockState().presenceStatus, 'busy');
  assert.match(mounted.controller.headerSub.textContent, /Thinking…/);

  // Confirmed stopped
  mounted.updateRoster({ live: { [agentKey]: { state: 'stopped' } } });
  assert.equal(mounted.controller.getDockState().presenceStatus, 'stopped');
  assert.match(mounted.controller.headerSub.textContent, /Stopped/);

  // Confirmed expired/offline
  mounted.updateRoster({ live: { [agentKey]: { state: 'offline' } } });
  assert.equal(mounted.controller.getDockState().presenceStatus, 'offline');
  assert.match(mounted.controller.headerSub.textContent, /Offline/);
});

const mountedBackend = session => ({
  ...createApplicationBackend(session),
  command: (name, input, opts) => session.command(name, JSON.parse(JSON.stringify(input)), opts ? JSON.parse(JSON.stringify(opts)) : undefined),
});
const noticeOf = mounted => mounted.controller.body.findAll(el => el.getAttribute?.('data-assistant-unavailable') === 'true')[0];

test('the Assistant is disabled before anyone types when the page declares no agentMessage command, with a hint for the author only', async t => {
  const definition = defineApplication({ id: 'no-chat', version: '1', commands: {}, queries: {} });
  const { session } = await openChatPage(t, definition, 'notes');
  for (const [role, expected] of /** @type {[string, RegExp][]} */ ([['owner', /does not declare agentMessage.*agentRequestCommands.*BUILD_AN_APP/s], ['guest', /not available on this page/]])) {
    const mounted = mountModal(fake({ backend: mountedBackend(session), roster: { viewer: { role, handle: 'v' } } }));
    t.after(() => mounted.controller.dispose());
    mounted.controller.onOpen();
    await flush();
    assert.equal(mounted.controller.getDockState().assistantUnavailable, true);
    assert.equal(mounted.textarea.disabled, true, 'the composer is off before any message is typed');
    assert.equal(mounted.sendBtn.disabled, true);
    assert.equal(noticeOf(mounted).hidden, false);
    assert.match(noticeOf(mounted).textContent, expected);
    assert.match(mounted.textarea.placeholder, /unavailable/);
    // A voice transcript is kept, never sent into the failing command, and says why.
    mounted.controller.toggleDockVoice();
    assert.match(mounted.statusStrip.textContent, /unavailable on this page/);
  }
});

test('the Assistant is disabled when the standard pipe is declared but the page log lacks its chat topics', async t => {
  const definition = defineApplication({ id: 'unbound-chat', version: '1', commands: { ...agentRequestCommands }, queries: { ...agentRequestQueries } });
  // The pipe's program serves the topic `notes`: the log has no `agent/message`
  const { session } = await openChatPage(t, definition, 'notes');
  const mounted = mountModal(fake({ backend: mountedBackend(session) }));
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

  // 1. No chat pipe and no agents: nothing to talk to
  const hiddenModal = mountModal(fake({ backend: mountedBackend(session), roster: { agents: [] } }));
  t.after(() => hiddenModal.controller.dispose());
  hiddenModal.controller.onOpen();
  await flush();
  assert.equal(hiddenModal.controller.getDockState().hideTalkPill, true);

  // 2. A page with the conversation configures its title and a sign-in notice that disables the composer
  const chatDefinition = defineApplication({ id: 'room-chat-notice', version: '1', commands: { ...agentRequestCommands }, queries: { ...agentRequestQueries } });
  const room = await openChatPage(t, chatDefinition);
  const roomModal = mountModal(fake({
    backend: mountedBackend(room.session), roster: { agents: [] },
    configure: { title: 'Room Chat', notice: { message: 'Sign in to join the room chat.', actionLabel: 'Sign in', actionUrl: 'https://tendriller.dev/auth/page?tendril=abc', disableComposer: true } },
  }));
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

  // 3. Signed in: the page clears the notice, and the message goes to the page's one conversation
  roomModal.chat.configure({ notice: null });
  await flush();
  assert.equal(notice.hidden, true);
  assert.equal(roomModal.textarea.disabled, false);
  roomModal.textarea.value = 'Hello room!';
  roomModal.textarea.dispatch('input');
  roomModal.sendBtn.dispatch('click');
  let feed = { messages: [] };
  for (let i = 0; i < 40 && !feed.messages.length; i++) {
    await flush(10);
    feed = (await room.session.query('agentFeed', null)).value;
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
  const listeners = new Set();
  const backend = {
    get status() { return status; },
    onStatus(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    describe: () => session.describe?.() ?? { commands: Object.keys(definition.commands), queries: Object.keys(definition.queries) },
    readView: () => session.readView(),
    command: (...args) => session.command(...args),
    query: (...args) => session.query(...args),
    extensions: session.extensions,
  };
  const mounted = mountModal(fake({
    backend,
    roster: { viewer: { role: 'guest', handle: 'guest' }, agents: [{ id: 'ag1', handle: 'steward', public_key: 'a'.repeat(64) }] },
    local: { signInUrl: 'https://tendriller.dev/auth/page?tendril=guest1' },
  }));
  t.after(() => mounted.controller.dispose());
  mounted.controller.onOpen();
  await flush();
  assert.equal(mounted.pageSendNotice.hidden, false);
  assert.match(mounted.pageSendNotice.textContent, /Sign in to send messages on this page/);
  const link = mounted.pageSendNotice.findAll(el => el.tagName === 'A')[0];
  assert.equal(link.hidden, false);
  assert.equal(link.textContent, 'Sign in');
  assert.equal(link.href, 'https://tendriller.dev/auth/page?tendril=guest1');

  // Once signed in (canAuthorData becomes true), notice disappears.
  status = { ...status, canAuthor: true, canAuthorData: true };
  for (const fn of listeners) fn(status);
  await flush();
  assert.equal(mounted.pageSendNotice.hidden, true);
});

test('on a page without an application backend, chat settings open and the handle can be set', () => {
  // As the runtime's application API is there: reading `backend` before one is installed throws
  const application = { available: false, get backend() { throw new Error("Install this page's selected application backend before accessing application data"); } };
  const { controller } = mountModal(fake({ application, roster: {
    primary_agent_id: 'ag_1',
    agents: [{ id: 'ag_1', handle: 'e2e-agent', bio: '', public_key: 'a'.repeat(64), kind: 'workspace', is_primary: true }],
  } }));
  controller.onOpen();
  const settings = controller.headerExtra.findAll(el => el.getAttribute('aria-label') === 'Voice and chat settings')[0];
  settings.dispatch('click');
  assert.equal(settings.getAttribute('aria-pressed'), 'true');
  const handle = controller.body.findAll(el => el.getAttribute('aria-label') === 'Your chat handle')[0];
  for (let node = handle; node && node !== controller.body; node = node.parentNode) assert.equal(node.hidden, false, `${node.className} is shown`);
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
  const mounted = mountModal(fake({
    backend: mountedBackend(session),
    roster: { viewer: { role: 'guest', handle: 'guest' }, people: [], agents: [] },
  }));
  t.after(() => mounted.controller.dispose());
  mounted.controller.onOpen();
  await flush();

  // Without resolveAuthor: falls back to the deterministic per-device anon-<4hex>, never @guest.
  mounted.textarea.value = 'hi from anon';
  mounted.textarea.dispatch('input');
  mounted.sendBtn.dispatch('click');
  await flush(40);
  const anonText = mounted.controller.body.textContent;
  assert.doesNotMatch(anonText, /@guest\b/u);
  assert.ok(anonText.includes(`@anon-${selfHex.slice(0, 4)}`), `expected @anon-${selfHex.slice(0, 4)} in: ${anonText}`);

  // With resolveAuthor (as Desktop configures with guestName / shortWho): renders the friendly name directly.
  mounted.chat.configure({
    title: 'Room Chat',
    resolveAuthor: (_key, { self }) => (self ? 'Merry Robin 8b' : 'Brave Fox 46'),
  });
  await flush(20);
  const namedText = mounted.controller.body.textContent;
  assert.doesNotMatch(namedText, /@guest\b/u);
  assert.ok(namedText.includes('Merry Robin 8b'), `expected Merry Robin 8b in: ${namedText}`);
});

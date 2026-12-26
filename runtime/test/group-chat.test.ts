import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from '../../scripts/lib/esbuild.ts';
import { fake } from '../../scripts/test/helpers/fake.ts';

const load = async (entry: string) => {
  const bundled = await build({ entryPoints: [new URL(entry, import.meta.url).pathname], bundle: true, format: 'esm', write: false });
  return import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
};
const { createChatStore } = await load('../src/chat.ts') as {
  createChatStore(opts: { id: string }): {
    api: {
      configure(config: Record<string, unknown>): () => void;
      snapshot(): {
        title: string;
        room: string;
        unreadCount: number;
        pingIds: string[];
        group: { cloud: boolean; files: boolean; connectAgent: boolean };
        composerNotice: Record<string, unknown> | null;
      };
      acknowledgePing(id: string): void;
    };
    view: {
      options: { relays: { cloud: unknown } };
      setMessages(items: unknown[], names?: string[]): void;
      setModalVisible(visible: boolean): void;
      setPeople(people: unknown[]): void;
    };
  };
};
const { roomThreads, addressedDraft, roomAgentTarget, renderRoomText } = await load('../src/utility/group-chat.ts') as {
  roomThreads(items: Array<{ id: string; replyTo?: string }>): { roots: Map<string, string>; counts: Map<string, number> };
  addressedDraft(text: string, target: string | null): string;
  roomAgentTarget(text: string): string | undefined;
  renderRoomText(container: unknown, markdown: string): void;
};
const message = { id: 'm1', role: 'user', text: 'Ready to review?', senderRole: 'owner' };

test('a page configures what the chat can do; the messages are always the conversation, and configure undoes exactly what it set', () => {
  const { api, view } = createChatStore({ id: 'group-config' });
  const cloud = { request: async () => ({ answer: 'ok' }) };
  const undo = api.configure({ title: 'Room Chat', relays: { cloud }, saveFile: async () => ({ path: '/x' }), connectAgent() {} });
  assert.equal(api.snapshot().title, 'Room Chat');
  assert.equal(api.snapshot().group.cloud, true);
  assert.equal(api.snapshot().group.files, true);
  assert.equal(api.snapshot().group.connectAgent, true);
  assert.equal(view.options.relays.cloud, cloud);
  undo();
  assert.equal(api.snapshot().title, 'Assistant');
  assert.equal(api.snapshot().group.cloud, false);
  assert.equal(api.snapshot().group.connectAgent, false);
  assert.throws(() => api.configure({ room: 'Not A Room!' }), /lowercase name/);
  api.configure({ notice: { message: '  Sign in to chat ', disableComposer: true, actionUrl: 'javascript:alert(1)' } });
  assert.deepEqual({ ...api.snapshot().composerNotice }, { message: 'Sign in to chat', disableComposer: true });
  api.configure({ notice: { message: 'No agent connected', actionLabel: 'Connect Agent', actionKind: 'connect-agent' } });
  assert.deepEqual({ ...api.snapshot().composerNotice }, { message: 'No agent connected', actionLabel: 'Connect Agent', actionKind: 'connect-agent' });
});

test('unread tracking counts new incoming messages once and clears on open', () => {
  const { api, view } = createChatStore({ id: 'group-unread' });
  view.setMessages([message]);
  assert.equal(api.snapshot().unreadCount, 0);
  const mine = { ...message, id: 'self', isSelf: true };
  const incoming = { ...message, id: 'incoming' };
  view.setMessages([message, mine, incoming]);
  view.setMessages([message, mine, { ...incoming, reactions: [{ emoji: '👍', count: 1 }] }]);
  assert.equal(api.snapshot().unreadCount, 1);
  view.setModalVisible(true);
  view.setMessages([message, mine, incoming, { ...message, id: 'visible' }]);
  assert.equal(api.snapshot().unreadCount, 0);
});

test('only a leading complete reserved mention gets an agent disclosure', () => {
  assert.equal(roomAgentTarget(' @Cloud  write a test'), 'cloud');
  assert.equal(roomAgentTarget('@local'), 'local');
  assert.equal(roomAgentTarget('ask @cloud'), undefined);
  assert.equal(roomAgentTarget('@cloud-system'), undefined);
  assert.equal(roomAgentTarget('@cloud: as text'), undefined);
});

test('thread roots follow nested replies and recover when old parents leave the window', () => {
  const branch = [{ id: 'b', replyTo: 'a' }, { id: 'c', replyTo: 'b' }, { id: 'other' }];
  const full = roomThreads([{ id: 'a' }, ...branch]);
  assert.equal(full.roots.get('c'), 'a');
  assert.equal(full.counts.get('a'), 2);
  assert.equal(roomThreads(branch).roots.get('c'), 'b');
  assert.equal(full.roots.get('other'), 'other');
});

test('only explicit conversation mode adds an agent address and a manual override wins', () => {
  assert.equal(addressedDraft('hi', null), 'hi');
  assert.equal(addressedDraft('hi', 'cloud'), '@cloud hi');
  assert.equal(addressedDraft('@local hi', 'cloud'), '@local hi');
});

test('mentions, replies and open asks for me create one ping, ignoring history, self, email, code and prefixes', () => {
  const { api, view } = createChatStore({ id: 'ping' });
  view.setPeople([{ id: 'me', handle: 'Ada', is_self: true }]);
  const history = [{ ...message, text: '@ada past' }, { ...message, id: 'own', isSelf: true }];
  view.setMessages(history);
  const items = [
    ...history,
    { ...message, id: 'ignore', text: '@ada-b @adam a@ada.test `@ada`' },
    { ...message, id: 'self', text: '@ada', isSelf: true },
    { ...message, id: 'mention', text: 'Hello @ADA!' },
    { ...message, id: 'both', replyTo: 'own', text: '@ada it works' },
    { ...message, id: 'reply', replyTo: 'own' },
    { ...message, id: 'ask', role: 'assistant', text: 'Ship it?', ask: { kind: 'approval', title: 'Ship it?', options: ['approve', 'reject'], forMe: true } },
    { ...message, id: 'answered', role: 'assistant', text: 'Done?', ask: { kind: 'approval', title: 'Done?', options: [], forMe: true, decision: { decision: 'approve', by: 'bob' } } },
  ];
  view.setMessages(items);
  assert.deepEqual(api.snapshot().pingIds, ['mention', 'both', 'reply', 'ask']);
  api.acknowledgePing('both');
  view.setMessages(items);
  assert.deepEqual(api.snapshot().pingIds, ['mention', 'reply', 'ask']);
  view.setMessages(history);
  assert.deepEqual(api.snapshot().pingIds, []);
});

test('a mention may use any name the reader is shown under', () => {
  const { api, view } = createChatStore({ id: 'names' });
  view.setPeople([{ id: 'me', handle: 'ada-lovelace', is_self: true }]);
  const names = ['Fern Otter', 'Zoë', 'anon-12ab'];
  view.setMessages([], names);
  view.setMessages([
    { ...message, id: 'shown', text: '@fern-otter try this' }, { ...message, id: 'accent', text: 'hi @zoë!' }, { ...message, id: 'account', text: '@ada-lovelace hi' },
    { ...message, id: 'key', text: '@anon-12ab hi' }, { ...message, id: 'other', text: '@bob hi @fern @zoë-2' },
  ], names);
  assert.deepEqual(api.snapshot().pingIds, ['shown', 'accent', 'account', 'key']);
});

test('switching rooms starts a fresh ping history', () => {
  const { api, view } = createChatStore({ id: 'rooms' });
  view.setPeople([{ id: 'me', handle: 'ada', is_self: true }]);
  view.setMessages([{ ...message, id: 'old', text: '@ada earlier' }]);
  api.configure({ room: 'design' });
  assert.equal(api.snapshot().room, 'design');
  view.setMessages([{ ...message, id: 'seed', text: '@ada seeded' }]);
  assert.deepEqual(api.snapshot().pingIds, [], 'the first batch in a room is history');
  view.setMessages([{ ...message, id: 'seed', text: '@ada seeded' }, { ...message, id: 'new', text: '@ada now' }]);
  assert.deepEqual(api.snapshot().pingIds, ['new']);
});

test('renderRoomText formats markdown (bold, italic, inline/fenced code, lists, links, mentions) safely without innerHTML', () => {
  class FakeEl {
    tagName: string;
    className = '';
    attrs: Record<string, string> = {};
    children: Array<FakeEl | string> = [];
    href = '';
    target = '';
    private _text = '';
    constructor(tag: string) { this.tagName = tag.toUpperCase(); }
    setAttribute(k: string, v: string): void { this.attrs[k] = String(v); }
    addEventListener(): void {}
    append(...nodes: Array<FakeEl | string>): void { this.children.push(...nodes); }
    set textContent(v: string) { this._text = String(v); this.children = []; }
    get textContent(): string { return this._text + this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
    findAll(pred: (el: FakeEl) => boolean, out: FakeEl[] = []): FakeEl[] {
      if (pred(this)) out.push(this);
      for (const c of this.children) if (c instanceof FakeEl) c.findAll(pred, out);
      return out;
    }
  }
  const prevDoc = globalThis.document;
  globalThis.document = fake({
    createElement: (tag: string) => new FakeEl(tag) as unknown as HTMLElement,
    createTextNode: (text: string) => String(text),
  });
  try {
    const container = new FakeEl('div');
    const md = [
      'Hello @ada! Here is **bold with `inline_code`** and *italic* and foo_bar_baz.',
      '',
      '• **Yes, install via** `/pkg/npm` — see [Docs](https://tendriller.dev/docs) or [bad](javascript:alert(1)) or [Plan](#/plans/v1)',
      '- [x] Ready task',
      '',
      '```js',
      'const x = "**not bold** @notmention";',
      '```',
    ].join('\n');
    renderRoomText(container, md);

    const strongs = container.findAll(n => n.tagName === 'STRONG');
    assert.equal(strongs.length, 2);
    assert.equal(strongs[0].textContent, 'bold with inline_code');
    assert.equal(strongs[1].textContent, 'Yes, install via');

    const codes = container.findAll(n => n.className === 'chat-md-code').map(n => n.textContent);
    assert.deepEqual(codes, ['inline_code', '/pkg/npm']);

    const ems = container.findAll(n => n.tagName === 'EM').map(n => n.textContent);
    assert.deepEqual(ems, ['italic']);
    assert.ok(container.textContent.includes('foo_bar_baz'), 'snake_case identifiers are not italicized');

    const mentions = container.findAll(n => n.className === 'mention-pill').map(n => n.textContent);
    assert.deepEqual(mentions, ['@ada']);

    const listItems = container.findAll(n => n.tagName === 'LI');
    assert.equal(listItems.length, 2);

    const links = container.findAll(n => n.tagName === 'A');
    assert.equal(links.length, 2, 'javascript: link is rejected while https: and #/ links render');
    assert.equal(links[0].href, 'https://tendriller.dev/docs');
    assert.equal(links[0].target, '_blank');
    assert.equal(links[1].href, '#/plans/v1');

    const fenced = container.findAll(n => n.className === 'room-code');
    assert.equal(fenced.length, 1);
    assert.ok(fenced[0].textContent.includes('const x = "**not bold** @notmention";'));
  } finally {
    globalThis.document = prevDoc;
  }
});

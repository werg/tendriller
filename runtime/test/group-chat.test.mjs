import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const chatBundled = await build({
  entryPoints: [new URL('../src/chat.ts', import.meta.url).pathname],
  bundle: true, format: 'esm', write: false,
});
const { createChatStore } = await import('data:text/javascript;base64,' + Buffer.from(chatBundled.outputFiles[0].text).toString('base64'));
const bundled = await build({
  entryPoints: [new URL('../src/utility/group-chat.ts', import.meta.url).pathname],
  bundle: true, format: 'esm', write: false,
});
const { roomThreads, addressedDraft, proposalLocation, roomAgentTarget } = await import('data:text/javascript;base64,' + Buffer.from(bundled.outputFiles[0].text).toString('base64'));
const message = { id: 'm1', role: 'user', text: 'Ready to review?', senderRole: 'owner' };
const proposal = { id: 'p1', title: 'example.c', preview: { code: 'int main(void) {}', language: 'c' } };

test('group capabilities update in place and send, react, and apply through the registered room provider', async () => {
  const { api } = createChatStore({ id: 'group-actions' });
  const calls = [];
  const unregister = api.register({
    title: 'Room', group: { replies: true },
    onSend(input) { calls.push(['send', input]); },
    onReact(input) { calls.push(['reaction', input]); },
    onApplyProposal(input) { calls.push(['apply', input]); },
    onConnectAgent() { calls.push(['connect']); },
  });
  const reaction = { emoji: '👍', count: 1 };
  api.setMessages([{ ...message, reactions: [reaction], proposal }]);
  api.setGroup({ replies: true, cloud: true, local: true });
  assert.deepEqual(api.snapshot().group, {
    replies: true, cloud: true, local: true, reactions: true, proposals: true, connectAgent: true,
  });
  reaction.count = 2;
  assert.equal(api.snapshot().messages[0].reactions[0].count, 1);
  assert.ok(Object.isFrozen(api.snapshot().messages[0].proposal.preview));
  await api.send({ text: 'Yes', via: 'text', replyTo: 'm1' });
  await api.react({ messageId: 'm1', emoji: '👍', active: true });
  await api.applyProposal({ messageId: 'm1', proposalId: 'p1' });
  await api.connectAgent();
  assert.deepEqual(calls, [
    ['send', { text: 'Yes', via: 'text', replyTo: 'm1' }],
    ['reaction', { messageId: 'm1', emoji: '👍', active: true }],
    ['apply', { messageId: 'm1', proposalId: 'p1' }],
    ['connect'],
  ]);
  unregister();
  assert.equal(api.snapshot().group, undefined);
  await assert.rejects(api.react({ messageId: 'm1', emoji: '👍', active: false }), /cannot receive/);
});

test('stale and already-applied proposals do not invoke the provider', async () => {
  const { api } = createChatStore({ id: 'group-proposals' });
  api.register({ group: {}, onSend() {}, onApplyProposal() { assert.fail('unexpected apply'); } });
  api.setMessages([{ ...message, proposal: { ...proposal, status: 'applied' } }]);
  await assert.rejects(api.applyProposal({ messageId: 'm1', proposalId: 'p1' }), /no longer available/);
  await assert.rejects(api.applyProposal({ messageId: 'm1', proposalId: 'different' }), /no longer available/);
  await assert.rejects(api.applyProposal({ messageId: 'missing', proposalId: 'p1' }), /no longer available/);
});

test('unread tracking counts new incoming messages once and clears on open', () => {
  const { api, setModalVisible } = createChatStore({ id: 'group-unread' });
  api.register({ group: {}, onSend() {} });
  api.setMessages([message]);
  assert.equal(api.snapshot().unreadCount, 0);
  const mine = { ...message, id: 'self', isSelf: true };
  const incoming = { ...message, id: 'incoming' };
  api.setMessages([message, mine, incoming]);
  api.setMessages([message, mine, { ...incoming, reactions: [{ emoji: '👍', count: 1 }] }]);
  assert.equal(api.snapshot().unreadCount, 1);
  setModalVisible(true);
  api.setMessages([message, mine, incoming, { ...message, id: 'visible' }]);
  assert.equal(api.snapshot().unreadCount, 0);
});

test('only a leading complete reserved mention gets an agent disclosure', () => {
  assert.equal(roomAgentTarget(' @Cloud  write a test'), 'cloud');
  assert.equal(roomAgentTarget('@local'), 'local');
  assert.equal(roomAgentTarget('ask @cloud'), undefined);
  assert.equal(roomAgentTarget('@cloud-system'), undefined);
  assert.equal(roomAgentTarget('@cloud: as text'), undefined);
});

test('proposal cards show the filename and keep the full path, including older proposals', () => {
  const path = '/shared/proposals/edba43d3-9ffc-4fe9-8714-2b414eb32b03/hello.py';
  assert.deepEqual(proposalLocation('Create hello.py', path), { title: 'hello.py', path });
  assert.deepEqual(proposalLocation(path), { title: 'hello.py', path });
  assert.deepEqual(proposalLocation('Approve this proposal'), { title: 'Approve this proposal', path: undefined });
});

test('thread roots follow nested replies and recover when old parents leave the window', () => {
  const branch = [{id:'b',replyTo:'a'}, {id:'c',replyTo:'b'}, {id:'other'}];
  const full = roomThreads([{id:'a'}, ...branch]);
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

test('mentions and replies create one ping, ignoring history, self, email, code, updates and prefixes', () => {
  const {api} = createChatStore({id:'ping'});
  api.register({group:{replies:true},onSend(){}});
  api.setPeople([{id:'me',handle:'Ada',is_self:true}]);
  const history = [{...message, text:'@ada past'}, {...message,id:'own',isSelf:true}];
  api.setMessages(history);
  const items = [...history,
    {...message,id:'ignore',text:'@ada-b @adam a@ada.test `@ada`'},
    {...message,id:'self',text:'@ada',isSelf:true},
    {...message,id:'mention',text:'Hello @ADA!'},
    {...message,id:'both',replyTo:'own',text:'@ada it works'},
    {...message,id:'reply',replyTo:'own'}];
  api.setMessages(items);
  assert.deepEqual(api.snapshot().pingIds,['mention','both','reply']);
  api.acknowledgePing('both');
  api.setMessages(items);
  assert.deepEqual(api.snapshot().pingIds,['mention','reply']);
  api.setMessages(history);
  assert.deepEqual(api.snapshot().pingIds,[]);
});

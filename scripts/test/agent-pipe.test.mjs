import test from 'node:test';
import assert from 'node:assert/strict';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';

// #171: the built-in Assistant (Page options -> Assistant) needs the agent request pipe on every starter page:
// the agentMessage/agentReceipt commands, the agentFeed query and $reducers bindings for both chat topics.
for (const name of ['inventory', 'notes', 'session', 'call']) {
  test(`the ${name} starter ships the whole chat pipe`, async () => {
    const base = ['inventory', 'call'].includes(name) ? '../../test/fixtures/templates' : '../../docs/tutorial/templates';
    const domain = await import(`${base}/${name}/domain.mjs`);
    const names = value => Array.isArray(value) ? value.map(item => item.name) : Object.keys(value ?? {});
    for (const command of ['agentMessage', 'agentReceipt']) assert.ok(names(domain.definition.commands).includes(command), `${name} declares ${command}`);
    assert.ok(names(domain.definition.queries).includes('agentFeed'), `${name} declares agentFeed`);
    for (const topic of ['agent/message', 'agent/receipt']) {
      const binding = domain.topics[topic];
      assert.ok(binding, `${name} binds ${topic}`);
      assert.equal(typeof domain.imports[binding.module], 'string', `${name} pins the reducer ${binding.module} that ${topic} uses`);
      assert.equal(binding.config.eventTopic, topic);
    }
  });
}

test('the shared helper keeps the app\'s own fork resources next to the retained chat attachments', async () => {
  const pipe = agentPipe({ module: 'app/chat', forkRoots: async () => ['cas:sha256-' + 'b'.repeat(64)] });
  assert.deepEqual(Object.keys(pipe.imports), ['app/chat']);
  const view = { async query() { return { events: [], hasMore: false }; } };
  assert.deepEqual(await pipe.queries.forkResources.read(view, { topics: ['agent/message', 'notes'] }), ['cas:sha256-' + 'b'.repeat(64)]);
});

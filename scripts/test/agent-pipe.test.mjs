import test from 'node:test';
import assert from 'node:assert/strict';
import { applicationQuery } from '@chronolog/peer-session';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';

// #171: the built-in Assistant (Page options -> Assistant) needs the agent request pipe on every starter page:
// the agentMessage/agentReceipt commands, the agentFeed query and the topic binding, with its pinned reducer, of the declared state owner.
for (const name of ['inventory', 'notes', 'session', 'call']) {
  test(`the ${name} starter ships the whole chat pipe`, async () => {
    const base = ['inventory', 'call'].includes(name) ? '../../test/fixtures/templates' : '../../docs/tutorial/templates';
    const domain = await import(`${base}/${name}/domain.mjs`);
    const names = value => Array.isArray(value) ? value.map(item => item.name) : Object.keys(value ?? {});
    for (const command of ['agentMessage', 'agentReceipt']) assert.ok(names(domain.definition.commands).includes(command), `${name} declares ${command}`);
    assert.ok(names(domain.definition.queries).includes('agentFeed'), `${name} declares agentFeed`);
    const owners = new Set([domain.definition.commands.agentMessage.topic, domain.definition.commands.agentReceipt.topic, domain.definition.queries.agentFeed.topic]);
    assert.equal(owners.size, 1, 'messages, receipts and their feed share one state owner');
    for (const topic of owners) {
      const binding = domain.topics[topic];
      assert.ok(binding, `${name} binds ${topic}`);
      assert.equal(typeof domain.imports[binding.module], 'string', `${name} pins the reducer ${binding.module} that ${topic} uses`);
    }
  });
}

test('the shared helper declares a pinned resource query for its chosen state owner', () => {
  const pipe = agentPipe({ module: 'app/chat', topic: 'conversation' });
  assert.equal(typeof pipe.imports['app/chat'], 'string');
  assert.equal(typeof pipe.imports['tendriller/retained-feed'], 'string');
  assert.match(pipe.imports['tendriller/retained-feed'], /!tx\.guest && !ctx\.can\('writer'\)/u, 'retained-feed allows authority-approved guest writers while still gating non-writers');
  assert.deepEqual(applicationQuery(pipe.queries.forkResources, { topics: ['conversation'] }), {
    topic: 'conversation', input: { query: 'forkResources', arguments: { topics: ['conversation'] } },
  });
  assert.deepEqual(applicationQuery(pipe.queries.agentFeed, null), {
    topic: 'conversation', input: { query: 'agentFeed', arguments: null },
  });
  assert.deepEqual(applicationQuery(pipe.queries.agentFeed, {}), {
    topic: 'conversation', input: { query: 'agentFeed', arguments: {} },
  });
});

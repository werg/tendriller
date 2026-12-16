import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { teamCommand } from '../lib/home.mjs';

test('only team reads require Home and owner reviews use the linked agent', async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, authorization: req.headers.authorization, body: body ? JSON.parse(body) : null });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const workspace = {
      config: { service: `http://127.0.0.1:${server.address().port}`, pages: {} },
      pages: async () => [],
      credential: async () => ({ token: 'test-retained-credential' }),
      client: async () => ({ home: { get: async () => ({ home: { account: { id: 'home-id' } } }) } }),
    };
    await teamCommand(workspace, ['list'], {});
    workspace.client = async () => {
      throw Error('must not open Home');
    };
    await teamCommand(workspace, ['invite', 'research'], { email: 'person@example.test', role: 'member' });
    assert.equal(requests[0].authorization, 'Bearer test-retained-credential');
    assert.equal(requests[0].path, '/api/agent/pages/home-id/account/teams');
    assert.equal(requests[1].path, '/api/agent/requests');
    assert.deepEqual(requests[1].body, {
      action: 'invite',
      slug: 'research',
      email: 'person@example.test',
      role: 'member',
    });
    await teamCommand(workspace, ['actions'], {});
    await teamCommand(workspace, ['setup-releases', 'research'], {});
    const id = crypto.randomUUID();
    await teamCommand(workspace, ['request', id], {});
    assert.equal(requests[2].path, '/api/agent/requests');
    assert.deepEqual(requests[3].body, { action: 'setup-releases', slug: 'research' });
    assert.equal(requests[4].path, '/api/agent/requests/' + id);
    await teamCommand(workspace, ['mount', 'research', 'docs', 'aaaaaaaaaaaa'], { check: true });
    assert.equal(requests[5].path, '/api/agent/requests/check');
    assert.deepEqual(requests[5].body, {
      action: 'mount',
      slug: 'research',
      path: 'docs',
      tendrilId: 'aaaaaaaaaaaa',
      kind: 'page',
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('team commands validate arguments before resolving credentials or doing network work', async () => {
  for (const [args, flags] of [
    [['list', 'extra'], {}],
    [['create', 'research', 'extra'], {}],
    [['unknown'], {}],
    [['invite', 'research'], { role: 'admn' }],
    [['mount', 'research', 'notes', 'page'], { kind: 'unknown' }],
  ]) {
    await assert.rejects(teamCommand({}, args, flags), { code: 'invalid_arguments' });
  }
});

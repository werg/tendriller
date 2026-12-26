import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { actionCommand, teamCommand } from '../lib/home.ts';
import type { Flags } from '../lib/args.ts';
import type { Workspace } from '../lib/workspace.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

test('only team reads require Home and mutations use unified /api/agent/actions', async () => {
  const requests: { method?: string; path?: string; authorization?: string; body: unknown }[] = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization, body: body ? JSON.parse(body) : null });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  try {
    const workspace = fake<Workspace>({
      config: { service: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, pages: {} },
      pages: async () => [],
      credential: async () => ({ token: 'test-retained-credential' }),
      client: async () => ({ home: { get: async () => ({ home: { account: { id: 'home-id' } } }) } }),
    });
    await teamCommand(workspace, ['list'], {});
    workspace.client = async () => {
      throw Error('must not open Home');
    };
    await teamCommand(workspace, ['invite', 'research'], { email: 'person@example.test', role: 'member' });
    assert.equal(requests[0].authorization, 'Bearer test-retained-credential');
    assert.equal(requests[0].path, '/api/agent/pages/home-id/account/teams');
    assert.equal(requests[1].path, '/api/agent/actions');
    assert.deepEqual(requests[1].body, {
      action: 'team.invite',
      params: {
        slug: 'research',
        email: 'person@example.test',
        role: 'member',
      },
    });
    await teamCommand(workspace, ['actions'], {});
    await teamCommand(workspace, ['setup-releases', 'research'], {});
    const id = crypto.randomUUID();
    await teamCommand(workspace, ['request', id], {});
    assert.equal(requests[2].path, '/api/agent/actions');
    assert.deepEqual(requests[3].body, { action: 'team.releases', params: { slug: 'research', op: 'setup' } });
    assert.equal(requests[4].path, '/api/agent/actions/' + id);
    await teamCommand(workspace, ['mount', 'research', 'docs', 'aaaaaaaaaaaa'], { check: true });
    assert.equal(requests[5].path, '/api/agent/actions/check');
    assert.deepEqual(requests[5].body, {
      action: 'team.mount',
      params: {
        slug: 'research',
        path: 'docs',
        tendrilId: 'aaaaaaaaaaaa',
        kind: 'page',
      },
    });

    await actionCommand(workspace, ['run', 'page.delete'], { input: '{"pageId":"aaaaaaaaaaaa"}' });
    assert.equal(requests[6].path, '/api/agent/actions');
    assert.deepEqual(requests[6].body, { action: 'page.delete', params: { pageId: 'aaaaaaaaaaaa' } });

    await actionCommand(workspace, ['delegation', 'scoped'], {});
    assert.equal(requests[7].method, 'PATCH');
    assert.equal(requests[7].path, '/api/agent/delegation');
    assert.deepEqual(requests[7].body, { delegation: 'scoped' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('team and action commands validate arguments before resolving credentials or doing network work', async () => {
  const cases: [string[], Flags][] = [
    [['list', 'extra'], {}],
    [['create', 'research', 'extra'], {}],
    [['unknown'], {}],
    [['invite', 'research'], { role: 'admn' }],
    [['mount', 'research', 'notes', 'page'], { kind: 'unknown' }],
  ];
  for (const [args, flags] of cases) {
    await assert.rejects(teamCommand(fake({}), args, flags), { code: 'invalid_arguments' });
  }
  await assert.rejects(actionCommand(fake({}), ['bogus'], {}), { code: 'invalid_arguments' });
  await assert.rejects(actionCommand(fake({}), ['run', 'page.delete'], { input: 'not-json' }), { code: 'invalid_arguments' });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServerlessHostAdapter } from '../../contract/serverless.ts';
import type { ServerlessBytes, ServerlessOwnerLock } from '../../contract/serverless-types.mjs';
import { handleFor } from './serverless-fixtures.ts';
import { fake } from './helpers/fake.ts';

const id = 'c'.repeat(64);
const storage = { get: async () => null, put: async () => {} };
const base = {
  applicationId: id,
  storage,
  withLock: ((_id, work) => work()) as ServerlessOwnerLock,
  authorize: () => true,
  retainTask: () => {},
  openSession: async () => ({ session: {} }),
};
const request = (path: string, body?: unknown) =>
  new Request(`https://host.test/v1/apps/${id}/${path}`, body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) });

test('canonical 512-code-unit Unicode and scoped operation IDs pass unchanged through command and inspect', async () => {
  let seen: string | undefined;
  const adapter = createServerlessHostAdapter(fake({
    ...base,
    openSession: async () => fake({
      session: {
        async command(_name: string, input: unknown, { operationId }: { operationId: string }) {
          assert.equal(input, null);
          seen = operationId;
          return handleFor(id, operationId);
        },
        operations: {
          get: async (operationId: string) => {
            assert.equal(operationId, seen);
            return handleFor(id, operationId);
          },
        },
      },
    }),
  }));
  for (const operationId of ['界'.repeat(512), 'native_' + 'a'.repeat(64) + '_' + '界'.repeat(440)]) {
    assert.equal(operationId.length, 512);
    const response = await adapter.handleRequest(request('commands', { command: 'add', operationId, input: null }));
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { operationId: string }).operationId, operationId);
    assert.equal(seen, operationId);
    const inspect = await adapter.handleRequest(request('operations/' + encodeURIComponent(operationId)));
    assert.equal(inspect.status, 200);
    assert.equal(((await inspect.json()) as { operationId: string }).operationId, operationId);
  }
  for (const operationId of ['a'.repeat(513), 'bad\nidentity']) {
    assert.equal((await adapter.handleRequest(request('commands', { command: 'add', operationId, input: null }))).status, 400);
  }
});

test('a command result without an inspectable operation handle is an invalid session, never success', async () => {
  const adapter = createServerlessHostAdapter(fake({
    ...base,
    openSession: async () => fake({
      session: {
        command: async () => ({ materialized: async () => ({ outcome: 'accepted' }) }),
        operations: { get: async () => ({ outcome: 'rejected' }) },
      },
    }),
  }));
  const response = await adapter.handleRequest(request('commands', { command: 'add', operationId: 'original', input: null }));
  assert.equal(response.status, 202);
  const body = await response.json() as { submission: string; error: { code: string } };
  assert.equal(body.submission, 'uncertain');
  assert.equal(body.error.code, 'SERVERLESS_SESSION_INVALID');
  const inspected = await adapter.handleRequest(request('operations/original'));
  assert.equal(inspected.status, 500);
  assert.equal(((await inspected.json()) as { error: { code: string } }).error.code, 'SERVERLESS_SESSION_INVALID');
});

test('retainer is required, registered before owner work, and holds physical cleanup after the response deadline', async () => {
  assert.throws(() => createServerlessHostAdapter(fake({ ...base, retainTask: undefined })), { code: 'SERVERLESS_TASK_RETENTION_REQUIRED' });
  let finish!: (value: unknown) => void;
  let retained: Promise<unknown> | undefined;
  let retainedDone = false;
  let closed = false;
  const applied = new Promise(resolve => { finish = resolve; });
  const adapter = createServerlessHostAdapter(fake({
    ...base,
    timeoutMs: 20,
    retainTask: task => { retained = task; task.then(() => { retainedDone = true; }); },
    openSession: fake(async () => {
      assert.ok(retained);
      return {
        session: {
          command: async (_name: string, _input: unknown, { operationId }: { operationId: string }) =>
            handleFor(id, operationId, { materialized: () => applied }),
        },
        close: async () => { closed = true; },
      };
    }),
  }));
  const response = await adapter.handleRequest(request('commands', { command: 'add', operationId: 'original', input: null, wait: 'materialized' }));
  assert.equal(response.status, 202);
  assert.equal(retainedDone, false);
  assert.equal(closed, false);
  finish({ outcome: 'accepted' });
  await retained;
  assert.equal(closed, true);
  assert.equal(retainedDone, true);
});

test('retention registration failure prevents owner work', async () => {
  let opens = 0;
  const adapter = createServerlessHostAdapter(fake({
    ...base,
    retainTask: () => { throw Error('context ended'); },
    openSession: async () => { opens++; throw Error('must not open'); },
  }));
  const response = await adapter.handleRequest(request('commands', { command: 'add', operationId: 'original', input: null }));
  assert.equal(response.status, 500);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'SERVERLESS_TASK_RETENTION_FAILED');
  assert.equal(opens, 0);
});

test('authorized end-to-end workflow: command stores durably, inspect reports facts, query is canonical', async () => {
  const ops = new Map<string, ReturnType<typeof handleFor>>();
  const kv = new Map<string, ServerlessBytes>();
  const session = {
    async query() {
      return {
        applicationId: id,
        revision: { digest: 'd'.repeat(64), view: 'local', executionManifestDigest: 'e'.repeat(64), policyDigest: 'f'.repeat(64) },
        value: { count: ops.size },
      };
    },
    async command(_name: string, _input: unknown, { operationId }: { operationId: string }) {
      const handle = handleFor(id, operationId);
      ops.set(operationId, handle);
      return handle;
    },
    operations: { get: async (operationId: string) => ops.get(operationId) ?? null },
  };
  const adapter = createServerlessHostAdapter(fake({
    ...base,
    storage: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: ServerlessBytes) => { kv.set(key, value); },
      list: async () => [...kv.keys()],
    },
    authorize: (req: Request) => req.headers.get('Authorization') === 'Bearer ok',
    openSession: async () => ({ session }),
  }));
  const call = (path: string, init: RequestInit = {}) =>
    adapter.handleRequest(new Request(`https://worker.test/v1/apps/${id}/${path}`, { ...init, headers: { Authorization: 'Bearer ok' } }));
  assert.equal((await adapter.handleRequest(new Request(`https://worker.test/v1/apps/${id}/health`))).status, 401);
  const stored = await call('commands', { method: 'POST', body: JSON.stringify({ command: 'add', input: { a: 3 }, operationId: 'srv-1' }) });
  assert.equal(stored.status, 200);
  const body = await stored.json() as { submission: string; operation: { stored: boolean; operationId: string } };
  assert.equal(body.submission, 'stored');
  assert.equal(body.operation.stored, true);
  assert.equal(body.operation.operationId, 'srv-1');
  const inspected = await (await call('operations/srv-1?wait=materialized')).json() as { operation: { materialized: { outcome: string } } };
  assert.equal(inspected.operation.materialized.outcome, 'accepted');
  const queried = await (await call('query', { method: 'POST', body: JSON.stringify({ query: 'count' }) })).json() as { value: { count: number } };
  assert.deepEqual(Object.keys(queried), ['applicationId', 'revision', 'value']);
  assert.equal(queried.value.count, 1);
});

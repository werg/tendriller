import test from 'node:test';
import { present } from '../../scripts/test/helpers/present.ts';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from '../../scripts/lib/esbuild.ts';

const built = await build({
  entryPoints: [new URL('../src/agents.ts', import.meta.url).pathname],
  bundle: true,
  format: 'iife',
  globalName: 'Agents',
  platform: 'browser',
  write: false,
});

interface AgentFetchInit {
  method?: string;
  body?: string;
}

interface AgentsApi {
  onChange(cb: (snap: unknown) => void): () => void;
  snapshot(): { primary_agent_id: string | null; agents: Array<{ id: string; handle: string }>; live: Record<string, string> };
  resolveHandle(value: string): { id: string; handle: string } | null;
  reportLiveStatus(map: Record<string, string>): void;
  setPrimary(id: string): Promise<unknown>;
}

interface AgentsStoreController {
  api: AgentsApi;
  applyNotice(notice: Record<string, unknown>): void;
}

function setup({ cached = null, fetchImpl }: {
  cached?: unknown;
  fetchImpl?: (url: string, init: AgentFetchInit) => Promise<unknown>;
} = {}) {
  const storage = new Map<string, string>();
  if (cached) storage.set('tendril:agents:pg1234567890', JSON.stringify(cached));
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const context: Record<string, unknown> = {
    URL,
    location: { href: 'https://page.example/p/' },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    },
    fetch: async (url: string | URL, init: AgentFetchInit = {}) => {
      calls.push({ url: String(url), method: init.method ?? 'GET', body: init.body ? JSON.parse(present(init.body)) : null });
      if (fetchImpl) return fetchImpl(String(url), init);
      return { ok: true, status: 200, json: async () => ({ primary_agent_id: null, agents: [], can_manage: true }) };
    },
  };
  runInNewContext(built.outputFiles[0].text, context);
  const Agents = context.Agents as { createAgentsStore(config: Record<string, unknown>): AgentsStoreController };
  const controller = Agents.createAgentsStore({
    id: 'pg1234567890',
    base: '/p/',
    version: 1,
    documentPath: null,
    application: { id: 'a'.repeat(64) },
    features: { speech: null, shared_by: 'Owner' },
  });
  return { controller, api: controller.api, storage, calls };
}

test('createAgentsStore caches roster per page, resolves @handles and public keys, and merges live status', async () => {
  const aKey = 'a'.repeat(64), bKey = 'b'.repeat(64);
  const { controller, api, calls } = setup({
    cached: {
      primary_agent_id: 'ag_1',
      agents: [
        { id: 'ag_1', handle: 'atlas', bio: 'Primary', public_key: aKey, kind: 'account', is_primary: true },
        { id: 'ag_2', handle: 'reviewer', bio: 'Secondary', public_key: bKey, kind: 'account', is_primary: false },
      ],
    },
    fetchImpl: async (url, init) => {
      if (url.endsWith('_tendril/agents/primary') && init.method === 'PUT') {
        const body = JSON.parse(present(init.body)) as { agent_id: string };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            primary_agent_id: body.agent_id,
            agents: [
              { id: 'ag_1', handle: 'atlas', bio: 'Primary', public_key: aKey, kind: 'account', is_primary: body.agent_id === 'ag_1' },
              { id: 'ag_2', handle: 'reviewer', bio: 'Secondary', public_key: bKey, kind: 'account', is_primary: body.agent_id === 'ag_2' },
            ],
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ primary_agent_id: 'ag_1', agents: [], can_manage: true }) };
    },
  });

  const events: unknown[] = [];
  const off = api.onChange(snap => events.push(snap));

  assert.equal(api.snapshot().primary_agent_id, 'ag_1');
  assert.equal(api.resolveHandle('@ATLAS')?.id, 'ag_1');
  assert.equal(api.resolveHandle(bKey)?.handle, 'reviewer');
  assert.equal(api.resolveHandle('unknown'), null);

  api.reportLiveStatus({ [aKey]: 'online', [bKey]: 'offline' });
  assert.equal(api.snapshot().live[aKey], 'online');
  assert.equal(events.length, 1);

  await api.setPrimary('ag_2');
  assert.equal(calls.at(-1)?.method, 'PUT');
  assert.deepEqual(calls.at(-1)?.body, { agent_id: 'ag_2' });
  assert.equal(api.snapshot().primary_agent_id, 'ag_2');

  controller.applyNotice({
    type: 'agents',
    version: 1,
    primary_agent_id: 'ag_1',
    agents: [
      { id: 'ag_1', handle: 'atlas', bio: 'Primary', public_key: aKey, kind: 'account', is_primary: true },
    ],
  });
  assert.equal(api.snapshot().agents.length, 1);
  assert.equal(api.snapshot().primary_agent_id, 'ag_1');
  off();
});

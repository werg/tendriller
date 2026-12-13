import { expect, it } from 'vitest';
import { api, create, inDO, req } from './helpers';
import { selectedApplication } from '../src/application';

it('creates an independent stable application identity', async () => {
  const h = await create();
  expect(h.application.id).toMatch(/^[0-9a-f]{64}$/); expect(h.application.id).not.toContain(h.id);
  expect(await inDO(h.id, t => selectedApplication(t))).toEqual(h.application);
  await inDO(h.id, t => { t.ctx.abort('Stable identity restart'); }).catch(() => {});
  expect(await inDO(h.id, t => selectedApplication(t))).toEqual(h.application);
  const other = await create(); expect(other.application.id).not.toBe(h.application.id);
});
it('keeps a supplied application identity through creation and serving', async () => {
  const application = { id: '12'.repeat(32) }, h = await create({ application });
  expect(h.application).toEqual(application);
  const created = h as unknown as { next_step: string; api: string; claimed: boolean };
  expect(created.api).toBe(`https://tendriller.dev/api/agent/pages/${h.id}`); expect(created.claimed).toBe(false);
  expect(created.next_step).toContain('claims this page and this agent');
  const html = await (await req(h.page_url)).text();
  const configuration = JSON.parse(/window\.__TENDRIL__=(.*?);<\/script>/.exec(html)![1]);
  expect(configuration.application).toEqual(application); expect(configuration).not.toHaveProperty('ws');
});
it('has no hosted application, peer relay, workflow or unsigned code mutation path', async () => {
  const h = await create();
  for (const [method, path] of [['GET', 'events'], ['GET', 'events/socket'], ['GET', 'state'], ['POST', 'application/commands'],
    ['POST', 'streams'], ['POST', 'uploads'], ['GET', 'members'], ['GET', 'records'], ['POST', 'publications'],
    ['POST', 'publications/rollback'], ['POST', 'workflows/module/command'], ['POST', 'wake/probe'], ['POST', 'mcp']])
    expect((await api(h, method, path)).status, path).toBe(404);
  expect((await req(h.page_url + '_tendril/ws', { headers: { Upgrade: 'websocket' } })).status).toBe(404);
  expect(await inDO(h.id, t => ({ sockets: t.ctx.getWebSockets().length,
    tables: t.db.all("SELECT name FROM sqlite_schema WHERE name IN ('state','events','application_changes','record_log_entries','devices','socket_tickets','stream_records','workflow_receipts')") })))
    .toEqual({ sockets: 0, tables: [] });
  // The host has no peer service besides the ICE policy and the call SFU's control plane.
  for (const path of ['peers/bootstrap', 'peers/discovery/read', 'peers/discovery/watch', 'peers/invitations', 'peers/rendezvous', 'peers/relay', 'peers/sfu/unknown'])
    expect((await api(h, 'GET', path)).status, path).toBe(404);
  expect((await api(h, 'POST', 'peers/ice')).status).toBe(200);
  expect((await api(h, 'GET', 'peers/sfu/room')).status).toBe(200);
});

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
  const created = h as unknown as { api: string; claimed: boolean };
  expect(created.api).toBe(`https://tendriller.dev/api/agent/pages/${h.id}`); expect(created.claimed).toBe(false);
  const html = await (await req(h.page_url)).text();
  const configuration = JSON.parse(/window\.__TENDRIL__=(.*?);<\/script>/.exec(html)![1]!);
  expect(configuration.application).toEqual(application); expect(configuration).not.toHaveProperty('ws');
});

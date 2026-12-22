import { env } from 'cloudflare:workers';
import { it, expect, vi } from 'vitest';
import { encodeLogWire, decodeLogWire } from '@chronolog/peer-session/log-service';
import { encodeCasNode, computeCasHash } from '@chronolog/peer-session/kernel';
import { create, inDO, req } from './helpers';
import { cancelAnonymousCreation, releaseAnonymousCreation, reopenAnonymousCreation, reserveAnonymousCreation, statusAnonymousCreation } from '../src/creation-gate';
import { recordDoUsage, usageSample } from '../src/do-quotas';
import { PLANS } from '../src/billing/plans';
import { clearIsolateCaches } from '../src/isolate-cache';
import { writeBudgetOf, admitWrites, WRITE_BUDGET } from '../src/traffic-budget';
import { createPureR2LogStore, INLINE_BYTES } from '../src/log-r2-store';
import { route } from '../src/router';
import { handleHomeAccountRequest } from '../src/home-account-api';
import { pageIconUrl } from '../src/page-icon';
import type { Env } from '../src/env';

const noWake = () => ({ get: vi.fn(() => { throw Error('unexpected DO call'); }), idFromName: (s: string) => s });

it('counts SQLite writes including metadata and enforces the write burst with Retry-After', async () => {
  const h = await create();
  await inDO(h.id,t => {
    const before = t.db.rowsWritten;
    t.db.set('meter_test', 1);
    t.db.run('UPDATE meta SET v=? WHERE k=?','2','meter_test');
    const written = t.db.rowsWritten - before;
    expect(written).toBeGreaterThanOrEqual(2);
    const budget = writeBudgetOf(t);
    budget.charge('test',WRITE_BUDGET.perPrincipal.burst,0);
    expect(() => admitWrites(budget,'test',0)).toThrow(expect.objectContaining({ status:429, code:'write_budget_exhausted',headers:{'Retry-After':'1'} }));
    expect(() => admitWrites(budget,'test',201)).not.toThrow();
  });
  expect((await req(h.page_url+'_tendril/info')).headers.get('Server-Timing')).toMatch(/do-ops;desc="r=\d+,w=\d+"/);
});

it('serializes competing creations in D1', async () => {
  await env.ACCOUNTS.prepare('DELETE FROM anonymous_creations').run();
  const e = { ...env, PUBLIC_UNCLAIMED_CAP:'1', PUBLIC_CREATIONS_PER_HOUR:'2' } as unknown as Env;
  const ids = ['aaaaaaaaaaaa','bbbbbbbbbbbb'];
  const replies = await Promise.all(ids.map(id => reserveAnonymousCreation(e,id)));
  expect(replies.map(r => r.status).sort()).toEqual([200,503]);
  const first = replies[0].ok ? ids[0] : ids[1], other = first === ids[0] ? ids[1] : ids[0];
  await releaseAnonymousCreation(e,first);
  expect((await reserveAnonymousCreation(e,other)).ok).toBe(true);
  expect((await reopenAnonymousCreation(e,first)).status).toBe(503);
  await releaseAnonymousCreation(e,other);
  expect((await reserveAnonymousCreation(e,'cccccccccccc')).status).toBe(503);
  await reopenAnonymousCreation(e,first); await cancelAnonymousCreation(e,first);
  expect(await (await statusAnonymousCreation(e,first)).json()).toEqual({state:'absent'});
  await env.ACCOUNTS.prepare('INSERT INTO anonymous_creations(id,ts,released) VALUES(?,0,1)').bind('dddddddddddd').run();
  await reserveAnonymousCreation(e,first);
  expect(await (await statusAnonymousCreation(e,'dddddddddddd')).json()).toEqual({state:'absent'});
});

it('flushes daily account and global deltas and rejects the next over-quota request before opening a page stub', async () => {
  const h = await create(), daily = PLANS.free.quotas.doDailyRequests!;
  await inDO(h.id,async t => {
    const host = {env:{ ...t.env, DO_GLOBAL_DAILY_ROWS_READ:'100' },ctx:t.ctx};
    await recordDoUsage(host,h.account!,{requests:daily, rowsRead:100, rowsWritten:30});
  });
  const global = await env.ACCOUNTS.prepare("SELECT requests,rows_read,rows_written FROM account_daily_do_usage WHERE account_id='__global__'").first();
  expect(global).toEqual({requests:daily,rows_read:100,rows_written:30});
  clearIsolateCaches();
  const ns = noWake();
  const res = await route(new Request(h.page_url+'_tendril/info'),{ ...env,TENDRIL:ns } as unknown as Env);
  expect(res.status).toBe(429); expect(Number(res.headers.get('Retry-After'))).toBeGreaterThan(0);
  const body429 = await res.json() as { error: { code: string; scope: string; metric: string; used: number; limit: number; actionUrl: string } };
  expect(body429).toMatchObject({
    error: {
      code: 'do_daily_quota_exceeded',
      scope: 'account',
      metric: 'do_daily_requests',
      limit: daily,
      actionUrl: '/_tendril/manage',
    },
  });
  expect(body429.error.used).toBeGreaterThanOrEqual(daily);
  expect(ns.get).not.toHaveBeenCalled();
  const globalOnly = {...env, TENDRIL:ns, DO_GLOBAL_DAILY_ROWS_READ:'100'} as unknown as Env;
  const unowned = h.page_url.replace(h.id,'aaaaaaaaaaaa');
  expect((await route(new Request(unowned+'_tendril/info'),globalOnly)).status).toBe(429);
  expect(ns.get).not.toHaveBeenCalled();
});

it('counts small usage by sampling: few rows, and the right total', async () => {
  const h = await create(), account = crypto.randomUUID();
  // An even spread of draws stands in for chance: what is written adds up to what was used
  let draw = 0;
  const { random } = usageSample;
  usageSample.random = () => (draw++ * 0.618034) % 1;
  let rows = 0;
  try {
    await inDO(h.id, async t => {
      const db = t.env.ACCOUNTS;
      const host = { ctx: t.ctx, env: { ...t.env, ACCOUNTS: { prepare: (sql: string) => { rows++; return db.prepare(sql); } } as unknown as D1Database } };
      for (let i = 0; i < 2_000; i++) await recordDoUsage(host, account, { requests: 1, rowsRead: 12, rowsWritten: 1 });
    });
  } finally { usageSample.random = random; }
  const total = await env.ACCOUNTS.prepare('SELECT requests, rows_read, rows_written FROM account_daily_do_usage WHERE account_id=?').bind(account).first<Record<string, number>>();
  for (const [name, used] of [['requests', 2_000], ['rows_read', 24_000], ['rows_written', 2_000]] as const) {
    expect(Math.abs(total![name]! - used) / used, name).toBeLessThan(0.05);
  }
  expect(rows).toBeLessThan(100);
});

it('attaches X-Tendril-Quota-Warning at 80% and 95% before blocking at 100%', async () => {
  const daily = PLANS.free.quotas.doDailyRequests!;
  const h = await create();
  await inDO(h.id, async t => {
    const host = { env: t.env, ctx: t.ctx };
    await recordDoUsage(host, h.account!, { requests: Math.ceil(daily * 0.83), rowsRead: 100, rowsWritten: 10 });
  });
  clearIsolateCaches();
  const res80 = await req(h.page_url + '_tendril/info');
  expect(res80.status).toBe(200);
  const warn80 = res80.headers.get('X-Tendril-Quota-Warning') ?? '';
  expect(warn80).toContain('level=80');
  expect(warn80).toContain('metric=do_daily_requests');
  expect(warn80).toContain(`limit=${daily}`);

  await inDO(h.id, async t => {
    const host = { env: t.env, ctx: t.ctx };
    await recordDoUsage(host, h.account!, { requests: Math.ceil(daily * 0.13), rowsRead: 0, rowsWritten: 0 });
  });
  clearIsolateCaches();
  const res95 = await req(h.page_url + '_tendril/info');
  expect(res95.status).toBe(200);
  const warn95 = res95.headers.get('X-Tendril-Quota-Warning') ?? '';
  expect(warn95).toContain('level=95');
});

it('reads CAS and markers after eviction without touching the old SQLite log table', async () => {
  const h=await create(), data=new Uint8Array([33]), hash=computeCasHash(data,[]), encoded=encodeCasNode(data,[]);
  await inDO(h.id,async t=>{
    const before=[t.db.rowsRead,t.db.rowsWritten];
    const make=()=>createPureR2LogStore(t.env,h.id,'casStore');
    await make().putMany!([{key:`cas/pub/${hash}`,value:encoded},{key:`log/test/c/${hash}`,value:Uint8Array.of(1)}]);
    expect(await make().get(`cas/pub/${hash}`)).toEqual(encoded);
    expect(await make().get('cas/priv/absent')).toBeNull();
    expect([t.db.rowsRead,t.db.rowsWritten]).toEqual(before);
  });
});

it('serves sw.js and subsequent verified icon reads with zero page wakes', async () => {
  const h = await create(), url = new URL(await inDO(h.id,t => pageIconUrl(t)), h.page_url);
  const ns = noWake(), e = {...env,TENDRIL:ns} as unknown as Env;
  const sw = await route(new Request(h.page_url+'_tendril/sw.js'),e);
  expect(sw.status).toBe(200); expect(sw.headers.get('Service-Worker-Allowed')).toBe(new URL(h.page_url).pathname);
  const first = await route(new Request(url),env); expect(first.status).toBe(200);
  const again = await route(new Request(url),e);
  expect(again.status).toBe(200); expect(await again.text()).toBe(await first.text());
  expect(again.headers.get('Cache-Control')).toContain('immutable'); expect(ns.get).not.toHaveBeenCalled();
});

it('constructs the authorized Home overview from a synced D1 summary without page stubs', async () => {
  const h = await create();
  await env.ACCOUNTS.prepare("INSERT INTO home_tendrils(scope_kind,scope_id,tendril_id,set_by_account,updated_at) VALUES('account',?,?,?,?)").bind(h.account,h.id,h.account,Date.now()).run();
  await inDO(h.id,async t => {
    const ns = noWake(), original = t.env.TENDRIL;
    t.env.TENDRIL = ns as unknown as DurableObjectNamespace;
    try {
      const req = new Request(h.page_url+'_tendril/account/overview');
      const result = await handleHomeAccountRequest(t,req,new URL(req.url),'account/overview',{
        kind:'page',role:'owner',name:'owner',accountId:h.account!,linkId:'l_main',sessionHash:null,
      });
      expect(await result.json()).toMatchObject({pages:[{id:h.id,summary:{page_url:h.page_url}}]});
      expect(ns.get).not.toHaveBeenCalled();
    } finally { t.env.TENDRIL = original; }
  });
});

it('a warm log transaction reads only the current manifest and sees another writer replace or delete a body', async () => {
  const calls: string[] = [];
  const files = {
    get: (name: string) => { calls.push(name); return env.FILES.get(name); },
    put: env.FILES.put.bind(env.FILES),
    delete: env.FILES.delete.bind(env.FILES),
  };
  const tid = crypto.randomUUID();
  const writer = createPureR2LogStore(env, tid);
  const reader = createPureR2LogStore({ ...env, FILES: files } as unknown as Env, tid);
  const body = new Uint8Array(8192).fill(13);
  await writer.put('head', body);
  const first = await reader.get('head');
  expect(first).toEqual(body);
  first![0] = 77;
  calls.length = 0;
  expect(await reader.get('head')).toEqual(body);
  expect(calls).toEqual([`t/${tid}/log-store/manifest`]);
  await writer.put('head', body.fill(21));
  expect(await reader.get('head')).toEqual(body);
  await writer.delete!('head');
  expect(await reader.get('head')).toBeNull();
});

it('packs small writes into bounded leaves and reads across a split after a refused update', async () => {
  const tid = crypto.randomUUID();
  const base = `t/${tid}/log-store/`;
  const store = createPureR2LogStore(env, tid);
  const items = Array.from({ length: 18 }, (_, i) => ({
    key: String(i).padStart(2, '0'), value: new Uint8Array(2048).fill(i),
  }));
  await store.putMany!(items);
  const listed = await env.FILES.list({ prefix: base });
  // Two logical leaves fit in one immutable pack, with no per-value objects.
  expect(listed.objects.map(o => o.key.replace(base, '').split('/')[0])).toEqual(['index', 'manifest']);
  const pack = await (await env.FILES.get(listed.objects[0]!.key))!.json<unknown[][]>();
  expect(pack.map(leaf => leaf.length)).toEqual([17, 1]);
  const end = items[17]!;
  expect(await store.compareAndSwap!(end.key, Uint8Array.of(0), Uint8Array.of(1))).toBe(false);
  expect(await store.getMany!(items.map(i => i.key))).toEqual(items.map(i => i.value));
  await store.delete!(end.key);
  expect(await store.keys!('')).toEqual(items.slice(0, -1).map(i => i.key));
});

it('first concurrent readers of a committed log need only the manifest in the writing isolate', async () => {
  const calls: string[] = [];
  const files = {
    get: (name: string) => { calls.push(name); return env.FILES.get(name); },
    put: env.FILES.put.bind(env.FILES),
    delete: env.FILES.delete.bind(env.FILES),
  };
  const tid = crypto.randomUUID();
  const bucket = { ...env, FILES: files } as unknown as Env;
  const manifest = `t/${tid}/log-store/manifest`;
  const writer = createPureR2LogStore(bucket, tid);
  const extSize = INLINE_BYTES + 1;
  const bytes = new Uint8Array(extSize).fill(13);
  await writer.putMany!([{key:'body', value:bytes}, {key:'small', value:Uint8Array.of(7)}]);
  bytes.fill(0);
  calls.length = 0;
  const reads = await Promise.all(Array.from({ length: 8 }, () =>
    createPureR2LogStore(bucket, tid).getMany!(['body', 'small'])));
  expect(calls).toEqual(Array(8).fill(manifest));
  for (const [body, small] of reads) {
    expect(body?.length).toBe(extSize);
    expect(body?.every(b => b === 13)).toBe(true);
    expect(small).toEqual(Uint8Array.of(7));
    body![0] = 77;
    small![0] = 88;
  }
  // Another bucket binding must populate its own cache.
  calls.length = 0;
  const cold = createPureR2LogStore({ ...env, FILES: { ...files } } as unknown as Env, tid);
  expect((await cold.get('body'))?.[0]).toBe(13);
  expect(calls).toHaveLength(3);
  await cold.put('body', Uint8Array.of(21));
  expect(await writer.get('body')).toEqual(Uint8Array.of(21));
});

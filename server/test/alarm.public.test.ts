import { expect, it } from 'vitest';
import { advance, api, create, inDO } from './helpers';
import { DAY } from '../src/limits';

it('leaves failed maintenance to the alarm retry and reconciles pending deadlines after recovery', async () => {
  const page = await create({ listener: false });
  const procDue = Date.now() + 120_000;
  expect((await api(page, 'POST', 'proc-deadline', { nextDeadlineMs: procDue })).status).toBe(200);
  {
    await inDO(page.id, async t => {
      const due = t.now() - 1000;
      t.db.set('next_cleanup', due);
      // Direct handler invocation below simulates the runtime consuming its alarm.
      await t.ctx.storage.deleteAlarm();
      const writes: number[] = [];
      const setAlarm = t.ctx.storage.setAlarm.bind(t.ctx.storage), reconcile = t.reconcileStorage;
      t.ctx.storage.setAlarm = async (at, options) => { writes.push(Number(at)); await setAlarm(at, options); };
      t.reconcileStorage = async () => {
        // Requests may schedule work while maintenance has yielded. The handler
        // must release suppression after failure and reconcile it on recovery.
        await Promise.resolve();
        t.scheduleAlarm();
        throw new Error('Injected reconciliation outage');
      };
      try {
        await expect(t.alarm()).rejects.toThrow('Injected reconciliation outage');
        expect(t.db.get('next_cleanup', 0)).toBe(due);
        expect(writes).toEqual([]);
        expect(await t.ctx.storage.getAlarm()).toBeNull();
        t.reconcileStorage = reconcile;
        await t.alarm();
        expect(t.db.get('next_cleanup', 0)).toBeGreaterThan(t.now());
        const pending = procDue - t.skew;
        expect(writes).toEqual([pending]);
        expect(await t.ctx.storage.getAlarm()).toBe(pending);
      } finally { t.ctx.storage.setAlarm = setAlarm; t.reconcileStorage = reconcile; }
    });
  }
});

it.each(['account deletion', 'admission release'] as const)('does not suppress alarm retry if %s fails during destruction', async failure => {
  const page = await create({ listener: false, claim: false });
  await advance(page.id, DAY + 1);
  await inDO(page.id, async t => {
    await t.ctx.storage.deleteAlarm();
    const accounts = t.env.ACCOUNTS;
    const setAlarm = t.ctx.storage.setAlarm.bind(t.ctx.storage), deleteAlarm = t.ctx.storage.deleteAlarm.bind(t.ctx.storage);
    let writes = 0, deletes = 0;
    t.ctx.storage.setAlarm = async (at, options) => { writes++; await setAlarm(at, options); };
    t.ctx.storage.deleteAlarm = async options => { deletes++; await deleteAlarm(options); };
    t.env.ACCOUNTS = new Proxy(accounts, { get(target, key) {
      if (key === 'prepare') return (query: string) => {
        if (failure === 'account deletion' ? query === 'DELETE FROM tendrils WHERE id = ?' : query.startsWith('UPDATE anonymous_creations')) {
          throw new Error(`Injected ${failure} outage`);
        }
        return accounts.prepare(query);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    try {
      await expect(t.alarm()).rejects.toThrow(`Injected ${failure} outage`);
      expect(writes).toBe(0); expect(deletes).toBe(0);
      expect(t.exists()).toBe(true);
      t.env.ACCOUNTS = accounts;
      await t.alarm();
      expect(t.exists()).toBe(false);
      expect(writes).toBe(0); expect(deletes).toBe(1);
      expect(await t.ctx.storage.getAlarm()).toBeNull();
    } finally {
      t.env.ACCOUNTS = accounts;
      t.ctx.storage.setAlarm = setAlarm; t.ctx.storage.deleteAlarm = deleteAlarm;
    }
  });
});

it('observes retained alarm state after final deadline persistence fails', async () => {
  const page = await create({ listener: false, claim: false });
  await inDO(page.id, async t => {
    // A pending retry exposes the original alarm timestamp. Retain the real
    // stored timestamp here while directly invoking the failed handler.
    const retained = await t.ctx.storage.getAlarm();
    expect(retained).not.toBeNull();
    t.db.set('next_cleanup', t.now() + 2 * DAY);
    const setAlarm = t.ctx.storage.setAlarm.bind(t.ctx.storage), getAlarm = t.ctx.storage.getAlarm.bind(t.ctx.storage);
    const waitUntil = t.ctx.waitUntil.bind(t.ctx), pending: Promise<unknown>[] = [];
    let writes = 0, reads = 0;
    t.ctx.storage.setAlarm = async (at, options) => {
      writes++;
      if (writes === 1) throw new Error('Injected alarm write outage');
      await setAlarm(at, options);
    };
    t.ctx.storage.getAlarm = async options => { reads++; return getAlarm(options); };
    t.ctx.waitUntil = work => { pending.push(work); waitUntil(work); };
    try {
      await expect(t.alarm()).rejects.toThrow('Injected alarm write outage');
      t.scheduleAlarm();
      await Promise.all(pending);
      expect(reads).toBe(1);
      expect(writes).toBe(1);
      expect(await getAlarm()).toBe(retained);
      await t.alarm();
      expect(writes).toBe(2);
      expect(await getAlarm()).toBe(t.expiresAt()! - t.skew);
    } finally {
      t.ctx.storage.setAlarm = setAlarm; t.ctx.storage.getAlarm = getAlarm; t.ctx.waitUntil = waitUntil;
    }
  });
});

it('schedules, replaces, cancels and consumes a single opaque proc deadline per agent', async () => {
  const page = await create({ listener: false });
  const schedule = (nextDeadlineMs: unknown) => api(page, 'POST', 'proc-deadline', { nextDeadlineMs });
  for (const bad of [-1, 1.5, '123', undefined]) expect((await schedule(bad)).status).toBe(400);
  const due = Date.now() + 120_000;
  expect((await schedule(due + 60000)).status).toBe(200);
  expect((await schedule(due)).status).toBe(200);
  await inDO(page.id, async t => {
    expect(await t.ctx.storage.getAlarm()).toBe(due - t.skew);
    const rows = t.db.get<{ at: number }[]>('proc_deadlines', []);
    expect(rows).toHaveLength(1);
    const first = rows[0]!;
    expect(first.at).toBe(due);
    expect(Object.keys(first).sort()).toEqual(['agentId', 'at', 'revision']);
  });
  expect((await schedule(null)).status).toBe(200);
  await inDO(page.id, async t => { expect(t.db.get('proc_deadlines', [])).toEqual([]); });
  expect((await schedule(due)).status).toBe(200);
  await advance(page.id, 180_000);
  await inDO(page.id, async t => {
    await t.ctx.storage.deleteAlarm();
    await t.alarm();
    expect(t.db.get('proc_deadlines', [])).toEqual([]);
    expect(await t.ctx.storage.getAlarm()).toBeGreaterThan(Date.now());
  });
});

it('cleans a page in use daily and one nobody uses monthly, until it is used again', async () => {
  const page = await create({ listener: false });
  const next = () => inDO(page.id, t => t.db.get<number>('next_cleanup', 0) - t.now());
  expect((await api(page, 'GET', '')).status).toBe(200);
  await inDO(page.id, t => t.cleanup());
  expect(await next()).toBeLessThanOrEqual(DAY);
  await advance(page.id, 3 * DAY);
  await inDO(page.id, t => t.cleanup());
  expect(await next()).toBeGreaterThan(20 * DAY);
  expect((await api(page, 'GET', '')).status).toBe(200);
  expect(await next()).toBeLessThanOrEqual(DAY);
  await inDO(page.id, async t => { expect(await t.ctx.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + DAY); });
});

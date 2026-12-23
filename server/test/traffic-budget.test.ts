import { describe, expect, it, vi } from 'vitest';
import { admitPageTraffic, createControlLane, TRAFFIC_RETRY_AFTER_SECONDS } from '../src/traffic-budget';

function rate(success: boolean) {
  return { limit: vi.fn(async () => ({ success })) } as unknown as RateLimit;
}

describe('page and account traffic budgets', () => {
  it('counts an unclaimed page against its page budget only', async () => {
    const PAGE_RATE = rate(true), ACCOUNT_RATE = rate(true);
    await admitPageTraffic({ PAGE_RATE, ACCOUNT_RATE }, 'page-a', null);
    expect(PAGE_RATE.limit).toHaveBeenCalledWith({ key: 'page-a' });
    expect(ACCOUNT_RATE.limit).not.toHaveBeenCalled();
  });

  it('counts owned pages against a shared owner budget', async () => {
    const PAGE_RATE = rate(true), ACCOUNT_RATE = rate(true);
    await admitPageTraffic({ PAGE_RATE, ACCOUNT_RATE }, 'page-a', 'owner-1');
    await admitPageTraffic({ PAGE_RATE, ACCOUNT_RATE }, 'page-b', 'owner-1');
    expect(PAGE_RATE.limit).toHaveBeenCalledWith({ key: 'page-b' });
    expect(ACCOUNT_RATE.limit).toHaveBeenCalledTimes(2);
    expect(ACCOUNT_RATE.limit).toHaveBeenLastCalledWith({ key: 'owner-1' });
  });

  it('stops at the page budget before charging the account budget', async () => {
    const PAGE_RATE = rate(false), ACCOUNT_RATE = rate(true);
    await expect(admitPageTraffic({ PAGE_RATE, ACCOUNT_RATE }, 'page-a', 'owner-1')).rejects.toMatchObject({ status: 429, code: 'page_rate_limited' });
    expect(ACCOUNT_RATE.limit).not.toHaveBeenCalled();
  });

  it('rejects exhausted account budgets', async () => {
    await expect(admitPageTraffic({ PAGE_RATE: rate(true), ACCOUNT_RATE: rate(false) }, 'page-a', 'owner-1'))
      .rejects.toMatchObject({ status: 429, code: 'account_rate_limited' });
  });
});

describe('the control lane', () => {
  it('admits a control sync the page budget refused, within per-principal and per-page allowances', async () => {
    const lane = createControlLane({ perPrincipal: { burst: 2, refillMs: 1_000 }, page: { burst: 3, refillMs: 500 } });
    const env = { PAGE_RATE: rate(false), ACCOUNT_RATE: rate(true) };
    const claim = (principal: string, now: number) => ({ lane, principal, now });
    await admitPageTraffic(env, 'page-a', 'owner-1', claim('account:a', 0));
    await admitPageTraffic(env, 'page-a', 'owner-1', claim('account:a', 0));
    // The principal's own allowance is spent; it refills one token per second.
    await expect(admitPageTraffic(env, 'page-a', 'owner-1', claim('account:a', 0))).rejects.toMatchObject({ status: 429, code: 'page_rate_limited', headers: { 'Retry-After': '1' } });
    // Another principal still passes, until the page-wide allowance runs out.
    await admitPageTraffic(env, 'page-a', 'owner-1', claim('account:b', 0));
    await expect(admitPageTraffic(env, 'page-a', 'owner-1', claim('account:c', 0))).rejects.toMatchObject({ status: 429 });
    await admitPageTraffic(env, 'page-a', 'owner-1', claim('account:a', 1_000));
    // Generic traffic gets no lane and carries the generic Retry-After.
    await expect(admitPageTraffic(env, 'page-a', 'owner-1')).rejects.toMatchObject({ status: 429, headers: { 'Retry-After': String(TRAFFIC_RETRY_AFTER_SECONDS) } });
  });

  it('never spends the lane while the generic budget admits the request', async () => {
    const lane = { take: vi.fn(() => 0) };
    await admitPageTraffic({ PAGE_RATE: rate(true), ACCOUNT_RATE: rate(true) }, 'page-a', 'owner-1', { lane, principal: 'account:a' });
    expect(lane.take).not.toHaveBeenCalled();
  });
});

describe('storage read budget', () => {
  const limits = { perPrincipal: { burst: 1000, refillMs: 10 }, page: { burst: 3000, refillMs: 5 } };

  it('lets a burst through, then refuses a principal in read debt until refill repays it', async () => {
    const { createReadBudget, admitReads } = await import('../src/traffic-budget');
    const budget = createReadBudget(limits);
    expect(budget.wait('agent:a', 0)).toBe(0);
    budget.charge('agent:a', 1200, 0);
    // 200 rows of debt at 10 ms per row: 2 s (plus one row) before the next request.
    expect(budget.wait('agent:a', 0)).toBe(2010);
    expect(() => admitReads(budget, 'agent:a', 0)).toThrow(expect.objectContaining({ status: 429, code: 'read_budget_exhausted' }));
    expect(budget.wait('agent:b', 0), 'another principal is unaffected').toBe(0);
    expect(budget.wait('agent:a', 2010)).toBe(0);
  });

  it('bounds the whole page across principals', async () => {
    const { createReadBudget } = await import('../src/traffic-budget');
    const budget = createReadBudget(limits);
    for (let i = 0; i < 4; i++) budget.charge(`ip:${i}`, 900, 0);
    expect(budget.wait('ip:fresh', 0)).toBeGreaterThan(0);
    expect(budget.charged).toBe(3600);
  });

  it('caps a steady retry loop at the refill rate', async () => {
    const { createReadBudget } = await import('../src/traffic-budget');
    const budget = createReadBudget(limits);
    // A client retrying every second, each request reading 300 rows: 300 rows/s against a 100 rows/s refill.
    let served = 0;
    for (let t = 0; t < 600_000; t += 1000) {
      if (budget.wait('agent:loop', t) > 0) continue;
      served++;
      budget.charge('agent:loop', 300, t);
    }
    // Ten minutes at 100 rows/s refill plus the 1000-row burst: about 60,000 / 300 requests.
    expect(served).toBeLessThanOrEqual(Math.ceil((60_000 + 1000) / 300) + 1);
    expect(served).toBeGreaterThan(150);
  });

  it('holds a client whose every request reads much to the refill rate', async () => {
    const { createReadBudget } = await import('../src/traffic-budget');
    const large = { perPrincipal: { burst: 100_000, refillMs: 10 }, page: { burst: 1_000_000, refillMs: 1 } };
    const budget = createReadBudget(large);
    let rows = 0;
    for (let t = 0; t < 3_600_000; t += 1000) {
      if (budget.wait('agent:loop', t) > 0) continue;
      rows += 90_000;
      budget.charge('agent:loop', 90_000, t);
    }
    // An hour at 100 rows a second, the burst, and the request that overdrew it
    expect(rows).toBeLessThanOrEqual(3_600 * 100 + large.perPrincipal.burst + 90_000);
    expect(rows).toBeGreaterThanOrEqual(3_600 * 100);
  });
});

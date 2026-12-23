import { describe, expect, it, vi } from 'vitest';
import { admitPageTraffic, createControlLane, TRAFFIC_RETRY_AFTER_SECONDS } from '../src/traffic-budget';

function rate(success: boolean) {
  return { limit: vi.fn(async () => ({ success })) } as unknown as RateLimit;
}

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

});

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

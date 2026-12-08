import { describe, expect, it } from 'vitest';
import { TtlCache } from '../src/isolate-cache';

describe('isolate TTL cache', () => {
  it('forgets one key in every scope without dropping other keys', async () => {
    const cache = new TtlCache<string>(60_000);
    const scope = {};
    await cache.get('a', async () => 'A', scope);
    await cache.get('b', async () => 'B', scope);
    await cache.get('a', async () => 'A0');
    cache.delete('a');
    expect(cache.peek('a', scope)).toBeUndefined();
    expect(cache.peek('a')).toBeUndefined();
    expect(cache.peek('b', scope)).toBe('B');
  });

  it('does not cache a load that a delete overtook', async () => {
    const cache = new TtlCache<string>(60_000);
    let release!: () => void;
    const pending = cache.get('k', () => new Promise<string>(resolve => { release = () => resolve('stale'); }));
    cache.delete('k');
    release();
    expect(await pending).toBe('stale');
    expect(cache.peek('k')).toBeUndefined();
  });
});

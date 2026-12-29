// Small settled answers that a data center's isolates share. A visit's parallel requests land on many
// isolates, so what one of them keeps in memory rarely answers the next. The Cache API costs nothing per
// use, and its keys here are in a named cache at a path no route serves (see immutable-cache.ts).
import type { Env } from './env';

const NAME = 'tendriller-shared-answers-v1';
interface Kept<T> { at: number; until: number; value: T }

const keyOf = (env: Env, key: string) => new Request(new URL('/_tendril/_shared/v1/' + encodeURIComponent(key), env.PUBLIC_BASE));

/** The answer kept under `key`, while it lasts by the caller's clock. An unavailable cache answers nothing. */
export async function coloRead<T>(env: Env, key: string, now: number): Promise<Kept<T> | null> {
  try {
    const hit = await (await caches.open(NAME)).match(keyOf(env, key));
    if (!hit) return null;
    const kept = await hit.json<Kept<T>>();
    return kept.until > now ? kept : null;
  } catch { return null; }
}

export async function coloWrite<T>(env: Env, key: string, value: T, now: number, until: number): Promise<void> {
  try {
    await (await caches.open(NAME)).put(keyOf(env, key), new Response(JSON.stringify({ at: now, until, value } satisfies Kept<T>),
      { headers: { 'Cache-Control': `max-age=${Math.max(1, Math.ceil((until - now) / 1000))}`, 'Content-Type': 'application/json' } }));
  } catch { /* It is asked for again */ }
}

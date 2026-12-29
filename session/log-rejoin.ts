// A new device's join is dated when the device writes it. If it reaches the log service a moment
// late (a slow phone, a lost answer) while others change who may do what, their devices have closed
// that time already: the service takes the join, and nobody else ever counts it. The device then
// believes that it is in, and no one gives it a key. It joins again, with a fresh date.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import { mark } from './timeline.ts';

/**
 * How long a member waits for its first key before it joins again. The page's host answers a join
 * with the keys where it keeps one (central access): then none is on its way. Otherwise a person's
 * device or an agent sends them, if one is there at all: one more join is enough.
 */
export const JOIN_AGAIN_MS = Object.freeze({ central: Object.freeze([1_500, 5_000, 15_000]), others: Object.freeze([12_000]) });

type RejoiningApp = Pick<LogApplicationSession, 'status' | 'isMember' | 'holdsGroup' | 'keyrings' | 'session'>;

/** Whether this member is in groups of the page and holds no key of any of them. */
export function lacksEveryKey(app: RejoiningApp): boolean {
  const groups = [...(app.session.authority?.latest().registers.groups ?? new Map())].filter(([group]) => app.holdsGroup(group));
  return groups.length > 0 && groups.every(([group, g]) => [...g.epochs.keys()].every(epoch => app.session.getGroupKey(group, epoch) === null));
}

/** Joins again (`join`) while this member has never got a key. Ends by itself with the first key, the last try or the page; throws if the last try failed. */
export async function joinAgainWithoutKeys(
  app: RejoiningApp,
  join: () => Promise<unknown>,
  { waits = JOIN_AGAIN_MS, wait = (ms: number) => new Promise<void>(resolve => { (setTimeout(resolve, ms) as { unref?: () => void }).unref?.(); }) }: {
    readonly waits?: { readonly central: readonly number[]; readonly others: readonly number[] };
    readonly wait?: (ms: number) => Promise<void>;
  } = {},
): Promise<number> {
  const waiting = (): boolean => app.status.phase !== 'closed' && app.isMember() && lacksEveryKey(app);
  let tries = 0, failed: { readonly error: unknown } | null = null;
  for (; waiting(); tries++) {
    const next = (app.keyrings({ scope: 'central' }).length > 0 ? waits.central : waits.others)[tries];
    if (next === undefined) break;
    await wait(next);
    if (!waiting()) break;
    mark('log-page:join-again', { tries: tries + 1 });
    // One that did not get through (no connection, a busy host) is no reason to stop: the next one may
    failed = await join().then(() => null, (error: unknown) => ({ error }));
  }
  if (failed && waiting()) throw failed.error;
  return tries;
}

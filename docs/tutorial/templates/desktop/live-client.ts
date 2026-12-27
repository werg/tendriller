// The page's side of the games' Worker methods (worker-extensions.ts `live.*`), typed. live-runs.ts
// is given to the page's Worker with the first call.
import type { BrowserPageSession } from '@tendriller/core/browser-owner';
import { releaseWorkerUrl } from './release-url.ts';
import type { LiveRuns } from './live-runs.ts';

type Session = Pick<BrowserPageSession, 'extensions'>;
type Methods = Omit<LiveRuns, 'closeAll'>;
export type LiveCall = <K extends keyof Methods>(name: K, input: Parameters<Methods[K]>[0]) => Promise<Awaited<ReturnType<Methods[K]>>>;

const loaded = new WeakMap<Session, Promise<unknown>>();

export function liveClient(session: Session): LiveCall {
  const load = () => {
    let ready = loaded.get(session);
    if (!ready) {
      ready = releaseWorkerUrl('./live-runs.mjs', import.meta.url).then(url => session.extensions.call('live.load', [url]));
      ready.catch(() => loaded.delete(session));
      loaded.set(session, ready);
    }
    return ready;
  };
  return (async (name, input) => {
    await load();
    return session.extensions.call(`live.${name}`, [input]);
  }) as LiveCall;
}

/** Where a game's Worker starts from. */
export const gameWorkerUrl = () => releaseWorkerUrl('./live-game-worker.mjs', import.meta.url);

// The first screen, before the log is open.
//
// A page draws from a picture (Chronolog, "Pictures"): the answers to the queries it asks first, on
// which its own `derive` runs. A device keeps its own of what it last drew. A device that has nothing
// yet gets the one the page's signers published beside the log's checkpoints, with the log's first
// answer. Which queries go into a published picture is what the page's first drawing asked: nobody
// declares them. A picture is drawn marked stale, the live state replaces it, and it is never taken
// for the log: `syncState` and `zeroRecordState` treat it as not current. See docs/LOCAL_FIRST.md.
import { createApplicationBackend, createLiveView, openPictures, profilePictures } from '@chronolog/peer-session/browser';
import type { LiveView, LiveViewSnapshot, ReactiveRevision, ReactiveSession } from '@chronolog/peer-session/browser';
import type { LogApplicationStatus, LogReadView } from '@chronolog/peer-session';
import { publishedPictures } from '@tendriller/core/browser-owner';
import type { PageSession } from '@tendriller/core/page-session';
import { mark } from '@tendriller/core/timeline';
import { localDataClosed, type StorageRuntime } from './page-storage.ts';

/** This profile's own pictures. Once the page's local data is closed, nothing is read or written again. */
function ownPictures(profileId: string) {
  const store = profilePictures(profileId);
  const closed = () => localDataClosed((globalThis as unknown as { tendril?: StorageRuntime }).tendril);
  return {
    get: (key: string) => closed() ? Promise.resolve(null) : store.get(key),
    put: (key: string, value: string) => closed() ? Promise.resolve() : store.put(key, value),
  };
}

/** Hand the page's session to the runtime shell: its application, its signals and its links. */
export function installPageSession(session: PageSession): void {
  const { application, signals, transport } = window.tendril;
  // The casts: the page session's types are wider than the runtime's (a description's id may be null, delivery 'none')
  application.install(createApplicationBackend(session as unknown as Parameters<typeof createApplicationBackend>[0]) as unknown as Parameters<typeof application.install>[0]);
  signals.install(session.signals as unknown as Parameters<typeof signals.install>[0]);
  transport.install(session);
}

/**
 * The live view of a page's first screen. It draws from pictures at once and follows the session
 * handed to `attach`, which answers the live view (another one after the first, for a page that
 * opens its session again). `render` gets every snapshot, a picture's with `stale: true`.
 */
export function createPageView<Value, View extends LogReadView = LogReadView>(
  profileId: string,
  derive: (view: View) => Value | Promise<Value>,
  { render, onError, pauseWhenHidden, watchTopics }: {
    readonly render: (snapshot: LiveViewSnapshot<Value, ReactiveRevision>) => void;
    readonly onError?: (error: unknown) => void;
    readonly pauseWhenHidden?: boolean;
    readonly watchTopics?: readonly string[];
  },
) {
  type Source = ReactiveSession<View, LogApplicationStatus>;
  const open = (session: Source | Promise<Source>): LiveView<Value, ReactiveRevision, LogApplicationStatus> => {
    const live = createLiveView(session, derive, {
      pictures: openPictures({ profileId, store: ownPictures(profileId), published: publishedPictures() }),
      ...(onError ? { onError } : {}),
      ...(pauseWhenHidden ? { pauseWhenHidden } : {}),
      ...(watchTopics ? { watchTopics } : {}),
    });
    live.subscribe(snapshot => {
      // On the page's boot timeline: whose picture the first screen was drawn from
      if (snapshot.picture) mark('picture:drawn', { by: snapshot.picture.by });
      render(snapshot);
    });
    return live;
  };
  let hand: ((session: Source) => void) | null = null;
  let live = open(new Promise<Source>(resolve => { hand = resolve; }));
  return Object.freeze({
    get live() { return live; },
    attach(session: Source) {
      if (hand) {
        hand(session);
        hand = null;
      } else {
        live.close();
        live = open(session);
      }
      return live;
    },
  });
}

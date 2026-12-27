// Who reads what is written to a topic of a page log, by what the log set as it began (`genesis.settings`,
// Chronolog's topic settings): a topic's own `readers`, or else those of the nearest topic above it. The root
// is `/`, where the app's topics are; a declared key group is the topic of its label.

/** What this reads of a genesis; a session and a client of one both have it. */
export interface TopicReaders {
  readonly settings?: Readonly<Record<string, { readonly readers?: 'public' | { readonly group: string } } | undefined>>;
}
export const ROOT = '/';

/** `public`, or the key group that `topic` is sealed for. A log that says nothing is public. */
export function readersOf(genesis: TopicReaders | null | undefined, topic: string = ROOT): 'public' | { readonly group: string } {
  for (let at = topic; at !== ROOT && at !== ''; at = at.slice(0, Math.max(0, at.lastIndexOf('/')))) {
    const readers = genesis?.settings?.[at]?.readers;
    if (readers !== undefined) return readers;
  }
  return genesis?.settings?.[ROOT]?.readers ?? 'public';
}

const parts = (genesis: TopicReaders | null | undefined): string[] =>
  [ROOT, ...Object.keys(genesis?.settings ?? {}).filter(name => name !== ROOT && genesis?.settings?.[name]?.readers !== undefined)];
/** Where a log has a part that everybody can read: `/` for the app's topics. */
export const publicParts = (genesis: TopicReaders | null | undefined): string[] => parts(genesis).filter(name => readersOf(genesis, name) === 'public');
/** Whether everybody can read all of the log. */
export const allPublic = (genesis: TopicReaders | null | undefined): boolean => publicParts(genesis).length === parts(genesis).length;
/** Whether everybody can read some of it. */
export const somePublic = (genesis: TopicReaders | null | undefined): boolean => publicParts(genesis).length > 0;

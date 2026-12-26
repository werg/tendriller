// Forks of the whole computer made on this page, and what differs between two machines. No DOM:
// time-travel.ts draws it, scripts/test/machine-forks.test.mjs checks it.
//
//   const shelf = createForkShelf({ fork: ({ at }) => forkComputer(session, { at, follow: false }) });
//   const entry = await shelf.make({ label: 'Before the cleanup' });   // { id, label, at, handle }
//   const sections = diffSections(await diffMachines(session, entry.handle.branch), { left: 'Main', right: entry.label });
//
// A fork is a shared branch of the page's log (`forkComputer` in @chronolog/wasm-os/fork), and the
// window manager records it (`recordFork` in domain.ts) so anyone who can read the page can open
// it. The shelf holds the forks open in this tab. Nothing reaches the computer a fork came from
// unless someone brings it back (a restore from the fork, or publishing the fork).

export const MAX_FORKS = 8;
export const SECTION_ITEMS = 200;

const fail = (code: string, message: string) => Object.assign(new Error(message), { code });

/** A moment to fork at; null is now. */
export type Moment = { factId: string } | null;

export interface ForkEntry<H> {
  id: string;
  label: string;
  at: Moment;
  createdAtMs: number;
  status: 'making' | 'ready';
  handle: H | null;
}

export interface ForkShelfOptions<H extends { id?: unknown; discard?: () => unknown }> {
  fork: (options: { at: Moment; label: string }) => Promise<H> | H;
  onChange?: (list: ForkEntry<H>[]) => unknown;
  max?: number;
  now?: () => number;
}

export interface MakeForkOptions<H> {
  at?: Moment;
  label?: string | null;
  id?: string | null;
  open?: (() => Promise<H> | H) | null;
}

/**
 * The forks of this computer open in this tab. `fork({ at, label })` makes one (`at`: a moment's
 * `{ factId }`, or null for now) and resolves its handle, which has `query` and `discard`, and an
 * `id` when the fork has a name others know (its record). `make({ id, open })` opens a known fork
 * with `open()` instead, once: opening it again gives the same entry. `onChange(list)` hears
 * every change.
 */
export function createForkShelf<H extends { id?: unknown; discard?: () => unknown }>({
  fork,
  onChange = () => {},
  max = MAX_FORKS,
  now = () => Date.now(),
}: ForkShelfOptions<H>) {
  const forks: ForkEntry<H>[] = [];
  let seq = 0;
  let destroyed = false;
  const list = (): ForkEntry<H>[] => forks.map(entry => ({ ...entry }));
  const changed = () => { try { onChange(list()); } catch { /* a listener's failure is its own */ } };

  const opening = new Map<string, Promise<ForkEntry<H>>>();
  async function make({ at = null, label = null, id = null, open = null }: MakeForkOptions<H> = {}): Promise<ForkEntry<H>> {
    if (destroyed) throw fail('FORK_CLOSED', 'This page is closing.');
    if (id !== null) {
      const known = forks.find(f => f.id === id);
      if (known?.status === 'ready') return { ...known };
      const pending = opening.get(id);
      if (pending) return pending;
    }
    if (forks.length >= max) throw fail('FORK_LIMIT', `Keep at most ${max} forks open: close one first.`);
    seq += 1;
    const entry: ForkEntry<H> = { id: id ?? `fork-${seq}`, label: label ?? `Fork ${seq}`, at, createdAtMs: now(), status: 'making', handle: null };
    forks.push(entry);
    changed();
    const done = settle(entry, open ?? (() => fork({ at, label: entry.label })), id === null);
    if (id !== null) {
      opening.set(id, done);
      void done.then(() => opening.delete(id), () => opening.delete(id));
    }
    return done;
  }

  async function settle(entry: ForkEntry<H>, start: () => Promise<H> | H, named: boolean): Promise<ForkEntry<H>> {
    let handle: H;
    try {
      handle = await start();
    } catch (error) {
      const i = forks.indexOf(entry);
      if (i >= 0) forks.splice(i, 1);
      changed();
      throw error;
    }
    // Discarded (or the page closed) while it was being made: its branch goes too
    if (!forks.includes(entry)) {
      await handle?.discard?.();
      throw fail('FORK_DISCARDED', 'The fork was discarded while it was being made.');
    }
    // A new fork takes the name its record gives it, unless another open fork has it
    if (named && typeof handle?.id === 'string' && !forks.some(f => f !== entry && f.id === handle.id)) entry.id = handle.id;
    entry.handle = handle;
    entry.status = 'ready';
    changed();
    return { ...entry };
  }

  async function discard(id: string): Promise<boolean> {
    const i = forks.findIndex(entry => entry.id === id);
    if (i < 0) return false;
    const [entry] = forks.splice(i, 1);
    if (!entry) return false;
    changed();
    await entry.handle?.discard?.();
    return true;
  }

  return {
    make,
    discard,
    get: (id: string): ForkEntry<H> | null => { const entry = forks.find(f => f.id === id); return entry ? { ...entry } : null; },
    list,
    async destroy(): Promise<void> {
      destroyed = true;
      const all = forks.splice(0);
      changed();
      await Promise.all(all.map(entry => entry.handle?.discard?.()));
    },
  };
}

export interface DiffItem {
  kind: string;
  id: string;
  text?: string;
  sides: string[];
}

export interface DiffSection {
  key: string;
  title: string;
  total: number;
  items: DiffItem[];
  more: number;
}

/** What `diffMachines` answers, as far as it is listed. */
export interface MachineDiff {
  vfs?: { added?: string[]; modified?: string[]; deleted?: string[] };
  windows?: { opened?: string[]; changed?: string[]; closed?: string[] };
  procs?: { pid: string; before?: string | null; after?: string | null }[];
}

/**
 * `diffMachines(left, right)` as sections a person reads: what only one side has, what both have
 * but differently. `left` and `right` name the sides ('Main', 'Fork 2', 'Then', 'Now'). Each item
 * says which sides it can be opened on. Sections list at most `limit` items and count the rest.
 */
export function diffSections(diff: MachineDiff | null | undefined, { left = 'Left', right = 'Right', limit = SECTION_ITEMS }: { left?: string; right?: string; limit?: number } = {}): DiffSection[] {
  const section = (key: string, title: string, items: DiffItem[]): DiffSection => ({ key, title, total: items.length, items: items.slice(0, limit), more: Math.max(0, items.length - limit) });
  const files = (paths: string[] | undefined, sides: string[]): DiffItem[] => (paths ?? []).map(path => ({ kind: 'file', id: path, sides }));
  const windows = (ids: string[] | undefined, sides: string[]): DiffItem[] => (ids ?? []).map(id => ({ kind: 'window', id, sides }));
  const procs: DiffItem[] = (diff?.procs ?? []).map(p => ({
    kind: 'process', id: p.pid,
    text: `${p.before ?? 'not running'} → ${p.after ?? 'gone'}`,
    sides: p.before === null ? ['right'] : p.after === null ? ['left'] : ['left', 'right'],
  }));
  return [
    section('files-right', `Files only in ${right}`, files(diff?.vfs?.added, ['right'])),
    section('files-changed', 'Files that differ', files(diff?.vfs?.modified, ['left', 'right'])),
    section('files-left', `Files only in ${left}`, files(diff?.vfs?.deleted, ['left'])),
    section('windows-right', `Windows only in ${right}`, windows(diff?.windows?.opened, ['right'])),
    section('windows-changed', 'Windows that differ', windows(diff?.windows?.changed, ['left', 'right'])),
    section('windows-left', `Windows only in ${left}`, windows(diff?.windows?.closed, ['left'])),
    section('processes', 'Processes that differ', procs),
  ].filter(s => s.total > 0);
}

/** What two machines differ in, in one line: "3 files, 1 window and 2 processes differ", or that nothing does. */
export function diffSummary(sections: readonly Pick<DiffSection, 'key' | 'total'>[]): string {
  const count = (kind: string) => sections.filter(s => s.key.startsWith(kind)).reduce((n, s) => n + s.total, 0);
  const kinds: [string, string][] = [['files', 'file'], ['windows', 'window'], ['processes', 'process']];
  const parts = kinds
    .map(([key, one]): [number, string] => [count(key), one]).filter(([n]) => n > 0)
    .map(([n, one]) => `${n} ${n === 1 ? one : one === 'process' ? 'processes' : one + 's'}`);
  if (!parts.length) return 'They are the same.';
  const text = parts.length === 1 ? (parts[0] ?? '') : parts.slice(0, -1).join(', ') + ' and ' + parts.at(-1);
  return `${text} ${parts.length === 1 && /^1 /u.test(parts[0] ?? '') ? 'differs' : 'differ'}.`;
}

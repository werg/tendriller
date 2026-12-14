// Forks of the whole computer made on this page, and what differs between two machines. No DOM:
// time-travel.mjs draws it, scripts/test/machine-forks.test.mjs checks it.
//
//   const shelf = createForkShelf({ fork: ({ at }) => forkComputer(session, { at, follow: false }) });
//   const entry = await shelf.make({ label: 'Before the cleanup' });   // { id, label, at, handle }
//   const sections = diffSections(await diffMachines(session, entry.handle.branch), { left: 'Main', right: entry.label });
//
// A fork lives in this tab, on a branch of the page's log (`forkComputer` in
// @chronolog/wasm-os/fork). Nothing reaches the computer it came from unless someone brings it
// back (a restore from the fork, or publishing the fork).

export const MAX_FORKS = 8;
export const SECTION_ITEMS = 200;

const fail = (code, message) => Object.assign(new Error(message), { code });

/**
 * The forks of this computer open in this tab. `fork({ at })` makes one (`at`: a moment's
 * `{ factId }`, or null for now) and resolves its handle, which has `query`, `readFile` and
 * `discard`. `onChange(list)` hears every change.
 */
export function createForkShelf({ fork, onChange = () => {}, max = MAX_FORKS, now = () => Date.now() }) {
  const forks = [];
  let seq = 0;
  let destroyed = false;
  const list = () => forks.map(entry => ({ ...entry }));
  const changed = () => { try { onChange(list()); } catch { /* a listener's failure is its own */ } };

  async function make({ at = null, label = null } = {}) {
    if (destroyed) throw fail('FORK_CLOSED', 'This page is closing.');
    if (forks.length >= max) throw fail('FORK_LIMIT', `Keep at most ${max} forks open: discard one first.`);
    seq += 1;
    const entry = { id: `fork-${seq}`, label: label ?? `Fork ${seq}`, at, createdAtMs: now(), status: 'making', handle: null };
    forks.push(entry);
    changed();
    let handle;
    try {
      handle = await fork({ at });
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
    entry.handle = handle;
    entry.status = 'ready';
    changed();
    return { ...entry };
  }

  async function discard(id) {
    const i = forks.findIndex(entry => entry.id === id);
    if (i < 0) return false;
    const [entry] = forks.splice(i, 1);
    changed();
    await entry.handle?.discard?.();
    return true;
  }

  return {
    make,
    discard,
    get: id => { const entry = forks.find(f => f.id === id); return entry ? { ...entry } : null; },
    list,
    async destroy() {
      destroyed = true;
      const all = forks.splice(0);
      changed();
      await Promise.all(all.map(entry => entry.handle?.discard?.()));
    },
  };
}

/**
 * `diffMachines(left, right)` as sections a person reads: what only one side has, what both have
 * but differently. `left` and `right` name the sides ('Main', 'Fork 2', 'Then', 'Now'). Each item
 * says which sides it can be opened on. Sections list at most `limit` items and count the rest.
 */
export function diffSections(diff, { left = 'Left', right = 'Right', limit = SECTION_ITEMS } = {}) {
  const section = (key, title, items) => ({ key, title, total: items.length, items: items.slice(0, limit), more: Math.max(0, items.length - limit) });
  const files = (paths, sides) => (paths ?? []).map(path => ({ kind: 'file', id: path, sides }));
  const windows = (ids, sides) => (ids ?? []).map(id => ({ kind: 'window', id, sides }));
  const procs = (diff?.procs ?? []).map(p => ({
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
export function diffSummary(sections) {
  const count = kind => sections.filter(s => s.key.startsWith(kind)).reduce((n, s) => n + s.total, 0);
  const parts = [['files', 'file'], ['windows', 'window'], ['processes', 'process']]
    .map(([key, one]) => [count(key), one]).filter(([n]) => n > 0)
    .map(([n, one]) => `${n} ${n === 1 ? one : one === 'process' ? 'processes' : one + 's'}`);
  if (!parts.length) return 'They are the same.';
  const text = parts.length === 1 ? parts[0] : parts.slice(0, -1).join(', ') + ' and ' + parts.at(-1);
  return `${text} ${parts.length === 1 && /^1 /u.test(parts[0]) ? 'differs' : 'differ'}.`;
}

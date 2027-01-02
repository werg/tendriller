import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { imports } from '../../docs/tutorial/templates/commons/domain.ts';

interface DriveTx {
  author: string;
  opId: string;
  authorTimestampMs?: number;
  guest?: { account: string | null };
  account?: string;
  from?: { topic: string };
  payload: Record<string, unknown>;
}

interface DriveCtx {
  can(word: string, asking?: { readonly who?: string }): boolean;
  topic(name: string): unknown;
}

interface DriveResult {
  ok: boolean;
  code?: string;
  state?: Record<string, unknown>;
  events?: unknown[];
}

interface CommonsDrive {
  reduce(state: Record<string, unknown> | null, tx: DriveTx, ctx: DriveCtx): DriveResult;
  query(state: Record<string, unknown> | null, q: { query: string }, ctx: Record<string, unknown>): { name: string }[];
}

interface CommonsGlobals {
  __commonsSha256?: (text: string) => string;
  __commonsVfs?: {
    reduce(state: Record<string, unknown> | null, tx: DriveTx, ctx: DriveCtx): DriveResult;
    query: () => null;
    describe: () => { commands: unknown[]; queries: unknown[] };
  };
}

const g = globalThis as typeof globalThis & CommonsGlobals;
g.__commonsSha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

// The commons drive module, with chronolog/vfs stubbed: the stub records what reaches it and
// refuses writers its context does not admit, like the real drive.
let loads = 0;
async function loadDrive(): Promise<{ drive: CommonsDrive; reached: Record<string, unknown>[] }> {
  const reached: Record<string, unknown>[] = [];
  g.__commonsVfs = {
    reduce(state, tx, ctx) {
      if (!ctx.can('write')) return { ok: false, code: 'writer_required' };
      reached.push(tx.payload);
      return { ok: true, state: { treeRoot: 'cas:x', nextIno: 2, ...(state ?? {}) }, events: [] };
    },
    query: () => null,
    describe: () => ({ commands: [], queries: [] }),
  };
  const source = imports['app/drive']
    .replace("import { vfsComponent } from 'chronolog/vfs';", 'const vfsComponent = globalThis.__commonsVfs;')
    .replace("import { componentProgram } from 'chronolog/reducer';", 'const componentProgram = c => c;')
    .replace("import { sha256 } from 'chronolog:crypto';", 'const sha256 = globalThis.__commonsSha256;');
  // A fresh module each time (imports of one URL are cached)
  const mod = (await import(`data:text/javascript,${encodeURIComponent(`${source}\n// load ${++loads}`)}`)) as { default: CommonsDrive };
  // As on a log: `can` without `who` is about the author
  const drive: CommonsDrive = {
    ...mod.default,
    reduce: (state, tx, ctx) => mod.default.reduce(state, tx, { ...ctx, can: (word, asking) => ctx.can(word, { who: tx.author, ...asking }) }),
  };
  return { drive, reached };
}

// The commons OS's users (principal -> { user, uid }), as `os/commons` keeps them
const USERS: Record<string, { user: string; uid: number }> = {
  ada: { user: 'ada', uid: 1001 },
  bob: { user: 'bob', uid: 1002 },
  k1: { user: 'keyed', uid: 1003 },
};

const ctxFor = ({
  admins = [],
  topics = {},
  users = USERS,
}: {
  admins?: string[];
  topics?: Record<string, Record<string, unknown>>;
  users?: Record<string, { user: string; uid: number }> | null;
} = {}): DriveCtx => ({
  // The log lets everybody write here
  can: (word, { who = '' } = {}) => admins.includes(who) || word === 'write',
  topic: name => name === 'os/commons' ? { format: 'chronolog-os/v1', ...(users ? { accounts: users } : {}), ...(topics[name] ?? {}) } : topics[name],
});

const guest = (account: string, payload: Record<string, unknown>, opId = 'op-1'): DriveTx =>
  ({ author: `device-${account}`, opId, authorTimestampMs: 1, guest: { account }, payload });

const member = (account: string, payload: Record<string, unknown>, opId = 'op-2'): DriveTx =>
  ({ author: `phone-${account}`, opId, authorTimestampMs: 2, account, payload });

const claimed = (drive: CommonsDrive, ...names: string[]): Record<string, unknown> | null =>
  names.reduce<Record<string, unknown> | null>((state, name) => drive.reduce(state, guest(name, { action: 'claimHome', name }), ctxFor()).state ?? null, null);

test('a home is its Linux user\'s on the commons machine: claimed in the same fact, written only by them', async () => {
  const { drive } = await loadDrive();
  const ctx = ctxFor();
  const first = drive.reduce(null, guest('ada', { action: 'claimHome', name: 'ada' }), ctx);
  assert.equal(first.ok, true);
  const state = first.state ?? null;
  assert.deepEqual(drive.query(state, { query: 'homes' }, {}).map(h => h.name), ['ada']);
  assert.equal(drive.reduce(state, guest('ada', { action: 'writeFile', path: '/home/ada/public/a.txt', text: 'hi' }), ctx).ok, true);
  assert.equal(drive.reduce(state, guest('bob', { action: 'writeFile', path: '/home/ada/x', text: 'no' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('bob', { action: 'move', from: '/shared/a', to: '/home/ada/a' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('bob', { action: 'writeFile', path: '/shared/b', text: 'ok' }), ctx).ok, true);
  assert.equal(drive.reduce(state, guest('bob', { action: 'writeFile', path: '/etc/motd', text: 'no' }), ctx).code, 'commons:not_yours');
  // Someone else's user is someone else's home; another of your names is not yours
  assert.equal(drive.reduce(state, guest('bob', { action: 'claimHome', name: 'ada' }), ctx).code, 'name_taken');
  assert.equal(drive.reduce(state, guest('bob', { action: 'claimHome', name: 'robert' }), ctx).code, 'commons:user_first');
  assert.equal(drive.reduce(state, guest('ada', { action: 'claimHome', name: 'ada' }), ctx).ok, true, 'the owner claims again from any device');
  // No machine yet, or no user there: no home
  assert.equal(drive.reduce(null, guest('ada', { action: 'claimHome', name: 'ada' }), ctxFor({ users: null })).code, 'commons:machine_starting');
  assert.equal(drive.reduce(null, guest('carol', { action: 'claimHome', name: 'carol' }), ctx).code, 'commons:user_first');
  assert.equal(drive.reduce(null, { author: 'x', opId: 'o', guest: { account: null }, payload: { action: 'claimHome', name: 'anon' } }, ctx).code, 'sign_in_required');
});

test('a person is their account on every device, as a guest or as a member', async () => {
  const { drive } = await loadDrive();
  const ctx = ctxFor();
  const state = claimed(drive, 'ada');
  assert.equal(drive.reduce(state, member('ada', { action: 'writeFile', path: '/home/ada/notes', text: 'from my phone' }), ctx).ok, true);
  assert.equal(drive.reduce(state, member('bob', { action: 'writeFile', path: '/home/ada/notes', text: 'no' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, member('bob', { action: 'releaseHome', name: 'ada' }), ctx).code, 'not_your_home');
  // A member device with no account is its key
  assert.equal(drive.reduce(null, { author: 'k1', opId: 'o', payload: { action: 'claimHome', name: 'keyed' } }, ctx).ok, true);
  // An account id that is no plain name is hashed, as the machine hashes it
  const odd = 'acct:grace hopper';
  const principal = `sha256-${createHash('sha256').update(odd).digest('hex')}`;
  assert.equal(drive.reduce(state, guest(odd, { action: 'claimHome', name: 'grace' }), ctxFor({ users: { ...USERS, [principal]: { user: 'grace', uid: 1004 } } })).ok, true);
});

test('the machine makes a new user\'s home directory before the home is claimed, and nothing in it', async () => {
  const { drive } = await loadDrive();
  const as = (who: string, command: Record<string, unknown>) =>
    drive.reduce(null, { ...guest(who, { action: 'applyFrom', commands: [command] }), from: { topic: 'os/commons' } }, ctxFor());
  // As Chronolog OS's `account` leaves it, applied in the claim's own fact (docs/PARALLEL_FOLDS.md)
  const home = { command: 'mkdir', arguments: { path: '/home/bob', recursive: true } };
  assert.equal(as('bob', home).ok, true);
  assert.equal(as('ada', home).code, 'commons:not_yours');
  assert.equal(as('bob', { command: 'writeFile', arguments: { path: '/home/bob/.profile', text: 'x' } }).code, 'commons:not_yours');
});

test('an os/commons command\'s staged drive writes pass the home rule all or none, and may make /home', async () => {
  const { drive, reached } = await loadDrive();
  const state = claimed(drive, 'ada');
  const run = (commands: Record<string, unknown>[]) =>
    drive.reduce(state, { ...guest('ada', { action: 'applyFrom', commands }, 'op-9'), from: { topic: 'os/commons' } }, ctxFor());
  const own = [{ command: 'mkdir', arguments: { path: '/home' } }, { command: 'mkdir', arguments: { path: '/home/ada/build' } }, { command: 'writeFile', arguments: { path: '/home/ada/build/out', text: '1' } }];
  assert.equal(run(own).ok, true);
  assert.equal(reached.at(-1)?.action, 'applyFrom');
  assert.equal(run([...own, { command: 'delete', arguments: { path: '/home/bob/notes' } }]).code, 'commons:not_yours');
  assert.equal(run([{ command: 'delete', arguments: { path: '/home' } }]).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('ada', { action: 'applyFrom', commands: own }, 'op-other'), ctxFor()).code, 'commons:admin_only', 'a direct applyFrom with no sender topic is refused');
  assert.equal(run([{ command: 'mystery', arguments: {} }]).code, 'commons:admin_only');
});

test('administrators write anywhere', async () => {
  const { drive } = await loadDrive();
  const ctx = ctxFor({ admins: ['root-device'] });
  assert.equal(drive.reduce(null, { author: 'root-device', opId: 'o', payload: { action: 'writeFile', path: '/etc/motd', text: 'welcome' } }, ctx).ok, true);
});

test('non-admins cannot delete/move /shared or /home/<name> directly, and anonymous visitors cannot write /shared', async () => {
  const { drive } = await loadDrive();
  const ctx = ctxFor();
  const state = claimed(drive, 'ada');
  // /shared: mkdir and writes inside /shared/ are allowed for signed-in users; deleting or moving /shared itself is refused
  assert.equal(drive.reduce(state, guest('bob', { action: 'mkdir', path: '/shared' }), ctx).ok, true);
  assert.equal(drive.reduce(state, guest('bob', { action: 'delete', path: '/shared' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('bob', { action: 'move', from: '/shared', to: '/shared/gone' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, { author: 'anon-1', opId: 'o', guest: { account: null }, payload: { action: 'writeFile', path: '/shared/spam', text: 'no' } }, ctx).code, 'commons:not_yours');
  // /home/<name>: owner may mkdir/chmod /home/ada or write inside it, but deleting or moving /home/ada must go through releaseHome
  assert.equal(drive.reduce(state, guest('ada', { action: 'mkdir', path: '/home/ada' }), ctx).ok, true);
  assert.equal(drive.reduce(state, guest('ada', { action: 'chmod', path: '/home/ada', mode: 0o755 }), ctx).ok, true);
  assert.equal(drive.reduce(state, guest('ada', { action: 'delete', path: '/home/ada' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('ada', { action: 'move', from: '/home/ada', to: '/shared/ada' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('ada', { action: 'releaseHome', name: 'ada' }), ctx).ok, true);
});

test('svelte Wasm-native os/commons topic governs home ownership and staged applyFrom writes identically', async () => {
  const { drive, reached } = await loadDrive();
  const osCtx = (): DriveCtx => ({
    can: word => word === 'write',
    topic: name => name === 'os/commons' ? { format: 'chronolog-os/v1', accounts: USERS } : undefined,
  });
  const claim = drive.reduce(null, guest('ada', { action: 'claimHome', name: 'ada' }), osCtx());
  assert.equal(claim.ok, true);
  const stagedOk = drive.reduce(
    claim.state ?? null,
    { ...guest('ada', { action: 'applyFrom', commands: [{ command: 'writeFile', arguments: { path: '/home/ada/hello.txt', text: 'wasm-os' } }] }, 'op-os'), from: { topic: 'os/commons' } },
    osCtx(),
  );
  assert.equal(stagedOk.ok, true);
  assert.equal(reached.at(-1)?.action, 'applyFrom');
  const stagedBlocked = drive.reduce(
    claim.state ?? null,
    { ...guest('ada', { action: 'applyFrom', commands: [{ command: 'writeFile', arguments: { path: '/home/bob/hijack.txt', text: 'no' } }] }, 'op-os'), from: { topic: 'os/commons' } },
    osCtx(),
  );
  assert.equal(stagedBlocked.code, 'commons:not_yours');
});

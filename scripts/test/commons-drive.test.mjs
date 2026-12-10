import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { imports } from '../../docs/tutorial/templates/commons/domain.mjs';

globalThis.__commonsSha256 = text => createHash('sha256').update(text).digest('hex');

// The commons drive module, with chronolog/vfs stubbed: the stub records what reaches it and
// refuses writers its context does not admit, like the real drive.
let loads = 0;
async function loadDrive() {
  const reached = [];
  globalThis.__commonsVfs = {
    reduce(state, tx, ctx) {
      if (!ctx.can('writer', tx.author)) return { ok: false, code: 'writer_required' };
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
  const mod = await import(`data:text/javascript,${encodeURIComponent(`${source}\n// load ${++loads}`)}`);
  return { drive: mod.default, reached };
}

const ctxFor = ({ admins = [], topics = {} } = {}) => ({
  can: (capability, actor) => capability === 'administrator' && admins.includes(actor),
  topic: name => topics[name],
});
const guest = (account, payload, opId = 'op-1') => ({ author: `device-${account}`, opId, authorTimestampMs: 1, guest: { account }, payload });

test('a signed-in guest claims a home and writes only below it', async () => {
  const { drive } = await loadDrive();
  const ctx = ctxFor();
  const claimed = drive.reduce(null, guest('ada', { action: 'claimHome', name: 'ada' }), ctx);
  assert.equal(claimed.ok, true);
  const state = claimed.state;
  assert.equal(drive.reduce(state, guest('ada', { action: 'writeFile', path: '/home/ada/public/a.txt', text: 'hi' }), ctx).ok, true);
  assert.equal(drive.reduce(state, guest('bob', { action: 'writeFile', path: '/home/ada/x', text: 'no' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('bob', { action: 'move', from: '/shared/a', to: '/home/ada/a' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('bob', { action: 'writeFile', path: '/shared/b', text: 'ok' }), ctx).ok, true);
  assert.equal(drive.reduce(state, guest('bob', { action: 'writeFile', path: '/etc/motd', text: 'no' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('bob', { action: 'claimHome', name: 'ada' }), ctx).code, 'name_taken');
  assert.equal(drive.reduce(state, guest('ada', { action: 'claimHome', name: 'ada' }), ctx).ok, true, 'the owner claims again from any device');
  assert.equal(drive.reduce(null, { author: 'x', opId: 'o', guest: { account: null }, payload: { action: 'claimHome', name: 'anon' } }, ctx).code, 'sign_in_required');
});

test('a machine command\'s staged drive writes pass the home rule all or none', async () => {
  const { drive, reached } = await loadDrive();
  const state = drive.reduce(null, guest('ada', { action: 'claimHome', name: 'ada' }), ctxFor()).state;
  const staged = commands => ctxFor({ topics: { 'vm/ada': { driveOutput: { opId: 'op-9', commands } } } });
  const own = [{ command: 'mkdir', arguments: { path: '/home/ada/build' } }, { command: 'writeFile', arguments: { path: '/home/ada/build/out', text: '1' } }];
  assert.equal(drive.reduce(state, guest('ada', { action: 'applyFrom', topic: 'vm/ada' }, 'op-9'), staged(own)).ok, true);
  assert.equal(reached.at(-1).action, 'applyFrom');
  const mixed = [...own, { command: 'delete', arguments: { path: '/home/bob/notes' } }];
  assert.equal(drive.reduce(state, guest('ada', { action: 'applyFrom', topic: 'vm/ada' }, 'op-9'), staged(mixed)).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('ada', { action: 'applyFrom', topic: 'vm/ada' }, 'op-other'), staged(own)).code, 'commons:admin_only', 'another fact\'s staging is not this one\'s');
  assert.equal(drive.reduce(state, guest('ada', { action: 'applyFrom', topic: 'vm/ada' }, 'op-9'), staged([{ command: 'mystery', arguments: {} }])).code, 'commons:admin_only');
});

test('administrators write anywhere', async () => {
  const { drive } = await loadDrive();
  const ctx = ctxFor({ admins: ['root-device'] });
  assert.equal(drive.reduce(null, { author: 'root-device', opId: 'o', payload: { action: 'writeFile', path: '/etc/motd', text: 'welcome' } }, ctx).ok, true);
});

test('a home belongs to an account: claimed as a guest, it is the same person\'s as a member on another device', async () => {
  const { drive } = await loadDrive();
  const ctx = ctxFor();
  const state = drive.reduce(null, guest('ada', { action: 'claimHome', name: 'ada' }), ctx).state;
  // Ada, now a member on her phone: a member's write carries her account as tx.account
  const member = (account, payload) => ({ author: `phone-${account}`, opId: 'op-2', authorTimestampMs: 2, account, payload });
  assert.equal(drive.reduce(state, member('ada', { action: 'writeFile', path: '/home/ada/notes', text: 'from my phone' }), ctx).ok, true);
  assert.equal(drive.reduce(state, member('bob', { action: 'writeFile', path: '/home/ada/notes', text: 'no' }), ctx).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, member('ada', { action: 'wantMachine', name: 'ada' }), ctx).ok, true);
  assert.equal(drive.reduce(state, member('bob', { action: 'wantMachine', name: 'ada' }), ctx).code, 'not_your_home');
  // A member device with no account is its key
  assert.equal(drive.reduce(state, { author: 'k1', opId: 'o', payload: { action: 'claimHome', name: 'keyed' } }, ctx).ok, true);
});

test('with the commons machine up, a home is its owner\'s Linux user there, taken in the same fact', async () => {
  const { drive } = await loadDrive();
  // The machine's users, as the vm topic keeps them: principal -> { user, uid }
  const withUsers = accounts => ctxFor({ topics: { 'vm/commons': { format: 'chronolog-vm/v2', accounts } } });
  assert.equal(drive.reduce(null, guest('ada', { action: 'claimHome', name: 'ada' }), withUsers({})).code, 'commons:user_first');
  assert.equal(drive.reduce(null, guest('ada', { action: 'claimHome', name: 'ada' }), withUsers({ bob: { user: 'ada', uid: 1001 } })).code, 'commons:user_first');
  const claimed = drive.reduce(null, guest('ada', { action: 'claimHome', name: 'ada' }), withUsers({ ada: { user: 'ada', uid: 1001 } }));
  assert.equal(claimed.ok, true);
  assert.deepEqual(drive.query(claimed.state, { query: 'homes' }, {}).map(h => [h.name, h.owner, h.account]), [['ada', 'ada', 'ada']]);
  // An account id that is no plain name is hashed, as the machine hashes it
  const odd = 'acct:grace hopper';
  const principal = `sha256-${createHash('sha256').update(odd).digest('hex')}`;
  assert.equal(drive.reduce(claimed.state, guest(odd, { action: 'claimHome', name: 'grace' }), withUsers({ [principal]: { user: 'grace', uid: 1002 } })).ok, true);
});

test('a run may make /home, and its own home, but nothing in another', async () => {
  const { drive } = await loadDrive();
  const state = drive.reduce(null, guest('ada', { action: 'claimHome', name: 'ada' }), ctxFor()).state;
  const staged = commands => ctxFor({ topics: { 'vm/commons': { driveOutput: { opId: 'op-9', commands } } } });
  const made = [{ command: 'mkdir', arguments: { path: '/home' } }, { command: 'mkdir', arguments: { path: '/home/ada' } }];
  assert.equal(drive.reduce(state, guest('ada', { action: 'applyFrom', topic: 'vm/commons' }, 'op-9'), staged(made)).ok, true);
  assert.equal(drive.reduce(state, guest('ada', { action: 'applyFrom', topic: 'vm/commons' }, 'op-9'), staged([{ command: 'delete', arguments: { path: '/home' } }])).code, 'commons:not_yours');
  assert.equal(drive.reduce(state, guest('ada', { action: 'applyFrom', topic: 'vm/commons' }, 'op-9'), staged([{ command: 'mkdir', arguments: { path: '/home/bob' } }])).code, 'commons:not_yours');
});

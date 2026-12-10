import test from 'node:test';
import assert from 'node:assert/strict';
import { imports } from '../../docs/tutorial/templates/commons/domain.mjs';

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
    .replace("import { componentProgram } from 'chronolog/reducer';", 'const componentProgram = c => c;');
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

import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {openExclusiveSqliteFence} from '@chronolog/peer-session/native';
import {listenLocalIpc, resolveUnixSocketPath} from '../../session/ipc.mjs';

test('the SQLite owner fence admits exactly one holder and releases on close', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ipc-fence-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const path = join(root, 'owner.sqlite');
  const first = openExclusiveSqliteFence(path);
  try {
    assert.equal(first.held, true);
    assert.throws(() => openExclusiveSqliteFence(path), {code:'OWNER_BUSY'});
  } finally { first.close(); }
  assert.equal(first.held, false);
  const second = openExclusiveSqliteFence(path);
  assert.equal(second.held, true);
  second.close();
});

test('listening requires a held fence and never unlinks a socket without it', async t => {
  if (process.platform === 'win32') return;
  const root = await mkdtemp(join(tmpdir(), 'ipc-fence-listen-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  await assert.rejects(listenLocalIpc(root, socket => socket.destroy()), {code:'OWNER_FENCE_REQUIRED'});
  const fence = openExclusiveSqliteFence(join(root, 'owner.sqlite'));
  const listener = await listenLocalIpc(root, socket => socket.destroy(), {fence});
  try {
    assert.equal(listener.descriptor.transport, 'unix-socket');
    // A released fence is not proof of ownership: a second listener must not replace the live socket.
    fence.close();
    await assert.rejects(listenLocalIpc(root, socket => socket.destroy(), {fence}), {code:'OWNER_FENCE_REQUIRED'});
    assert.ok((await lstat(resolveUnixSocketPath(root))).isSocket());
  } finally { await listener.close(); }
});

test('private metadata serialization failure removes its temporary file',async t=>{
  const {writePrivateJsonAtomic}=await import('../../session/ipc.mjs');
  const {readdir}=await import('node:fs/promises');
  const root=await mkdtemp(join(tmpdir(),'ipc-serialization-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await assert.rejects(writePrivateJsonAtomic(root,'state.json',{unsupported:1n}),TypeError);
  assert.deepEqual(await readdir(root),[]);
});

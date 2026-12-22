// The Files app (templates/desktop/workspace-apps.mjs) on the private drive and its /proc mount.
import assert from 'node:assert/strict';
import test from 'node:test';
import { privateExplorerOs, procMountTopics } from '../../docs/tutorial/templates/desktop/workspace-apps.mjs';
import { fake } from './helpers/fake.mjs';

test('the private drive makes folders, uploads and deletes, and a new file never replaces one', async () => {
  const files = new Map([['/shared/untitled.md', 'kept']]);
  const folders = [];
  const drive = {
    vfsTopic: 'vfs',
    mkdir: async path => folders.push(path),
    file: path => ({
      stat: async () => files.has(path) ? { version: 1 } : null,
      writeText: async text => { files.set(path, text); return { local: true }; },
      writeBytes: async bytes => { files.set(path, new TextDecoder().decode(bytes)); },
      delete: async () => files.delete(path),
    }),
  };
  const os = privateExplorerOs(/** @type {any} any: a deliberately partial drive, only what the explorer calls */ (drive));
  await assert.rejects(os.file('/shared/untitled.md').writeText('', { expectedVersion: 0 }), /already exists/u);
  assert.equal(files.get('/shared/untitled.md'), 'kept');
  await os.file('/shared/new.md').writeText('', { expectedVersion: 0 });
  await os.tree('/shared/dir').mkdir();
  await os.importFile(new File(['up'], 'up.txt'), '/shared/up.txt');
  await os.file('/shared/new.md').remove({});
  assert.deepEqual(folders, ['/shared/dir']);
  assert.deepEqual([...files], [['/shared/untitled.md', 'kept'], ['/shared/up.txt', 'up']]);
});

test('/proc lists every bound process tree of the log', () => {
  const bound = () => /** @type {import('@chronolog/peer-session').BindRegister} */ (fake({}));
  const bindings = new Map([['vfs', bound()], ['proc-tree/7', bound()], ['proc-tree', bound()]]);
  const session = ({ session: { authority: { latest: () => ({ registers: { bindings } }) } } });
  assert.deepEqual(procMountTopics(fake(session)), ['proc-tree', 'proc-tree/7']);
  assert.deepEqual(procMountTopics({}), ['proc-tree']);
});

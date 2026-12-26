// The Files app (templates/desktop/workspace-apps.ts) on the private drive.
import assert from 'node:assert/strict';
import test from 'node:test';
import { privateExplorerOs } from '../../docs/tutorial/templates/desktop/workspace-apps.ts';

test('the private drive makes folders, uploads and deletes, and a new file never replaces one', async () => {
  const files = new Map<string, string>([['/shared/untitled.md', 'kept']]);
  const folders: string[] = [];
  const drive = {
    vfsTopic: 'vfs',
    mkdir: async (path: string) => { folders.push(path); },
    file: (path: string) => ({
      stat: async () => (files.has(path) ? { version: 1 } : null),
      writeText: async (text: string) => { files.set(path, text); return { local: true }; },
      writeBytes: async (bytes: Uint8Array) => { files.set(path, new TextDecoder().decode(bytes)); },
      delete: async () => { files.delete(path); },
    }),
  };
  const os = privateExplorerOs(drive as unknown as Parameters<typeof privateExplorerOs>[0]);
  await assert.rejects(os.file('/shared/untitled.md').writeText('', { expectedVersion: 0 }), /already exists/u);
  assert.equal(files.get('/shared/untitled.md'), 'kept');
  await os.file('/shared/new.md').writeText('', { expectedVersion: 0 });
  await os.tree('/shared/dir').mkdir();
  await os.importFile(new File(['up'], 'up.txt'), '/shared/up.txt');
  await os.file('/shared/new.md').remove({});
  assert.deepEqual(folders, ['/shared/dir']);
  assert.deepEqual([...files], [['/shared/untitled.md', 'kept'], ['/shared/up.txt', 'up']]);
});

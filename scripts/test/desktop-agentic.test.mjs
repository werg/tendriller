import test from 'node:test';
import assert from 'node:assert/strict';
import {
  desktopDrawExcalidraw,
  desktopOpenApp,
  desktopSnapshot,
  desktopInstallApp,
} from '../../contract/sandbox-tools.mjs';

test('desktopSnapshot, desktopOpenApp, desktopDrawExcalidraw and desktopInstallApp work end-to-end on a mock session', async () => {
  const submitted = [];
  const storedCas = new Map();
  const mockSession = {
    async query(topic, req) {
      if (topic === 'wm' && req.query === 'desktopSnapshot') {
        return {
          format: 'chronolog-wm/v4',
          desktopMeta: { name: 'Lab VM', style: { wallpaper: 'dusk', accent: 'sky' } },
          previewStatus: { appDir: '/shared/app', status: 'runtime_error', consoleErrors: [{ level: 'error', message: 'ReferenceError: foo is not defined' }] },
          openWindows: [{ id: 'win-excalidraw-1', kind: 'gui', appName: 'excalidraw', title: 'Excalidraw', pointCount: 0 }],
          installedPackages: [],
          registeredApps: [],
          forkCount: 0,
        };
      }
      if (topic === 'wm' && req.query === 'wm') {
        return {
          list: [{ id: 'win-excalidraw-1', kind: 'gui', appName: 'excalidraw', title: 'Excalidraw', build: 'excal-build-1', points: [] }],
        };
      }
      if (topic === 'vfs' && req.query === 'readdir') {
        return [{ path: '/shared/app', kind: 'dir', size: 0 }, { path: '/shared/notes.txt', kind: 'file', size: 12 }];
      }
      if (topic === 'vfs' && req.query === 'stat') return null;
      if (topic === 'os/journals') {
        return [{ id: 'term-1', rows: [{ command: { cmd: 'ls', cwd: '/mnt/shared' }, result: { stdout: 'app\nnotes.txt\n', stderr: '', exitCode: 0 }, at: 100 }] }];
      }
      return null;
    },
    content: {
      async put(bytes, opts) {
        const key = `cas:sha256-${String(storedCas.size).padStart(64, '0')}`;
        storedCas.set(key, { bytes, opts });
        return { ref: key };
      },
      async get(ref) {
        return storedCas.get(ref?.ref ?? ref)?.bytes ?? null;
      },
    },
    async submit(payload) {
      submitted.push(payload);
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
    async sync() {},
  };

  // 1. Single-call desktopSnapshot
  const snap = await desktopSnapshot(mockSession);
  assert.equal(snap.desktopMeta.name, 'Lab VM');
  assert.equal(snap.previewStatus.status, 'runtime_error');
  assert.equal(snap.previewStatus.consoleErrors[0].message, 'ReferenceError: foo is not defined');
  assert.equal(snap.files.length, 2);
  assert.equal(snap.recentTerminal[0].cmd, 'ls');

  // 2. desktopOpenApp
  const opened = await desktopOpenApp(mockSession, { app: 'excalidraw', title: 'Architecture' });
  assert.equal(opened.ok, true);
  assert.equal(opened.kind, 'gui');
  assert.equal(opened.appName, 'excalidraw');
  assert.equal(submitted.at(-1).updates[0].command, 'openWindow');

  // 3. desktopDrawExcalidraw (creates shape + bound text, stores CAS, submits saveGui)
  const drawn = await desktopDrawExcalidraw(mockSession, {
    shapes: [
      { type: 'rectangle', x: 100, y: 100, width: 180, height: 80, text: 'Chronolog VM' },
      { type: 'arrow', x: 280, y: 140, width: 120, height: 0 },
    ],
    label: 'Arch boxes',
  });
  assert.equal(drawn.ok, true);
  assert.equal(drawn.windowId, 'win-excalidraw-1');
  assert.equal(drawn.addedCount, 3, 'rectangle + bound text + arrow = 3 elements');
  assert.equal(submitted.at(-1).updates[0].command, 'saveGui');

  // 4. desktopInstallApp stores the app in the drive and names its build, in one write; a preview writes nothing
  const app = { name: 'clock', title: 'Clock', packageBase64: Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).toString('base64') };
  const before = submitted.length;
  const planned = await desktopInstallApp(mockSession, { ...app, preview: true });
  assert.equal(submitted.length, before);
  await desktopInstallApp(mockSession, app);
  assert.deepEqual(submitted.at(-1).updates.map(u => u.command), ['writeFile', 'installPackage']);
  assert.equal(submitted.at(-1).updates[1].input.arguments.build, planned.build);
  await assert.rejects(desktopInstallApp(mockSession, { ...app, name: 'INVALID NAME!' }), { code: 'invalid_package' });
});

test('likelyMutatingShellCommand detects build/compiler commands and keeps read-only queries ephemeral', async () => {
  const { likelyMutatingShellCommand } = await import('../../contract/sandbox-tools.mjs');
  for (const cmd of [
    'wcc -o /mnt/shared/a.wasm /mnt/shared/a.c',
    'clang -O2 -o out.wasm main.c',
    'make -C /mnt/shared/proj',
    'tendril-build page /mnt/shared/ui /mnt/shared/out --lint /mnt/shared/ui/domain.mjs --incremental',
    'echo hi > /mnt/shared/out.txt',
    'ls && make',
  ]) {
    assert.equal(likelyMutatingShellCommand(cmd), true, `expected mutating: ${cmd}`);
  }
  for (const cmd of [
    'rg -n openWindow /mnt/shared',
    'ls -la /mnt/shared',
    'cat /mnt/shared/main.c',
    'wasm-tools validate /mnt/shared/a.wasm',
    'python --version',
  ]) {
    assert.equal(likelyMutatingShellCommand(cmd), false, `expected read-only: ${cmd}`);
  }
});

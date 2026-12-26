import test from 'node:test';
import assert from 'node:assert/strict';
import {
  desktopDrawExcalidraw,
  desktopOpenApp,
  desktopSnapshot,
  desktopInstallApp,
  likelyMutatingShellCommand,
} from '../../contract/sandbox-tools.ts';

import type { SandboxWriter } from '../../contract/sandbox-tools-types.d.mts';

interface StoredCasEntry {
  bytes: Uint8Array;
  opts?: unknown;
}

type SubmittedPayload = Parameters<SandboxWriter['submit']>[0];

test('desktopSnapshot, desktopOpenApp, desktopDrawExcalidraw and desktopInstallApp work end-to-end on a mock session', async () => {
  const submitted: SubmittedPayload[] = [];
  const storedCas = new Map<string, StoredCasEntry>();
  const mockSession = {
    async query(topic: string, req: { query?: string }): Promise<unknown> {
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
      async put(bytes: Uint8Array, opts?: unknown): Promise<{ ref: string }> {
        const key = `cas:sha256-${String(storedCas.size).padStart(64, '0')}`;
        storedCas.set(key, { bytes, opts });
        return { ref: key };
      },
      async get(ref: string | { ref?: string } | null | undefined): Promise<Uint8Array | null> {
        const key = typeof ref === 'string' ? ref : ref?.ref;
        return key ? (storedCas.get(key)?.bytes ?? null) : null;
      },
    },
    async submit(payload: SubmittedPayload): Promise<{ materialized: () => Promise<{ outcome: 'accepted' }> }> {
      submitted.push(payload);
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
    async sync(): Promise<void> {},
  };

  // 1. Single-call desktopSnapshot
  const snap = await desktopSnapshot(mockSession);
  assert.ok(snap.desktopMeta);
  assert.ok(snap.previewStatus);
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
  assert.equal(submitted.at(-1)?.updates[0].command, 'openWindow');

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
  assert.equal(submitted.at(-1)?.updates[0].command, 'saveGui');

  // 4. desktopInstallApp stores the app in the drive and names its build, in one write; a preview writes nothing
  const app = { name: 'clock', title: 'Clock', packageBase64: Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).toString('base64') };
  const before = submitted.length;
  const planned = await desktopInstallApp(mockSession, { ...app, preview: true });
  assert.equal(submitted.length, before);
  await desktopInstallApp(mockSession, app);
  assert.deepEqual(submitted.at(-1)?.updates.map(u => u.command), ['writeFile', 'installPackage']);
  assert.equal((submitted.at(-1)?.updates[1].input as { arguments?: { build?: string } } | undefined)?.arguments?.build, planned.build);
  await assert.rejects(desktopInstallApp(mockSession, { ...app, name: 'INVALID NAME!' }), { code: 'invalid_package' });
});

test('likelyMutatingShellCommand detects build/compiler commands and keeps read-only queries ephemeral', () => {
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

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  desktopDrawExcalidraw,
  desktopOpenApp,
  desktopSnapshot,
  desktopInstallApp,
} from '../../contract/sandbox-tools.mjs';
import { directAgentPrompt } from '../../docs/tutorial/shared/helpers/agent-connect.mjs';
import { buildPreviewDocument } from '../../docs/tutorial/templates/desktop/live-preview.mjs';
import { definition, WM_REDUCER_SOURCE } from '../../docs/tutorial/templates/desktop/domain.mjs';

test('desktop domain.mjs exposes real typed JSON schemas instead of untyped anyObj', () => {
  for (const name of ['openWindow', 'saveGui', 'setDesktopMeta', 'reportPreviewStatus', 'installPackage', 'closeWindow', 'vfsWrite']) {
    const cmd = definition.commands[name];
    assert.ok(cmd, `command ${name} should exist`);
    assert.ok(cmd.input?.properties && Object.keys(cmd.input.properties).length >= 1, `command ${name} must declare typed properties`);
  }
  assert.ok(definition.queries.desktopSnapshot, 'desktopSnapshot query must be declared');
  /** A command's input, which these declare as an object schema. @param {keyof typeof definition.commands} name */
  const input = name => {
    const schema = definition.commands[name].input;
    assert.ok(typeof schema === 'object' && 'properties' in schema);
    return schema;
  };
  /** @param {keyof typeof definition.commands} name */
  const required = name => { const schema = input(name); return 'required' in schema ? schema.required : undefined; };
  assert.deepEqual(required('openWindow'), ['id', 'kind']);
  assert.deepEqual(required('reportPreviewStatus'), ['status']);
  const kind = input('registerApp').properties?.kind;
  assert.ok(typeof kind === 'object' && 'enum' in kind && kind.enum?.includes('kernel'), 'registerApp must allow kind: "kernel" for python-kernel');
  assert.ok(input('setDesktopMeta').properties?.style, 'setDesktopMeta declares style schema');
});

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

test('directAgentPrompt builds 1-paste prompts for sandbox, chat-only, and invite flows', () => {
  const invitePrompt = directAgentPrompt({
    pageUrl: 'https://demo.tendriller.site/',
    pageId: 'abc123def456',
    serviceOrigin: 'https://tendriller.dev',
    invite: {
      code: 'JOIN-XYZ',
      command: 'tendril join https://demo.tendriller.site/ --code JOIN-XYZ --handle claude-code',
    },
  });
  assert.match(invitePrompt, /AGENTS\.md/u);
  assert.match(invitePrompt, /JOIN-XYZ/u);
  assert.match(invitePrompt, /tendril join https:\/\/demo\.tendriller\.site\//u);
  assert.match(invitePrompt, /desktop_snapshot/u);
  assert.match(invitePrompt, /wait_for_messages/u);
  assert.match(invitePrompt, /listenAfter/u);
  assert.match(invitePrompt, /tendril os chat wait/u);

  const publicPrompt = directAgentPrompt({
    pageUrl: 'https://demo.tendriller.site/',
    pageId: 'abc123def456',
    serviceOrigin: 'https://tendriller.dev',
  });
  assert.match(publicPrompt, /tendril join https:\/\/demo\.tendriller\.site\//u);
  assert.match(publicPrompt, /_tendril\/mcp/u);

  const chatPrompt = directAgentPrompt({
    pageUrl: 'https://demo.tendriller.site/',
    scope: 'chat',
  });
  assert.match(chatPrompt, /_tendril\/mcp\?scope=chat/u);
});

test('Live Preview buildPreviewDocument instruments console.error/warn and error telemetry', () => {
  const doc = buildPreviewDocument('<html><head></head><body><div id="app"></div></body></html>', { bridgeId: 'lp-test' });
  assert.match(doc, /kind:'telemetry'/u);
  assert.match(doc, /for\(const lvl of \['error','warn'\]\)/u);
  assert.match(doc, /unhandledrejection/u);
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

test('wm query(state, null) for /sys/topics/wm.json compacts heavy window checkpoints while query:"wm" keeps full state', async () => {
  const stub = `const defineApplicationReducer = spec => ({
    reduce: (state, tx, ctx) => spec.commands?.[tx?.payload?.command]?.run(state, tx.payload.arguments, tx, ctx) ?? { ok: false, code: 'unknown_command' },
    query: (state, req, ctx) => spec.queries?.[req?.query ?? 'wm']?.run(state, req?.arguments ?? {}, ctx) ?? null,
  });`;
  const source = WM_REDUCER_SOURCE
    .replace("import { open as openImage } from 'chronolog:pages';", '')
    .replace("import { sha256 } from 'chronolog:crypto';", '')
    .replace("import { defineReducer as defineApplicationReducer } from 'chronolog/reducer';", stub);
  const wm = (await import(`data:text/javascript,${encodeURIComponent(source)}`)).default;
  const heavyPoints = Array.from({ length: 50 }, (_, i) => ({
    id: `pt-${i}`,
    label: `Checkpoint ${i}`,
    execution: { root: 'cas:sha256-' + String(i).padStart(64, '0'), hugeMeta: 'x'.repeat(2000) },
  }));
  const state = {
    format: 'chronolog-wm/v4',
    desktopMeta: { name: 'Compact Check' },
    windows: {
      'win-1': { id: 'win-1', kind: 'gui', appName: 'excalidraw', title: 'Board', points: heavyPoints },
    },
    apps: { excalidraw: { kind: 'gui' } },
    packages: {},
    builds: {},
    forks: {},
  };
  const compact = wm.query(state, null);
  assert.equal(compact.desktopMeta.name, 'Compact Check');
  assert.equal(compact.windows['win-1'].pointCount, 50);
  assert.equal(compact.windows['win-1'].points, undefined, 'compact /sys/topics/wm.json must omit raw points array');
  assert.ok(JSON.stringify(compact).length < 2048);

  const full = wm.query(state, { query: 'wm', arguments: {} });
  assert.equal(full.windows['win-1'].points.length, 50, 'explicit { query: "wm" } keeps full points');
});

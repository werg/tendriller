import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import {
  desktopDrawExcalidraw,
  desktopOpenApp,
  desktopSnapshot,
  pageEnvApply,
  pagePackageInstall,
} from '../../contract/sandbox-tools.mjs';
import { directAgentPrompt, roomAgentSetup } from '../../docs/tutorial/shared/helpers/agent-connect.mjs';
import { buildPreviewDocument } from '../../docs/tutorial/templates/desktop/live-preview.mjs';
import { definition } from '../../docs/tutorial/templates/desktop/domain.mjs';

test('desktop domain.mjs exposes real typed JSON schemas instead of untyped anyObj', () => {
  for (const name of ['openWindow', 'saveGui', 'setDesktopMeta', 'reportPreviewStatus', 'installPackage', 'closeWindow', 'vfsWrite']) {
    const cmd = definition.commands[name];
    assert.ok(cmd, `command ${name} should exist`);
    assert.ok(cmd.input?.properties && Object.keys(cmd.input.properties).length >= 1, `command ${name} must declare typed properties`);
  }
  assert.ok(definition.queries.desktopSnapshot, 'desktopSnapshot query must be declared');
  assert.deepEqual(definition.commands.openWindow.input.required, ['id', 'kind']);
  assert.deepEqual(definition.commands.reportPreviewStatus.input.required, ['status']);
  assert.ok(definition.commands.registerApp.input.properties.kind.enum.includes('kernel'), 'registerApp must allow kind: "kernel" for python-kernel');
  assert.ok(definition.commands.setDesktopMeta.input.properties.style, 'setDesktopMeta declares style schema');
});

test('desktopSnapshot, desktopOpenApp, desktopDrawExcalidraw, pageEnvApply, and pagePackageInstall work end-to-end on a mock session', async () => {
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
      if (topic === 'os/desktop' && req.query === 'environment') {
        return { revision: 3, packages: { jq: 'cas:sha256-' + '1'.repeat(64) } };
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

  // 4. pageEnvApply preview defaults to dry-run and commits when preview: false
  const envLock = {
    format: 'chronolog-env/v1',
    packages: { jq: 'cas:sha256-' + '1'.repeat(64), cmark: 'cas:sha256-' + '2'.repeat(64) },
    seeds: { '/mnt/shared/welcome.txt': 'hello\n' },
  };
  const prevCount = submitted.length;
  const plan = await pageEnvApply(mockSession, { lock: envLock, topic: 'os/desktop' });
  assert.equal(plan.preview, true);
  assert.equal(plan.changed, true);
  assert.equal(plan.addedPackages.length, 1);
  assert.equal(plan.addedPackages[0].name, 'cmark');
  assert.equal(submitted.length, prevCount, 'preview: true must not submit');

  const applied = await pageEnvApply(mockSession, { lock: envLock, topic: 'os/desktop', preview: false, operationId: 'env-op-1' });
  assert.equal(applied.applied, true);
  assert.equal(submitted.length, prevCount + 1);
  assert.equal(submitted.at(-1).updates[0].command, 'applyEnv');

  // 5. pagePackageInstall preview & commit for WASI CLI binary (valid ABI + rejects invalid ABI)
  // Minimal valid WASI CLI module: exports `memory` (1 page) and `_start` (noop func).
  const validWasiWasm = Uint8Array.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x04, 0x01, 0x60, 0x00, 0x00,             // type section: () -> ()
    0x03, 0x02, 0x01, 0x00,                         // func section: 1 func of type 0
    0x05, 0x03, 0x01, 0x00, 0x01,                   // memory section: min 1 page
    0x07, 0x13, 0x02,                               // export section: 2 exports
      0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, // "memory" -> mem 0
      0x06, 0x5f, 0x73, 0x74, 0x61, 0x72, 0x74, 0x00, 0x00, // "_start" -> func 0
    0x0a, 0x04, 0x01, 0x02, 0x00, 0x0b,             // code section: empty body
  ]);
  const validWasmB64 = Buffer.from(validWasiWasm).toString('base64');
  const emptyWasmB64 = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).toString('base64');
  await assert.rejects(
    pagePackageInstall(mockSession, { kind: 'cli', name: 'badtool', wasmBase64: emptyWasmB64, topic: 'os/desktop' }),
    /WASI ABI invalid/u,
  );
  const pkgPreview = await pagePackageInstall(mockSession, { kind: 'cli', name: 'mytool', wasmBase64: validWasmB64, topic: 'os/desktop' });
  assert.equal(pkgPreview.preview, true);
  assert.equal(pkgPreview.targetPath, '/pkg/mytool');
  assert.equal(pkgPreview.abi?.format, 'wasi-proc-v3');
  const pkgInstalled = await pagePackageInstall(mockSession, { kind: 'cli', name: 'mytool', wasmBase64: validWasmB64, topic: 'os/desktop', preview: false });
  assert.equal(pkgInstalled.installed, true);
  assert.ok(pkgInstalled.ref.startsWith('cas:sha256-'));

  // Rejected invalid GUI package name
  await assert.rejects(
    pagePackageInstall(mockSession, { kind: 'gui', name: 'INVALID NAME!', packageBase64: validWasmB64 }),
    /Invalid GUI package name/u,
  );
});

test('directAgentPrompt tailors 1-paste prompts for Claude Code, Antigravity, Codex, and Cursor with discovery & invite code', () => {
  for (const platform of ['claude', 'antigravity', 'codex', 'cursor']) {
    const prompt = directAgentPrompt({
      platform,
      pageUrl: 'https://demo.tendriller.site/',
      pageId: 'abc123def456',
      serviceOrigin: 'https://tendriller.dev',
      invite: {
        code: 'JOIN-XYZ',
        command: 'tendril workspace join --service https://tendriller.dev --code JOIN-XYZ --handle claude-code',
      },
    });
    assert.match(prompt, /AGENTS\.md/u);
    assert.match(prompt, /JOIN-XYZ/u);
    assert.match(prompt, /desktop_snapshot/u);
    assert.match(prompt, /tendril os env apply/u);
  }
  assert.ok(roomAgentSetup('antigravity', 'https://chronolog-os.tendriller.site')?.text.includes('chronolog-room'));
});

test('Live Preview buildPreviewDocument instruments console.error/warn and error telemetry', () => {
  const doc = buildPreviewDocument('<html><head></head><body><div id="app"></div></body></html>', { bridgeId: 'lp-test' });
  assert.match(doc, /kind:'telemetry'/u);
  assert.match(doc, /for\(const lvl of \['error','warn'\]\)/u);
  assert.match(doc, /unhandledrejection/u);
});

test('Desktop ships AGENTS.md, desktop-agent.json, Connect Agent CTAs, Agent Presence UX, and MCP/CLI wiring', () => {
  assert.equal(existsSync(new URL('../../docs/tutorial/templates/desktop/AGENTS.md', import.meta.url)), true);
  const manifest = JSON.parse(readFileSync(new URL('../../docs/tutorial/templates/desktop/desktop-agent.json', import.meta.url), 'utf8'));
  assert.equal(manifest.format, 'chronolog-desktop-agent/v1');
  assert.ok(manifest.mcpTools.observe.includes('desktop_snapshot'));
  assert.ok(manifest.mcpTools.adminUpgrade.includes('page_env_apply'));

  const html = readFileSync(new URL('../../docs/tutorial/templates/desktop/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="open-connect-agent-top"/u);
  assert.match(html, /id="welcome-connect-agent"/u);
  assert.match(html, /id="widget-connect-agent"/u);
  assert.match(html, /id="agent-activity-pill"/u);
  assert.match(html, /id="agent-follow-btn"/u);
  assert.match(html, /id="agent-rewind-btn"/u);
  assert.match(html, /href="\.\/AGENTS\.md"/u);

  const pageTs = readFileSync(new URL('../../server/src/page.ts', import.meta.url), 'utf8');
  assert.match(pageTs, /rest === "\.well-known\/desktop-agent\.json"/u);

  const gateway = readFileSync(new URL('../../server/src/mcp-gateway.ts', import.meta.url), 'utf8');
  const stdio = readFileSync(new URL('../../tools/cli/lib/mcp-stdio.mjs', import.meta.url), 'utf8');
  const cli = readFileSync(new URL('../../tools/cli/lib/cli.mjs', import.meta.url), 'utf8');
  for (const toolName of ['desktop_snapshot', 'desktop_open_app', 'desktop_draw_excalidraw', 'desktop_notebook_run', 'page_env_apply', 'page_package_install']) {
    assert.match(gateway, new RegExp(`'${toolName}'`, 'u'), `hosted MCP declares ${toolName}`);
    assert.match(stdio, new RegExp(`'${toolName}'`, 'u'), `local stdio MCP declares ${toolName}`);
  }
  assert.match(cli, /if \(command === 'os'\)/u, 'tendril CLI exposes os subcommand');
});

test('likelyReadOnlyShellCommand keeps known read-only queries ephemeral and submits everything else at once', async () => {
  const { likelyReadOnlyShellCommand } = await import('../../contract/sandbox-tools.mjs');
  for (const cmd of [
    'rg -n openWindow /mnt/shared',
    'ls -la /mnt/shared',
    'cat /mnt/shared/main.c',
    'git status',
    'grep -r x /mnt 2>&1 | wc -l',
    'echo ok > /dev/null',
  ]) {
    assert.equal(likelyReadOnlyShellCommand(cmd), true, `expected read-only: ${cmd}`);
  }
  for (const cmd of [
    'wcc -o /mnt/shared/a.wasm /mnt/shared/a.c',
    'clang -O2 -o out.wasm main.c',
    'make -C /mnt/shared/proj',
    'tendril-build page /mnt/shared/ui /mnt/shared/out --lint /mnt/shared/ui/domain.mjs --incremental',
    'echo hi > /mnt/shared/out.txt',
    'ls && make',
    'python --version',
    'ls $(touch /mnt/x)',
    'find /mnt -delete',
  ]) {
    assert.equal(likelyReadOnlyShellCommand(cmd), false, `expected submitted at once: ${cmd}`);
  }
});

test('desktop simulation catalog uses light durable cadences and declarative tendril.json manifest', async () => {
  const { simulations } = await import('../../docs/tutorial/templates/desktop/simulation-catalog.mjs');
  const doom = simulations.find((s) => s.id === 'freedoom');
  const life = simulations.find((s) => s.id === 'life');
  assert.ok(doom && doom.segment >= doom.hz * 15, 'freedoom commits at most 1 durable segment per 15s');
  assert.ok(doom.snapshotSeconds >= 300, 'freedoom snapshots at most every 5 min');
  assert.ok(life && life.segment >= life.hz * 20, 'life commits at most 1 durable segment per 20s');
  assert.ok(life.snapshotSeconds >= 240, 'life snapshots at most every 4 min');

  const manifest = JSON.parse(readFileSync(new URL('../../docs/tutorial/templates/desktop/tendril.json', import.meta.url), 'utf8'));
  assert.equal(manifest.format, 'tendriller-page/v1');
  assert.equal(manifest.entry, 'page.mjs');
  assert.equal(typeof manifest.worker, 'object');
  assert.equal(manifest.worker.derive, 'submitters');
  assert.equal(manifest.worker.settlement, 'os');
  assert.equal(manifest.worker.osTools?.osTopic, 'os/desktop');
  assert.deepEqual(manifest.modules, ['sim', 'worker-extensions.mjs']);

  // Verify File Explorer does not reference sqlBar in TDZ before initialization
  const wsApps = readFileSync(new URL('../../docs/tutorial/templates/desktop/workspace-apps.mjs', import.meta.url), 'utf8');
  const declIdx = wsApps.indexOf('let sqlBar = null');
  const callIdx = wsApps.indexOf('updateMountButtons();');
  assert.ok(declIdx > 0 && declIdx < callIdx, 'sqlBar must be initialized before updateMountButtons() runs');
});

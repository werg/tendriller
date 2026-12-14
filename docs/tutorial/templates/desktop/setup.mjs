import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { importWasmOs, provisionDeclarativeSandbox } from '@tendriller/kit/helpers/wasm-os-setup';
import { STARTER_BUILD_APPS } from '@tendriller/kit/helpers/wasm-builder';
import { openNativePage } from '@tendriller/kit/native-page';
import { osSettlement } from '@tendriller/kit/helpers/os-settlement';
import { definition, imports, topics } from './domain.mjs';
import { guestsOf, setGuestDeciders } from '@tendriller/core/log-admission';

const STARTER_INDEX = '<!doctype html><html><body style="margin:0;padding:12px;color-scheme:light dark;background:light-dark(#fffdf7,#111c17);color:CanvasText;font-family:system-ui,sans-serif"><div id="app">Loading…</div><script type="module" src="./page.mjs"></script></body></html>';
const STARTER_PAGE = [
  ['import { createLiveView }', 'from', "'@chronolog/peer-session/browser';"].join(' '),
  'const label: string = "Hello from Desktop Oxc Wasm!";',
  'const el = document.getElementById("app") ?? document.body;',
  'el.innerHTML = `<h2 style="margin:0;font-family:sans-serif;color-scheme:light dark;color:CanvasText">${label} (liveView=${typeof createLiveView})</h2><p style="margin:6px 0 0;color:light-dark(#466454,#b8cfc4);font-size:13px">Version 1 · editable live by humans and agents.</p>`;',
].join('\n');
const STARTER_MANIFEST = JSON.stringify({ entry: 'page.tsx', html: 'index.html' }, null, 2);
const STARTER_CSV = [
  'region,product,revenue,units',
  'NA,Wasm Edge,4200,35',
  'EU,Wasm Edge,3600,30',
  'APAC,Sync Log,5100,51',
  'NA,Sync Log,2900,29',
  'EU,CAS Vault,4700,19',
  'APAC,CAS Vault,3100,14',
].join('\n') + '\n';
const STARTER_NOTES = [
  '# Chronolog Workspace Notes',
  '',
  'Edit this file in **Markdown Preview**, `tui-edit`, or via an MCP agent.',
  '',
  '## Included Tools',
  '- `/pkg/tendril-build` — Oxc Wasm TypeScript/JSX compiler',
  '- `/pkg/sqlite3` — SQLite 3 CLI over demand-paged `/mnt`',
  '- `/pkg/jq`, `/pkg/rg`, `/pkg/fd` — fast data & code search',
  '- CAS-native `git` — commit, log, and diff without a server',
  '',
  '> Tip: Press `Ctrl+K` / `Cmd+K` anywhere to open the Quick Command Palette.',
].join('\n') + '\n';

export const DESKTOP_SANDBOX = Object.freeze({
  name: 'desktop',
  domain: 'os',
  drive: 'vfs',
  claimedAccounts: false,
  anonymousNames: 'allow',
  topics: ['source/desktop', 'procs', 'db'],
  writes: ['procs', 'source/desktop', 'mail', 'sudo'],
  installBuilder: true,
  installSdk: true,
  dirs: [
    '/shared', '/shared/app', '/shared/assets', '/shared/packages', '/shared/builds',
    '/shared/apps', '/shared/apps/plasma-c', '/shared/apps/mandelbrot-wat',
    '/shared/apps/wordstats-c', '/shared/apps/rust-life', '/shared/apps/rust-life/src',
  ],
  seed: [
    { path: '/shared/app/index.html', text: STARTER_INDEX, mediaType: 'text/html' },
    { path: '/shared/app/page.tsx', text: STARTER_PAGE, mediaType: 'text/plain' },
    { path: '/shared/app/tendril.json', text: STARTER_MANIFEST, mediaType: 'application/json' },
    { path: '/shared/sales.csv', text: STARTER_CSV, mediaType: 'text/csv' },
    { path: '/shared/notes.txt', text: STARTER_NOTES, mediaType: 'text/markdown' },
    ...STARTER_BUILD_APPS.flatMap(app => [
      { path: app.sourcePath, text: app.source, mediaType: 'text/plain' },
      ...(app.manifestPath && app.manifest ? [{ path: app.manifestPath, text: app.manifest, mediaType: 'text/plain' }] : []),
    ]),
  ],
  tools: [
    { name: 'js', description: 'JavaScript (QuickJS)' },
    { name: 'py', description: 'Python (RustPython)' },
    { name: 'jq', description: 'jaq JSON processor (wasm32-wasip1)' },
    { name: 'sqlite3', description: 'SQLite 3 CLI over /mnt VFS (wasm32-wasip1)' },
    { name: 'rg', description: 'ripgrep fast recursive search (wasm32-wasip1)' },
    { name: 'fd', description: 'fd fast file finder (wasm32-wasip1)' },
    { name: 'tree-sitter', description: 'tree-sitter AST parser CLI (wasm32-wasip1)' },
    { name: 'wasm-tools', description: 'WebAssembly binary inspector, WAT parser & validator (wasm32-wasip1)' },
    { name: 'wcc', description: 'Self-hosted C-to-Wasm compiler (XCC, 340 KiB, Nix-built) with libc/headers' },
  ],
  apps: [
    { name: 'tui-repl', kind: 'tui' },
    { name: 'tui-edit', kind: 'tui' },
    { name: 'kilo', kind: 'tui' },
    { name: 'pi', kind: 'tui' },
    { name: 'canvas-paint', kind: 'canvas' },
    { name: 'data-explorer', kind: 'view' },
    { name: 'life-sim', kind: 'canvas' },
    { name: 'chip8', kind: 'canvas' },
    { name: 'calc-grid', kind: 'canvas' },
    { name: 'canvas-diagram', kind: 'canvas' },
  ],
});

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  const data = await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid });
  if (data.dataInitialized) await setUpDesktop(context);
  return { ...prepared, ...data };
}

async function setUpDesktop(context) {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters', settlement: osSettlement });
  try {
    const app = owner.app;
    const { registeredApps } = await provisionDeclarativeSandbox(app, DESKTOP_SANDBOX, {
      callerDir: import.meta.dirname,
    });
    const { bindOsServices } = await importWasmOs('os.mjs', { callerDir: import.meta.dirname });
    const bindings = app.session.authority.latest().registers.bindings;
    const mail = bindings.has('mail') ? null : 'mail';
    const sudo = bindings.has('sudo') ? null : 'sudo';
    if (mail || sudo) await bindOsServices(app, { name: 'desktop', mail, sudo });
    // Guests of a page that takes guest writes decide derivations too (their runs count for
    // trusting readers): the owner opts them in
    const guestWho = guestsOf(app)?.who ?? null;
    if (guestWho !== null) await setGuestDeciders(app, guestWho);
    if (registeredApps.length > 0) {
      const op = await app.submit({
        domain: 'os',
        operationId: `wm.registerApps.${globalThis.crypto.randomUUID()}`,
        updates: registeredApps.map(reg => ({
          topic: 'wm',
          command: 'registerApp',
          input: { command: 'registerApp', arguments: reg },
        })),
      });
      await op.materialized();
    }
    await app.sync();
  } finally {
    await owner.close();
  }
}

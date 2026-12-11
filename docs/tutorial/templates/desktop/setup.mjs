import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import {
  ensureProcTreeTopic,
  ensureSourceRepoTopic,
  ensureVfsDirs,
  ensureWasmOsTopic,
  seedVfsFiles,
} from '@tendriller/kit/helpers/wasm-os-setup';
import { openNativePage } from '@tendriller/kit/native-page';
import { definition, imports, topics } from './domain.mjs';

export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}) {
  const prepared = await prepareHost(context, { definition });
  const data = await initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid });
  if (data.dataInitialized) await setUpDesktop(context);
  return { ...prepared, ...data };
}

async function setUpDesktop(context) {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters' });
  try {
    const app = owner.app;

    // 1. Seed starter workspace directories & files on `/mnt` (`vfs`)
    await ensureVfsDirs(app, ['/shared', '/shared/app', '/shared/assets']);
    const starterIndex = '<!doctype html><html><body style="margin:0;padding:12px;background:#ffffff;color:#0f172a;font-family:system-ui,sans-serif"><div id="app">Loading…</div><script type="module" src="./page.mjs"></script></body></html>';
    const starterPage = [
      ['import { createLiveView }', 'from', "'@chronolog/peer-session/browser';"].join(' '),
      'const label: string = "Hello from Desktop Oxc Wasm!";',
      'const el = document.getElementById("app") ?? document.body;',
      'el.innerHTML = `<h2 style="margin:0;font-family:sans-serif;color:#0f172a">${label} (liveView=${typeof createLiveView})</h2><p style="margin:6px 0 0;color:#475569;font-size:13px">Version 1 · editable live by humans and agents.</p>`;',
    ].join('\n');
    const starterManifest = JSON.stringify({ entry: 'page.tsx', html: 'index.html' }, null, 2);
    const starterCsv = [
      'region,product,revenue,units',
      'NA,Wasm Edge,4200,35',
      'EU,Wasm Edge,3600,30',
      'APAC,Sync Log,5100,51',
      'NA,Sync Log,2900,29',
      'EU,CAS Vault,4700,19',
      'APAC,CAS Vault,3100,14',
    ].join('\n') + '\n';
    const starterNotes = [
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

    await seedVfsFiles(app, [
      { path: '/shared/app/index.html', text: starterIndex, mediaType: 'text/html' },
      { path: '/shared/app/page.tsx', text: starterPage, mediaType: 'text/plain' },
      { path: '/shared/app/tendril.json', text: starterManifest, mediaType: 'application/json' },
      { path: '/shared/sales.csv', text: starterCsv, mediaType: 'text/csv' },
      { path: '/shared/notes.txt', text: starterNotes, mediaType: 'text/markdown' },
    ]);

    // 2. Bind `os/desktop` (`@chronolog/wasm-os`) + core `/pkg/*` Wasm tools
    const { artifactsDir } = await ensureWasmOsTopic(app, {
      name: 'desktop',
      domain: 'os',
      drive: 'vfs',
      claimedAccounts: false,
      installBuilder: true,
      installSdk: true,
      tools: [
        { name: 'jq', description: 'jaq JSON processor (wasm32-wasip1)' },
        { name: 'sqlite3', description: 'SQLite 3 CLI over /mnt VFS (wasm32-wasip1)' },
        { name: 'rg', description: 'ripgrep fast recursive search (wasm32-wasip1)' },
        { name: 'fd', description: 'fd fast file finder (wasm32-wasip1)' },
      ],
      callerDir: import.meta.dirname,
    });

    // 3. Bind CAS-native Git source repo (`source/desktop`)
    await ensureSourceRepoTopic(app, { topic: 'source/desktop', domain: 'os', allowPublicPush: true });

    // 4. Bind `procs` (`chronolog/proc-tree`) with all 5 pre-compiled interactive Wasm apps
    const registeredApps = await ensureProcTreeTopic(app, {
      topic: 'procs',
      domain: 'os',
      artifactsDir,
      apps: [
        { name: 'tui-repl', kind: 'tui' },
        { name: 'tui-edit', kind: 'tui' },
        { name: 'canvas-paint', kind: 'canvas' },
        { name: 'data-explorer', kind: 'view' },
        { name: 'life-sim', kind: 'canvas' },
      ],
    });

    // 5. Register all 5 interactive Wasm apps on `wm`
    for (const reg of registeredApps) {
      await (await app.write('wm', 'registerApp', {
        command: 'registerApp',
        arguments: reg,
      })).materialized();
    }
    await app.sync();
  } finally {
    await owner.close();
  }
}

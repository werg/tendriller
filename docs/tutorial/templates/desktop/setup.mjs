import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { importWasmOs, provisionDeclarativeSandbox } from '@tendriller/kit/helpers/wasm-os-setup';
import { STARTER_BUILD_APPS } from '@tendriller/kit/helpers/wasm-builder';
import { openNativePage } from '@tendriller/kit/native-page';
import { osSettlement } from '@tendriller/kit/helpers/os-settlement';
import { definition, imports, topics } from './domain.mjs';
import { guestsOf, setGuestDeciders } from '@tendriller/core/log-admission';
import { REPORT_PATH, REPORT_SCRIPT } from './desktop-scenes.mjs';
import { EXPLORE_NOTEBOOK_PATH, EXPLORE_NOTEBOOK_TEXT } from './notebook-seed.mjs';

// A phase of the Desktop's setup, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as
// it is when no tracer is installed (every normal run), else timed and nested by the tracer.
const traceSpan = (name, run) => {
  const tracer = globalThis[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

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
  'Edit this file in **Files**, from the **Terminal**, or ask **Pi Agent**.',
  '',
  '## Included Tools',
  '- `/pkg/tendril-build` — Oxc Wasm TypeScript/JSX compiler',
  '- `/pkg/nano`, `/pkg/sqlite3`, `/pkg/bc` — run in the terminal: try `nano notes.txt`',
  '- `/pkg/less`, `/pkg/lua`, `/pkg/gawk`, `/pkg/sed`, `/pkg/diff`, `/pkg/xz` and more from nixpkgs',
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
  // The preinstalled /pkg image includes the programs built with Wasm exceptions (less, lua, diff).
  exceptions: 'wasm-eh-v1',
  dirs: [
    '/shared', '/shared/app', '/shared/assets', '/shared/packages', '/shared/builds',
    '/shared/apps', '/shared/apps/plasma-c', '/shared/apps/mandelbrot-wat',
    '/shared/apps/wordstats-c', '/shared/apps/rust-life', '/shared/apps/rust-life/src', '/shared/demo',
  ],
  seed: [
    { path: '/shared/app/index.html', text: STARTER_INDEX, mediaType: 'text/html' },
    { path: '/shared/app/page.tsx', text: STARTER_PAGE, mediaType: 'text/plain' },
    { path: '/shared/app/tendril.json', text: STARTER_MANIFEST, mediaType: 'application/json' },
    { path: '/shared/sales.csv', text: STARTER_CSV, mediaType: 'text/csv' },
    { path: '/shared/notes.txt', text: STARTER_NOTES, mediaType: 'text/markdown' },
    // The program the Welcome scene "Fork a running program" runs
    { path: REPORT_PATH, text: REPORT_SCRIPT, mediaType: 'text/x-python' },
    // The notebook the Notebook app opens with; its cells read /mnt/shared/sales.csv
    { path: EXPLORE_NOTEBOOK_PATH, text: EXPLORE_NOTEBOOK_TEXT, mediaType: 'application/x-ipynb+json' },
    ...STARTER_BUILD_APPS.flatMap(app => [
      { path: app.sourcePath, text: app.source, mediaType: 'text/plain' },
      ...(app.manifestPath && app.manifest ? [{ path: app.manifestPath, text: app.manifest, mediaType: 'text/plain' }] : []),
    ]),
  ],
  tools: [
    { name: 'js', description: 'JavaScript (QuickJS)' },
    { name: 'jq', description: 'jaq JSON processor (wasm32-wasip1)' },
    { name: 'rg', description: 'ripgrep fast recursive search (wasm32-wasip1)' },
    { name: 'fd', description: 'fd fast file finder (wasm32-wasip1)' },
    { name: 'tree-sitter', description: 'tree-sitter AST parser CLI (wasm32-wasip1)' },
    { name: 'wasm-tools', description: 'WebAssembly binary inspector, WAT parser & validator (wasm32-wasip1)' },
    { name: 'wcc', description: 'Self-hosted C-to-Wasm compiler (XCC, 340 KiB, Nix-built) with libc/headers' },
  ],
  apps: [
    { name: 'pi', kind: 'tui' },
  ],
});

// Root by consensus counts members only, at least two of them: anyone may write on the public demo,
// and an anonymous identity costs nothing, so guests' ballots would let one person vote root
// through alone. agent.mjs brings pages bound before this rule to it.
export const DESKTOP_SUDO = Object.freeze({ voters: 'members', minQuorum: 2 });

// `--access` (or the template's `demo` preset, which sets write-anonymous) decides who may use it
export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}, publication) {
  const prepared = await traceSpan('init:prepare-host', () => prepareHost(context, { definition }));
  publication?.prepare();
  // The Desktop is set up in the page data's session (`withOwner`), opened as the Desktop's own
  // (its definition, submitters trusted for derivations). That session creates the log of an
  // agent-first Desktop, so it brings the OS's settlement, as the browser worker (worker.mjs) and
  // agent.mjs do: a Desktop's finality never depends on who created it. (A session's `settlement`
  // matters only when it creates the log; every later open keeps the log's own.)
  let setUp = false;
  // This owner only provisions and publishes. Probing the job descriptors
  // for future machine runs adds one request per job to this short session.
  const data = await traceSpan('init:page-data', () => initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid,
    open: { definition, derive: 'submitters', settlement: osSettlement, syncIntervalMs: 0, prefetch: false },
    withOwner: async owner => {
      await traceSpan('init:desktop', () => setUpDesktop(owner.app, context));
      setUp = true;
    },
    ...(publication ? { withInitializedOwner: owner => publication.publish(owner.session) } : {}),
  }));
  // A kit without `withOwner` closed its session: the Desktop opens its own
  if (data.dataInitialized && !setUp) await traceSpan('init:desktop', () => openForDesktop(context));
  return { ...prepared, ...data };
}

async function openForDesktop(context) {
  const owner = await openNativePage(context, { definition, imports, topics, derive: 'submitters', settlement: osSettlement, syncIntervalMs: 0, prefetch: false });
  try {
    await setUpDesktop(owner.app, context);
  } finally {
    await owner.close();
  }
}

async function setUpDesktop(app, context) {
  const { bindOsServices, prepareOsServiceBindings } = await importWasmOs('os.mjs', { callerDir: import.meta.dirname });
  const bindings = () => app.session.authority.latest().registers.bindings;
  const missingServices = () => ({
    mail: bindings().has('mail') ? null : 'mail',
    sudo: bindings().has('sudo') ? null : 'sudo',
  });
  const { registeredApps } = await traceSpan('desktop:sandbox', () => provisionDeclarativeSandbox(app, DESKTOP_SANDBOX, {
    callerDir: import.meta.dirname,
    // The host's one shared copy of the OS image: the page stores and uploads none of it
    host: context.host,
    sync: false,
    alsoBindOnCreate: () => {
      const { mail, sudo } = missingServices();
      return mail || sudo ? prepareOsServiceBindings(app, { name: 'desktop', mail, sudo, pendingAccounts: true, ...DESKTOP_SUDO }) : [];
    },
  }));
  const { mail, sudo } = missingServices();
  if (mail || sudo) await traceSpan('desktop:os-services', () => bindOsServices(app, { name: 'desktop', mail, sudo, ...DESKTOP_SUDO }));
  // Guests of a page that takes guest writes decide derivations too (their runs count for
  // trusting readers): the owner opts them in
  const guestWho = guestsOf(app)?.who ?? null;
  if (guestWho !== null) await traceSpan('desktop:guest-deciders', () => setGuestDeciders(app, guestWho));
  // The notebook kernel (`python3 -u -m chronolog_kernel`) runs on the OS's CPython process
  // program: the same descriptor, packages and per-input budget as `python` in a terminal.
  const python = bindings().get('os/desktop')?.config?.jobs?.python3;
  const pythonDescriptor = typeof python === 'string' ? python : python?.descriptor;
  if (typeof pythonDescriptor === 'string') registeredApps.push({ name: 'python-kernel', kind: 'kernel', descriptorRef: pythonDescriptor });
  if (registeredApps.length > 0) {
    const op = await traceSpan('desktop:register-apps', () => app.submit({
      domain: 'os',
      // Public descriptors already bound to this page's process tree. A
      // private command cannot rely on its encrypted arguments to declare them.
      content: registeredApps.map(reg => reg.descriptorRef.slice('cas:sha256-'.length)),
      operationId: `wm.registerApps.${globalThis.crypto.randomUUID()}`,
      updates: registeredApps.map(reg => ({
        topic: 'wm',
        command: 'registerApp',
        input: { command: 'registerApp', arguments: reg },
      })),
    }));
    const done = await traceSpan('desktop:register-apps-materialized', () => op.materialized());
    if (done.outcome !== 'accepted') throw new Error(`DESKTOP_APPS_FAILED:${done.rejectionCode ?? 'refused'}`);
  }
  await traceSpan('desktop:sync', () => app.sync());
}

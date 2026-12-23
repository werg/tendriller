import { prepareHost } from '@tendriller/kit/helpers/prepare-host';
import { initializePageData } from '@tendriller/kit/helpers/page-data';
import { importWasmOs, provisionDeclarativeSandbox, STANDARD_SANDBOX_TOOLS } from '@tendriller/kit/helpers/wasm-os-setup';
import { STARTER_BUILD_APPS } from '@tendriller/kit/helpers/wasm-builder';
import { osSettlement } from '@tendriller/kit/helpers/os-settlement';
import { definition, imports, desktopInitialTopics, resolveDesktopDomain } from './domain.mjs';
import { guestsOf, setGuestDeciders } from '@tendriller/core/log-admission';
import { REPORT_PATH, REPORT_SCRIPT } from './desktop-scenes.mjs';
import { EXPLORE_NOTEBOOK_PATH, EXPLORE_NOTEBOOK_TEXT } from './notebook-seed.mjs';

// A phase of the Desktop's setup, for the bench's trace (scripts/bench/trace-preload.mjs): `run()` as
// it is when no tracer is installed (every normal run), else timed and nested by the tracer.
/**
 * @template T
 * @param {string} name
 * @param {() => T} run
 * @returns {T}
 */
const traceSpan = (name, run) => {
  const tracer = /** @type {Partial<Record<symbol, { span(name: string, run: () => T): T }>>} */ (/** @type {unknown} */ (globalThis))[Symbol.for('tendriller.trace')];
  return tracer ? tracer.span(name, run) : run();
};

const STARTER_INDEX = '<!doctype html><html><body style="margin:0;padding:16px;color-scheme:light dark;background:light-dark(#fffdf7,#111c17);color:CanvasText;font-family:system-ui,sans-serif"><div id="app">Loading…</div><script type="module" src="./page.mjs"></script></body></html>';
const STARTER_PAGE = [
  'const title: string = "Hello from Chronolog OS Live Preview!";',
  'const el = document.getElementById("app") ?? document.body;',
  'let clicks: number = 0;',
  'const render = () => {',
  '  el.innerHTML = `<h2 style="margin:0 0 6px;font-size:18px">${title}</h2>`',
  '    + `<p style="margin:0 0 12px;color:light-dark(#466454,#b8cfc4);font-size:13px">Edit <code>/shared/app/page.tsx</code> in Files or Terminal, then click <strong>Build &amp; Reload</strong>. Add <code>/shared/app/api.mjs</code> or <code>api.py</code> to handle <code>/api/*</code> routes.</p>`',
  '    + `<button id="inc" style="padding:6px 12px;border-radius:8px;border:1px solid #3c5c4b;background:#1c3327;color:#e8f5ee;cursor:pointer;font:13px system-ui">Clicks: ${clicks}</button>`;',
  '  el.querySelector("#inc")?.addEventListener("click", () => { clicks += 1; render(); });',
  '};',
  'render();',
].join('\n');
const STARTER_PAGE_JS = STARTER_PAGE
  .replace('const title: string =', 'const title =')
  .replace('let clicks: number =', 'let clicks =');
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
  '- `/pkg/chronolog-tools` — native WASI `npm`, `npx`, `make`, `zip`, `unzip`, `curl`, `wget`, and HTTPS `git`',
  '- `/pkg/nano`, `/pkg/sqlite3`, `/pkg/bc` — run in the terminal: try `nano notes.txt`',
  '- `/pkg/less`, `/pkg/lua`, `/pkg/gawk`, `/pkg/sed`, `/pkg/diff`, `/pkg/xz` and more from nixpkgs',
  '- `/pkg/jq`, `/pkg/rg`, `/pkg/fd` — fast data & code search',
  '- Full CAS-native `git` — status, diff, branch, merge, stash, blame, log, and Tendril remotes',
  '',
  '> Tip: Press `Ctrl+K` / `Cmd+K` anywhere to open the Quick Command Palette.',
].join('\n') + '\n';

export const DESKTOP_SANDBOX = Object.freeze({
  name: 'desktop',
  drive: 'vfs',
  claimedAccounts: false,
  anonymousNames: 'allow',
  topics: ['source', 'proc-tree', 'db'],
  writes: ['proc-tree', 'source', 'db', 'wm', 'mail', 'sudo'],
  installBuilder: true,
  installSdk: true,
  // The preinstalled /pkg image includes the programs built with Wasm exceptions (less, lua, diff).
  exceptions: 'wasm-eh-v1',
  // A vote the page's members passed runs its command as root: `pkg add` in the terminal (root-runs.mjs)
  sudo: 'sudo',
  dirs: [
    '/shared', '/shared/app', '/shared/assets', '/shared/packages', '/shared/builds',
    '/shared/apps', '/shared/apps/plasma-c', '/shared/apps/mandelbrot-wat',
    '/shared/apps/wordstats-c', '/shared/apps/rust-life', '/shared/apps/rust-life/src', '/shared/demo',
  ],
  seed: [
    { path: '/shared/app/index.html', text: STARTER_INDEX, mediaType: 'text/html' },
    { path: '/shared/app/page.tsx', text: STARTER_PAGE, mediaType: 'text/plain' },
    { path: '/shared/app/page.mjs', text: STARTER_PAGE_JS, mediaType: 'text/javascript' },
    { path: '/shared/app/tendril.json', text: STARTER_MANIFEST, mediaType: 'application/json' },
    { path: '/shared/sales.csv', text: STARTER_CSV, mediaType: 'text/csv' },
    { path: '/shared/notes.txt', text: STARTER_NOTES, mediaType: 'text/markdown' },
    // The program the Welcome scene "Fork a running program" runs
    { path: REPORT_PATH, text: REPORT_SCRIPT, mediaType: 'text/x-python' },
    // The notebook the Notebook app opens with; its cells read /mnt/shared/sales.csv
    { path: EXPLORE_NOTEBOOK_PATH, text: EXPLORE_NOTEBOOK_TEXT, mediaType: 'application/x-ipynb+json' },
    ...STARTER_BUILD_APPS.map(app => ({ path: app.sourcePath, text: app.source, mediaType: 'text/plain' })),
  ],
  tools: STANDARD_SANDBOX_TOOLS,
  apps: [
    { name: 'pi', kind: 'tui' },
  ],
});

// Root by consensus counts members only, at least two of them: anyone may write on the public demo,
// and an anonymous identity costs nothing, so guests' ballots would let one person vote root
// through alone. agent.mjs brings pages bound before this rule to it.
export const DESKTOP_SUDO = Object.freeze({ voters: 'members', minQuorum: 2 });

/** @typedef {NonNullable<NonNullable<Parameters<typeof provisionDeclarativeSandbox>[2]>['initialBindings']>} SandboxBindings */
/** @typedef {{ prepare(): void, publish(session: import('@chronolog/peer-session').LogApplicationSession): unknown }} Publication */

// `--access` (or the template's `demo` preset, which sets write-anonymous) decides who may use it
/**
 * @param {import('@tendriller/kit/local').PageContext} context
 * @param {Pick<NonNullable<Parameters<typeof initializePageData>[1]>, 'groups' | 'browserFirst' | 'ownerGrant' | 'access' | 'paranoid'>} options
 * @param {Publication} [publication] set when the page is published from the same owner session
 */
export async function initializePage(context, { groups = null, browserFirst = false, ownerGrant, access, paranoid } = {}, publication) {
  const prepared = await traceSpan('init:prepare-host', () => prepareHost(context, { definition }));
  publication?.prepare();
  // The Desktop is set up in the page data's session (`withOwner`), opened as the Desktop's own
  // (its definition, submitters trusted for derivations). That session creates the log of an
  // agent-first Desktop, so it brings the OS's settlement, as the browser worker (worker.mjs) and
  // agent.mjs do: a Desktop's finality never depends on who created it. (A session's `settlement`
  // matters only when it creates the log; every later open keeps the log's own.)
  // This owner only provisions and publishes. Probing the job descriptors
  // for future machine runs adds one request per job to this short session.
  // Resolve the same parameters for a template instance and an ejected copy.
  const { pageSource } = await import('@tendriller/tools/templates');
  const source = await pageSource(context.workspace, context.page.slug);
  const topics = desktopInitialTopics(source.instance?.params ?? source.params);
  const data = await traceSpan('init:page-data', () => initializePageData(context, { imports, topics, groups, browserFirst, ownerGrant, access, paranoid,
    open: { deferInitialBindings: true, definition, derive: 'submitters', settlement: osSettlement, syncIntervalMs: 0, prefetch: false },
    withOwner: (/** @type {{ app: import('@chronolog/peer-session').LogApplicationSession, initialBindings?: SandboxBindings }} */ owner) => traceSpan('init:desktop', () => setUpDesktop(owner.app, context, /** @type {SandboxBindings} `deferInitialBindings` leaves them here */ (owner.initialBindings))),
    ...(publication ? { withInitializedOwner: (/** @type {{ session: import('@tendriller/core/page-session').PageSession<import('@chronolog/peer-session').LogApplicationSession> }} */ owner) => publication.publish(/** @type {Parameters<NonNullable<typeof publication>['publish']>[0]} the page session over the log's */ (/** @type {unknown} */ (owner.session))) } : {}),
  }));
  return { ...prepared, ...data };
}

/**
 * @param {import('@chronolog/peer-session').LogApplicationSession} app
 * @param {import('@tendriller/kit/local').PageContext} context
 * @param {SandboxBindings} initialBindings
 */
async function setUpDesktop(app, context, initialBindings) {
  const { bindOsServices, prepareOsServiceBindings } = await importWasmOs('os.mjs', { callerDir: import.meta.dirname });
  const bindings = () => /** @type {NonNullable<typeof app.session.authority>} a page log has authority */ (app.session.authority).latest().registers.bindings;
  const missingServices = () => ({
    mail: bindings().has('mail') ? null : 'mail',
    sudo: bindings().has('sudo') ? null : 'sudo',
  });
  await traceSpan('desktop:sandbox', () => provisionDeclarativeSandbox(app, DESKTOP_SANDBOX, {
    callerDir: import.meta.dirname,
    // The host's one shared copy of the OS image: the page stores and uploads none of it
    host: context.host,
    sync: false, initialBindings,
    setupUpdates: (/** @type {{ descriptorRef: string }[]} */ apps) => {
      // The notebook uses the same CPython job as the terminal. Only
      // descriptors already public in the bindings are declared here.
      const python = /** @type {{ jobs?: { python3?: string | { descriptor?: string } } } | undefined} */ (bindings().get('os/desktop')?.config)?.jobs?.python3;
      const descriptorRef = typeof python === 'string' ? python : python?.descriptor;
      const registrations = typeof descriptorRef === 'string'
        ? [...apps, { name: 'python-kernel', kind: 'kernel', descriptorRef }] : apps;
      return {
        content: registrations.map((/** @type {{ descriptorRef: string }} */ reg) => reg.descriptorRef.slice('cas:sha256-'.length)),
        updates: registrations.map((/** @type {{ descriptorRef: string }} */ reg) => ({
          topic: 'wm', command: 'registerApp', input: { command: 'registerApp', arguments: reg },
        })),
      };
    },
    alsoBindOnCreate: () => {
      const { mail, sudo } = missingServices();
      return mail || sudo ? prepareOsServiceBindings(app, { name: 'desktop', domain: resolveDesktopDomain(app.session), mail, sudo, pendingAccounts: true, ...DESKTOP_SUDO }) : [];
    },
  }));
  const { mail, sudo } = missingServices();
  if (mail || sudo) await traceSpan('desktop:os-services', () => bindOsServices(app, { name: 'desktop', domain: resolveDesktopDomain(app.session), mail, sudo, ...DESKTOP_SUDO }));
  // Guests of a page that takes guest writes decide derivations too (their runs count for
  // trusting readers): the owner opts them in
  const guestWho = guestsOf(app)?.who ?? null;
  if (guestWho !== null) await traceSpan('desktop:guest-deciders', () => setGuestDeciders(app, guestWho));
  await traceSpan('desktop:sync', () => app.sync());
}

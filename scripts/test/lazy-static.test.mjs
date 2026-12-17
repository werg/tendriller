// Lazy by default, checked two ways. A static check reads the templates for eager patterns: work
// at start, prefetch under trust, images without lazy loading, a second copy of the demand
// mechanism. Mutations then turn each lazy guard eager, one at a time, and the designated
// assertion must catch every one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, dirname, basename, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEMPLATES = join(ROOT, 'docs/tutorial/templates');

// Files allowed to compile Wasm themselves, each only when its user opens the app.
const WASM_ALLOWED = new Map([
  ['desktop/life-engine.mjs', 'Game of Life engine, compiled when a Life window opens'],
  ['desktop/portable-apps.mjs', 'a package the visitor opens or inspects'],
  ['desktop/doom-engine.mjs', 'the Freedoom engine, when a Freedoom window opens'],
]);
// Images allowed to load eagerly: small and on screen at start.
const EAGER_IMAGES = new Map([
  ['desktop/index.html#deck-logo', 'the sidebar logo, always visible, 2 KiB'],
  ['notes/index.html#media-preview', 'no source until the user picks a photo'],
]);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'vendor' || name.startsWith('.')) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (/\.(mjs|html)$/u.test(name)) out.push(path);
  }
  return out;
}

/** The templates' sources, by path relative to the templates folder. */
export function templateSources() {
  return new Map(walk(TEMPLATES).map(path => [relative(TEMPLATES, path), readFileSync(path, 'utf8')]));
}

/** Every eager pattern in `sources` (path → text), as plain sentences. */
export function lazyFindings(sources) {
  const found = [];
  for (const [path, text] of sources) {
    const name = basename(path);
    if (name === 'lazy-counters.mjs' || name === 'verify-policy.mjs')
      found.push(`${path}: a template keeps its own copy of the kit's demand helpers`);
    if (/WebAssembly\.(compile|instantiate)\b/u.test(text) && !WASM_ALLOWED.has(path))
      found.push(`${path}: compiles Wasm outside the files that run on open`);
    if (/WebAssembly\.Instance\s*=/u.test(text))
      found.push(`${path}: counts guests with its own WebAssembly proxy`);
    if (/servePageWorker\(\{[^)]*derive:\s*'submitters'/su.test(text) && !/prefetch:\s*(?:false|\[\])/u.test(text))
      found.push(`${path}: a trusting page Worker leaves builtin prefetch on`);
    if (path.endsWith('.html')) {
      for (const tag of text.match(/<img\b[^>]*>/gu) ?? []) {
        const id = /\b(?:id|class)="([^" ]+)/u.exec(tag)?.[1];
        if (!/\bloading="lazy"/u.test(tag) && !EAGER_IMAGES.has(`${path}#${id}`))
          found.push(`${path}: image ${id ?? '?'} loads eagerly`);
      }
    }
  }
  const desktop = sources.get('desktop/page.mjs') ?? '';
  if (/^\s*(void\s+)?warmLocalApp\(/mu.test(desktop))
    found.push('desktop/page.mjs: warms an app at start');
  if (!/controller = partHere\(win\) \? live\(\) : mountObservedWindow\(/u.test(desktop))
    found.push('desktop/page.mjs: a shared app window loads without the visitor opening it');
  if (!/controller = mountWhenShown\(\(\) => mountShellBody\(/u.test(desktop))
    found.push('desktop/page.mjs: a terminal mounts before it is shown');
  const packageView = sources.get('desktop/package-view.mjs') ?? '';
  if (!/if \(head\(\)\) showHead\(\);/u.test(packageView) || !/addEventListener\('toggle'/u.test(packageView))
    found.push('desktop/package-view.mjs: a package window reads its package or frame while nobody looks');
  const simulation = sources.get('desktop/simulation-view.mjs') ?? '';
  if (!/let parked = !shownHere\(\);/u.test(simulation) || !/thumbStops\.push\(whenNearScreen\(/u.test(simulation))
    found.push('desktop/simulation-view.mjs: a spectator engine or rewind thumbnail runs off screen');
  if (/^import .*'@tendriller\/core\/(sandbox-build|os-bridge)'/mu.test(sources.get('commons/page.mjs') ?? ''))
    found.push('commons/page.mjs: every reader loads the build tools');
  if (/^import .*'@tendriller\/core\/source'/mu.test(sources.get('home/dashboard.mjs') ?? ''))
    found.push('home/dashboard.mjs: every visit loads the source reader');
  if (!/createLiveView\(whileShown\(session\), derive,/u.test(sources.get('commons/page.mjs') ?? ''))
    found.push('commons/page.mjs: a background tab re-derives on every change');
  if (!/if \(displayed\) component\.update\(current\);/u.test(sources.get('session/page.mjs') ?? ''))
    found.push('session/page.mjs: hidden panels render on every snapshot');
  if (!/if \(document\.hidden\) directoryStale = true;/u.test(sources.get('home/dashboard.mjs') ?? ''))
    found.push('home/dashboard.mjs: a background tab reads the directory on every change');
  const timeline = sources.get('desktop/app-timeline.mjs') ?? '';
  if (!/document\.hidden\) return 'later';/u.test(timeline))
    found.push('desktop/app-timeline.mjs: an off-screen window remounts for a new point');
  const commons = sources.get('commons/page.mjs') ?? '';
  const derive = /async function derive\(view\) \{[\s\S]*?\n  \}\n/u.exec(commons)?.[0] ?? '';
  if (!derive || derive.includes('SOURCE_TOPIC'))
    found.push('commons/page.mjs: every change reads the SQLite source topic');
  if (/mediaUrls\?\.close\?\.\(\)/u.test(sources.get('notes/page.mjs') ?? ''))
    found.push('notes/page.mjs: closing keeps its photo URLs (the cache has destroy, not close)');
  return found;
}

test('the templates do no work their visitor did not ask for', () => {
  assert.deepEqual(lazyFindings(templateSources()), []);
});

// A static mutation: `file` with `from` replaced by `to` must give the finding that starts with `expect`.
const STATIC_MUTATIONS = [
  ['commons/worker.mjs', ", prefetch: false", '', 'commons/worker.mjs: a trusting page Worker leaves builtin prefetch on'],
  ['desktop/page.mjs', "  performance.mark('desktop.interactive');\n", "  performance.mark('desktop.interactive');\n  void warmLocalApp('fifteen');\n", 'desktop/page.mjs: warms an app at start'],
  ['desktop/page.mjs', 'controller = partHere(win) ? live() :', 'controller = true ? live() :', 'desktop/page.mjs: a shared app window loads without'],
  ['desktop/app-timeline.mjs', "document.hidden) return 'later';", 'document.hidden) return false;', 'desktop/app-timeline.mjs: an off-screen window remounts'],
  ['commons/page.mjs', '  async function derive(view) {\n', '  async function derive(view) {\n    await view.query(SOURCE_TOPIC, { kind: \'refs\' });\n', 'commons/page.mjs: every change reads'],
  ['notes/page.mjs', 'mediaUrls?.destroy()', 'mediaUrls?.close?.()', 'notes/page.mjs: closing keeps its photo URLs'],
  ['desktop/index.html', 'height="768" loading="lazy"', 'height="768" fetchpriority="high"', 'desktop/index.html: image brand-art loads eagerly'],
  ['desktop/page.mjs', 'controller = mountWhenShown(() => mountShellBody(win, body, onSyncStatus));', 'controller = mountShellBody(win, body, onSyncStatus);', 'desktop/page.mjs: a terminal mounts before'],
  ['desktop/package-view.mjs', 'if (head()) showHead();', 'if (head()) void loadImage();', 'desktop/package-view.mjs: a package window reads'],
  ['desktop/simulation-view.mjs', 'let parked = !shownHere();', 'let parked = false;', 'desktop/simulation-view.mjs: a spectator engine'],
  ['commons/page.mjs', '// Build, preview and publish', "import { buildPageOnSandbox } from '@tendriller/core/sandbox-build';\n// Build, preview and publish", 'commons/page.mjs: every reader loads the build tools'],
  ['home/dashboard.mjs', "import {openHome} from './home-session.mjs';", "import {openHome} from './home-session.mjs';\nimport { createSourceRepo } from '@tendriller/core/source';", 'home/dashboard.mjs: every visit loads'],
  ['commons/page.mjs', 'createLiveView(whileShown(session), derive,', 'createLiveView(session, derive,', 'commons/page.mjs: a background tab re-derives'],
  ['session/page.mjs', 'if (displayed) component.update(current);', 'component.update(current);', 'session/page.mjs: hidden panels render'],
  ['home/dashboard.mjs', 'if (document.hidden) directoryStale = true;', 'if (false) directoryStale = true;', 'home/dashboard.mjs: a background tab reads'],
  ['notes/page.mjs', "import ", "const counted = new Proxy(WebAssembly.Instance, {}); WebAssembly.Instance = counted;\nimport ", 'notes/page.mjs: counts guests with its own'],
];

test('the static check catches each eager mutation', () => {
  const sources = templateSources();
  for (const [file, from, to, expect] of STATIC_MUTATIONS) {
    const text = sources.get(file);
    assert.ok(text?.includes(from), `${file} still has ${JSON.stringify(from)}`);
    const mutated = new Map(sources).set(file, text.replace(from, to));
    const findings = lazyFindings(mutated);
    assert.ok(findings.some(f => f.startsWith(expect)), `${file}: ${JSON.stringify(to)} is caught (found: ${findings.join('; ') || 'nothing'})`);
  }
});

/** Import `file` with `from` replaced by `to`, beside the original so its imports resolve. */
async function mutant(file, from, to) {
  const path = join(ROOT, file);
  const text = readFileSync(path, 'utf8');
  assert.ok(text.includes(from), `${file} still has ${JSON.stringify(from)}`);
  const copy = join(dirname(path), `.mutant-${process.pid}-${basename(path)}`);
  writeFileSync(copy, text.replace(from, to));
  try { return await import(pathToFileURL(copy).href + `?${Math.random()}`); } finally { unlinkSync(copy); }
}

const fakeDocument = () => ({ createElement: tag => ({ tag, children: [], dataset: {}, remove() {}, removeAttribute() {}, append(...c) { this.children.push(...c); }, replaceChildren(...c) { this.children = c; } }) });
const peerWindow = { id: 'gui-1', kind: 'gui', appName: 'chess', title: 'Chess', owner: 'ada', points: [] };
const hidden = { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} };

// Each guard, its eager mutation, and the probe that holds only while the guard does.
const BEHAVIOUR_MUTATIONS = [
  {
    name: 'a peer\'s window is not part of every visitor',
    file: 'docs/tutorial/templates/desktop/observed-window.mjs',
    from: "if (!win || win.isLocal || win.kind !== 'gui' || win.pkg) return true;", to: 'return true;',
    probe: m => m.partOfWindow(peerWindow, { me: ['bob'] }) === false,
  },
  {
    name: 'a peer\'s new step does not load the app',
    file: 'docs/tutorial/templates/desktop/observed-window.mjs',
    from: 'if (!app && isPart(next)) start();', to: 'if (!app) start();',
    probe: m => {
      globalThis.document = fakeDocument();
      try {
        let mounts = 0;
        const view = m.mountObservedWindow(document.createElement('div'), peerWindow, { live: () => (mounts++, {}), isPart: () => false, open() {} });
        view.update(peerWindow);
        return mounts === 0;
      } finally { delete globalThis.document; }
    },
  },
  {
    name: 'a process window nobody shows is not mounted',
    file: 'docs/tutorial/templates/desktop/observed-window.mjs',
    from: '      if (shown) ensure();', to: '      ensure();',
    probe: m => { let mounts = 0; m.mountWhenShown(() => (mounts++, {})).visibility(false); return mounts === 0; },
  },
  {
    name: 'a background tab re-derives nothing',
    file: 'docs/tutorial/shared/helpers/demand.mjs',
    from: '        if (active()) listener(change);', to: '        if (true) listener(change);',
    probe: m => {
      let emit, calls = 0;
      m.whileShown({ onChange: fn => { emit = fn; return () => {}; } }, { document: { hidden: true, addEventListener() {}, removeEventListener() {} } }).onChange(() => calls++);
      emit({ kind: 'forward' });
      return calls === 0;
    },
  },
  {
    name: 'a hidden summary reads no picture',
    file: 'docs/tutorial/shared/helpers/previews.mjs',
    from: 'if (stopped || !current || !shown() ||', to: 'if (stopped || !current ||',
    probe: async m => {
      let reads = 0;
      m.showPreview({ removeAttribute() {} }, { ref: 'cas:sha256-' + '1'.repeat(64), bytes: 10, mediaType: 'image/webp' }, { read: async () => { reads++; return null; }, shown: () => false });
      await new Promise(r => setTimeout(r, 0));
      return reads === 0;
    },
  },
  {
    name: 'a summary off screen asks for no picture',
    file: 'docs/tutorial/templates/desktop/observed-window.mjs',
    from: 'const onScreen = () => shown && !app && !globalThis.document?.hidden;', to: 'const onScreen = () => !app;',
    probe: async m => {
      globalThis.document = { hidden: true, addEventListener() {}, removeEventListener() {}, ...fakeDocument() };
      try {
        let reads = 0;
        const previews = { list: async () => [{ factId: 'p1', ref: 'cas:sha256-' + '1'.repeat(64), bytes: 10, mediaType: 'image/webp', authorHex: 'ada' }], read: async () => { reads++; return null; } };
        m.mountObservedWindow(document.createElement('div'), { ...peerWindow, points: [{ id: 'point-1', factId: 'p1' }] }, { live: () => ({}), isPart: () => false, open() {}, previews });
        await new Promise(r => setTimeout(r, 10));
        return reads === 0;
      } finally { delete globalThis.document; }
    },
  },
  {
    name: 'seeing a step does not run it',
    file: 'docs/tutorial/shared/helpers/demand.mjs',
    from: 'return state.interacting || policyPicks(point, policy());', to: 'return true;',
    probe: m => !m.createDemand({ document: hidden, policy: () => 'never' }).view('v').set({ visible: true }).executes({ id: 'p' }),
  },
  {
    name: 'a hidden view materializes nothing',
    file: 'docs/tutorial/shared/helpers/demand.mjs',
    from: 'if (shown()) start(key);', to: 'start(key);',
    probe: m => { let opened = 0; m.createDemand({ document: hidden }).view('v').materialize(() => { opened++; }); return opened === 0; },
  },
  {
    name: 'a hidden view holds no lease',
    file: 'docs/tutorial/shared/helpers/demand.mjs',
    from: 'const wanted = !closed && target !== null && (shown() || state.interacting);', to: 'const wanted = !closed && target !== null;',
    probe: m => {
      let leases = 0;
      const session = { demand: { observe: () => (leases++, { act() {}, release() { leases--; } }), verify: async () => null } };
      const view = m.createDemand({ session, document: hidden }).view('v', { target: { topic: 'wm' } });
      view.set({ visible: true });
      view.set({ visible: false });
      return leases === 0;
    },
  },
  {
    name: 'a prefetch stays within 512 KiB',
    file: 'docs/tutorial/shared/helpers/demand.mjs',
    from: 'bytes <= Math.min(maxBytes, PREFETCH_MAX_BYTES)', to: 'true',
    probe: m => !m.canPrefetch({ bytes: 600 * 1024, visible: true, connection: {} }),
  },
  {
    name: 'a private release opens with at most 2 MiB of small files',
    file: 'session/private-publication.mjs',
    from: 'if (f.size > eagerBytes || f.size > budget) return false;', to: 'if (f.size > eagerBytes) return false;',
    probe: async m => {
      const files = [];
      const bodies = new Map();
      for (let i = 0; i < 12; i++) {
        const bytes = new Uint8Array(300 * 1024).fill(i);
        const id = await m.sha256Hex(new TextEncoder().encode(String(i)));
        bodies.set(id, bytes);
        files.push({ path: `f${i}`, size: bytes.byteLength, type: 'application/octet-stream', hash: await m.sha256Hex(bytes), content: { id } });
      }
      const app = { content: { get: async ref => bodies.get(ref.id) } };
      const opened = await m.openPrivateRelease(app, { entry: 'f0', treeRoot: await m.privateReleaseTreeRoot(files), files });
      return opened.lazy.length === 5;
    },
  },
];

test('each lazy guard, turned eager, fails its designated assertion', async () => {
  for (const { name, file, from, to, probe } of BEHAVIOUR_MUTATIONS) {
    const original = await import(pathToFileURL(join(ROOT, file)).href);
    assert.equal(await probe(original), true, `${name}: holds today`);
    assert.equal(await probe(await mutant(file, from, to)), false, `${name}: the eager mutation is caught`);
  }
});

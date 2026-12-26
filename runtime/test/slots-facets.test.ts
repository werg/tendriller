import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../../scripts/lib/esbuild.ts';

const bundle = await build({
  stdin: {
    contents: `
      export * from './runtime/src/slots.ts';
      export * from './runtime/src/facets.ts';
    `,
    resolveDir: new URL('../..', import.meta.url).pathname,
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  write: false,
});

interface Publication {
  id: string;
  base: string;
  entry: string;
  runtime: { id: string; version: string; base: string };
  assets: Array<{ path: string; sha256: string; type: string }>;
}

interface SlotContext {
  signal: AbortSignal;
  slotState: Map<string, unknown>;
  version: number;
  app: { facet: { id: string } };
}

interface FakeContainer {
  readonly shadowRoot: { children: unknown[]; textContent: string; replaceChildren(...items: unknown[]): void; append(...items: unknown[]): void } | null;
  attachShadow(): { children: unknown[]; textContent: string; replaceChildren(...items: unknown[]): void; append(...items: unknown[]): void };
  replaceChildren(...items: unknown[]): void;
  append(...items: unknown[]): void;
  readonly _children: unknown[];
}

const mod = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as {
  classifyPublicationUpdate(a: Publication, b: Publication, owned: Set<string>): { kind: string; changedPaths?: string[] };
  resolvePublicationAssetUrl(cfg: Record<string, unknown>, path: string, pub: Publication, href: string): string;
  createSlotManager(cfg: Record<string, unknown>, opts: Record<string, unknown>): {
    mountSlot(name: string, container: FakeContainer, opts: Record<string, unknown>): Promise<{ version: number; dispose(): Promise<void> }>;
    handlePublicationChange(version: number): Promise<{ handled: boolean; kind: string; changedPaths?: string[] }>;
    close(): void;
  };
  parseFacetsManifest(manifest: Record<string, unknown>): unknown;
  mountFacets(manager: unknown, cfg: Record<string, unknown>, container: FakeContainer, opts: Record<string, unknown>): Promise<{
    current: { id: string };
    list(): Array<{ id: string }>;
    visible(): Array<{ id: string }>;
    select(id: string): Promise<void>;
    dispose(): Promise<void>;
  }>;
};

const pub = (id: number, assets: Array<[string, string]>, { runtimeId = 'a'.repeat(64), entry = 'index.html' } = {}): Publication => ({
  id: String(id),
  base: `/s/demo/_publications/${id}/`,
  entry,
  runtime: { id: runtimeId, version: '0.3.0-rc.17', base: `/_tendril/runtime/${runtimeId}/` },
  assets: assets.map(([path, sha256]) => ({ path, sha256, type: path.endsWith('.json') ? 'application/json' : 'text/javascript' })),
});

const cfgFor = (version: number, publication: Publication) => ({
  id: 'demo',
  base: '/s/demo/',
  version,
  publication,
  documentPath: 'index.html',
});

function fakeContainer(): FakeContainer {
  let shadowRoot: FakeContainer['shadowRoot'] = null;
  const children: unknown[] = [];
  const makeNode = () => ({
    children,
    textContent: '',
    replaceChildren(...items: unknown[]) { children.length = 0; children.push(...items); },
    append(...items: unknown[]) { children.push(...items); },
  });
  return {
    get shadowRoot() { return shadowRoot; },
    attachShadow() { shadowRoot = makeNode(); return shadowRoot; },
    replaceChildren(...items: unknown[]) { children.length = 0; children.push(...items); },
    append(...items: unknown[]) { children.push(...items); },
    get _children() { return children; },
  };
}

test('classifyPublicationUpdate hot-swaps when only owned slot/facet paths change and reloads on shell/runtime/entry changes', () => {
  const v1 = pub(1, [
    ['index.html', 'h_html'],
    ['page.mjs', 'h_page'],
    ['worker.mjs', 'h_worker'],
    ['facets.json', 'h_fjson_1'],
    ['facets/stage.mjs', 'h_stage_1'],
    ['facets/notes.mjs', 'h_notes_1'],
  ]);
  const owned = new Set(['facets.json', 'facets/']);

  const v2 = pub(2, [
    ['index.html', 'h_html'],
    ['page.mjs', 'h_page'],
    ['worker.mjs', 'h_worker'],
    ['facets.json', 'h_fjson_1'],
    ['facets/stage.mjs', 'h_stage_2'],
    ['facets/notes.mjs', 'h_notes_1'],
  ]);
  assert.deepEqual(mod.classifyPublicationUpdate(v1, v2, owned), {
    kind: 'hot-swapped',
    changedPaths: ['facets/stage.mjs'],
  });

  const v3 = pub(3, [
    ['index.html', 'h_html'],
    ['page.mjs', 'h_page'],
    ['worker.mjs', 'h_worker'],
    ['facets.json', 'h_fjson_2'],
    ['facets/stage.mjs', 'h_stage_2'],
    ['facets/notes.mjs', 'h_notes_1'],
    ['facets/board.mjs', 'h_board_1'],
  ]);
  assert.deepEqual(mod.classifyPublicationUpdate(v2, v3, owned), {
    kind: 'hot-swapped',
    changedPaths: ['facets.json', 'facets/board.mjs'],
  });

  const v4 = pub(4, [
    ['index.html', 'h_html'],
    ['page.mjs', 'h_page_2'],
    ['worker.mjs', 'h_worker'],
    ['facets.json', 'h_fjson_2'],
    ['facets/stage.mjs', 'h_stage_2'],
    ['facets/notes.mjs', 'h_notes_1'],
    ['facets/board.mjs', 'h_board_1'],
  ]);
  assert.deepEqual(mod.classifyPublicationUpdate(v3, v4, owned), {
    kind: 'reload',
    changedPaths: ['page.mjs'],
  });

  const v5 = pub(5, v3.assets.map(a => [a.path, a.sha256]), { runtimeId: 'b'.repeat(64) });
  assert.equal(mod.classifyPublicationUpdate(v3, v5, owned).kind, 'reload');
});

test('resolvePublicationAssetUrl enforces declared paths and rejects traversal', () => {
  const v1 = pub(1, [['index.html', 'h1'], ['facets/stage.mjs', 'h2']]);
  const cfg = cfgFor(1, v1);
  assert.equal(
    mod.resolvePublicationAssetUrl(cfg, 'facets/stage.mjs', v1, 'https://app.example/s/demo/'),
    'https://app.example/s/demo/_publications/1/facets/stage.mjs',
  );
  assert.throws(() => mod.resolvePublicationAssetUrl(cfg, 'facets/missing.mjs', v1, 'https://app.example/s/demo/'), /not declared/);
  assert.throws(() => mod.resolvePublicationAssetUrl(cfg, '../escape.mjs', v1, 'https://app.example/s/demo/'), /Invalid publication asset path/);
});

test('mountSlot hot-swaps live on slot-only publication change, aborts previous signal, and preserves active slot on bad import', async () => {
  const v1 = pub(1, [['index.html', 'h_html'], ['slots/stage.mjs', 'h_s1']]);
  const v2 = pub(2, [['index.html', 'h_html'], ['slots/stage.mjs', 'h_s2']]);
  const v3 = pub(3, [['index.html', 'h_html'], ['slots/stage.mjs', 'h_s3_broken']]);
  const v4 = pub(4, [['index.html', 'h_html_2'], ['slots/stage.mjs', 'h_s3_broken']]);

  let currentServer = { version: 1, publication: v1 };
  const events: string[] = [];
  const signals: AbortSignal[] = [];
  const modules: Record<string, { mount(root: { append(...items: unknown[]): void }, ctx: SlotContext): () => void }> = {
    'https://app.example/s/demo/_publications/1/slots/stage.mjs': {
      mount(root, ctx) {
        signals.push(ctx.signal);
        ctx.slotState.set('zoom', 2.5);
        events.push(`mount:v${ctx.version}`);
        root.append(`rendered:v${ctx.version}`);
        return () => { events.push(`unmount:v${ctx.version}`); };
      },
    },
    'https://app.example/s/demo/_publications/2/slots/stage.mjs': {
      mount(root, ctx) {
        signals.push(ctx.signal);
        const zoom = ctx.slotState.get('zoom');
        events.push(`mount:v${ctx.version}:zoom=${zoom}`);
        root.append(`rendered:v${ctx.version}:zoom=${zoom}`);
        return () => { events.push(`unmount:v${ctx.version}`); };
      },
    },
  };

  const manager = mod.createSlotManager(cfgFor(1, v1), {
    latest: async () => currentServer,
    href: () => 'https://app.example/s/demo/',
    importModule: async (url: string) => {
      if (!modules[url]) throw new Error('SYNTAX_ERROR_IN_AGENT_PUSH');
      return modules[url];
    },
  });

  const container = fakeContainer();
  const swaps: unknown[] = [];
  const errors: Array<{ message: string; phase?: string }> = [];
  const slot = await manager.mountSlot('stage', container, {
    module: 'slots/stage.mjs',
    onSwap: (info: unknown) => swaps.push(info),
    onError: (err: Error, info: Record<string, unknown>) => errors.push({ message: err.message, ...info }),
  });

  assert.equal(slot.version, 1);
  assert.ok(container.shadowRoot, 'Default isolation mounts into an open ShadowRoot');
  assert.deepEqual(container.shadowRoot.children, ['rendered:v1']);
  assert.equal(signals[0].aborted, false);

  currentServer = { version: 2, publication: v2 };
  const r2 = await manager.handlePublicationChange(2);
  assert.equal(r2.handled, true);
  assert.equal(r2.kind, 'hot-swapped');
  assert.equal(signals[0].aborted, true, 'Previous slot AbortSignal is aborted on swap');
  assert.equal(signals[1].aborted, false);
  assert.deepEqual(events, ['mount:v1', 'unmount:v1', 'mount:v2:zoom=2.5']);
  assert.deepEqual(container.shadowRoot.children, ['rendered:v2:zoom=2.5']);
  assert.equal(slot.version, 2);
  assert.equal(swaps.length, 2);

  currentServer = { version: 3, publication: v3 };
  const r3 = await manager.handlePublicationChange(3);
  assert.equal(r3.handled, true);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].phase, 'import');
  assert.deepEqual(container.shadowRoot.children, ['rendered:v2:zoom=2.5']);
  assert.equal(signals[1].aborted, false);

  currentServer = { version: 4, publication: v4 };
  const r4 = await manager.handlePublicationChange(4);
  assert.equal(r4.handled, false);
  assert.equal(r4.kind, 'reload');
  assert.deepEqual(r4.changedPaths, ['index.html']);

  await slot.dispose();
  assert.equal(signals[1].aborted, true);
  manager.close();
});

test('mountFacets reads ?view=<id>, switches via pushState/popstate, and live-updates catalog when facets.json changes', async () => {
  const v1 = pub(1, [
    ['index.html', 'h_html'],
    ['facets.json', 'h_fj1'],
    ['facets/stage.mjs', 'h_stage1'],
    ['facets/notes.mjs', 'h_notes1'],
  ]);
  const v2 = pub(2, [
    ['index.html', 'h_html'],
    ['facets.json', 'h_fj2'],
    ['facets/stage.mjs', 'h_stage1'],
    ['facets/notes.mjs', 'h_notes1'],
    ['facets/board.mjs', 'h_board1'],
  ]);

  let currentServer = { version: 1, publication: v1 };
  let currentUrl = 'https://app.example/s/demo/?view=notes#item=42';
  const popListeners = new Set<() => void>();
  const manifests: Record<string, unknown> = {
    'https://app.example/s/demo/_publications/1/facets.json': {
      default: 'stage',
      facets: [
        { id: 'stage', title: 'Stage', module: 'facets/stage.mjs' },
        { id: 'notes', title: 'Notes', module: 'facets/notes.mjs' },
      ],
    },
    'https://app.example/s/demo/_publications/2/facets.json': {
      default: 'stage',
      facets: [
        { id: 'stage', title: 'Stage', module: 'facets/stage.mjs' },
        { id: 'notes', title: 'Notes', module: 'facets/notes.mjs' },
        { id: 'board', title: 'Whiteboard', module: 'facets/board.mjs' },
      ],
    },
  };

  const cfg = cfgFor(1, v1);
  const manager = mod.createSlotManager(cfg, {
    latest: async () => currentServer,
    href: () => currentUrl,
    importModule: async () => ({
      mount(root: { append(...items: unknown[]): void }, ctx: SlotContext) { root.append(`${ctx.app.facet.id}@v${ctx.version}`); },
    }),
  });

  const container = fakeContainer();
  const changes: string[][] = [];
  const facets = await mod.mountFacets(manager, cfg, container, {
    fetch: async (url: string) => ({ ok: true, status: 200, json: async () => manifests[url] }),
    href: () => currentUrl,
    pushUrl: (url: string) => { currentUrl = url; },
    onPopState: (fn: () => void) => { popListeners.add(fn); return () => popListeners.delete(fn); },
    onChange: (state: { facets: Array<{ id: string }> }) => changes.push(state.facets.map(f => f.id)),
  });

  assert.equal(facets.current.id, 'notes', 'Opens directly into ?view=notes');
  assert.deepEqual(container.shadowRoot!.children, ['notes@v1']);

  currentServer = { version: 2, publication: v2 };
  const outcome = await manager.handlePublicationChange(2);
  assert.equal(outcome.handled, true);
  assert.equal(outcome.kind, 'hot-swapped');
  assert.deepEqual(facets.list().map(f => f.id), ['stage', 'notes', 'board']);

  await facets.select('board');
  assert.equal(facets.current.id, 'board');
  assert.equal(currentUrl, 'https://app.example/s/demo/index.html?view=board#item=42');
  assert.deepEqual(container.shadowRoot!.children, ['board@v2']);

  currentUrl = 'https://app.example/s/demo/index.html?view=notes#item=42';
  for (const fn of popListeners) fn();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(facets.current.id, 'notes');
  assert.deepEqual(container.shadowRoot!.children, ['notes@v2']);

  await facets.dispose();
  manager.close();
});

test('mountFacets resolves role, formFactor, invite defaultView, defaultFor, and live Chronolog bindings in precedence order', async () => {
  const v1 = pub(1, [
    ['index.html', 'h_html'],
    ['facets.json', 'h_fj1'],
    ['facets/admin.mjs', 'h_a'],
    ['facets/guest.mjs', 'h_g'],
    ['facets/guest-phone.mjs', 'h_gp'],
    ['facets/kiosk.mjs', 'h_k'],
    ['facets/vip.mjs', 'h_v'],
  ]);
  const manifest = {
    default: 'admin',
    defaultFor: {
      'role:display': 'kiosk',
      'role:guest+form:phone': 'guest-phone',
      'role:guest': 'guest',
      'participant:acc_vip': 'vip',
    },
    facets: [
      { id: 'admin', title: 'Admin', module: 'facets/admin.mjs', roles: ['owner'] },
      { id: 'guest', title: 'Guest', module: 'facets/guest.mjs', roles: ['owner', 'guest'] },
      { id: 'guest-phone', title: 'Guest Mobile', module: 'facets/guest-phone.mjs', roles: ['owner', 'guest'] },
      { id: 'kiosk', title: 'Wallboard', module: 'facets/kiosk.mjs' },
      { id: 'vip', title: 'VIP', module: 'facets/vip.mjs', roles: ['owner', 'guest'] },
    ],
  };

  assert.throws(() => mod.parseFacetsManifest({
    default: 'a',
    facets: [{ id: 'a', title: 'A', module: 'a.mjs', roles: ['superuser'] }],
  }), /roles must be/);
  assert.throws(() => mod.parseFacetsManifest({
    default: 'a',
    defaultFor: { 'role:guest': 'missing' },
    facets: [{ id: 'a', title: 'A', module: 'a.mjs' }],
  }), /unknown facet/);

  const makeManager = (cfg: Record<string, unknown>, urlRef: { href: string }) => mod.createSlotManager(cfg, {
    latest: async () => ({ version: 1, publication: v1 }),
    href: () => urlRef.href,
    importModule: async () => ({
      mount(root: { append(...items: unknown[]): void }, ctx: SlotContext) { root.append(`mounted:${ctx.app.facet.id}`); },
    }),
  });

  const guestUrl = { href: 'https://app.example/s/demo/' };
  const guestCfg = { ...cfgFor(1, v1), viewerRole: 'guest' };
  const guestMgr = makeManager(guestCfg, guestUrl);
  const guestContainer = fakeContainer();
  const guestFacets = await mod.mountFacets(guestMgr, guestCfg, guestContainer, {
    formFactor: 'phone',
    fetch: async () => ({ ok: true, status: 200, json: async () => manifest }),
    href: () => guestUrl.href,
    pushUrl: (u: string) => { guestUrl.href = u; },
    onPopState: () => () => {},
  });
  assert.equal(guestFacets.current.id, 'guest-phone');
  assert.deepEqual(guestFacets.visible().map(f => f.id), ['guest', 'guest-phone', 'kiosk', 'vip']);
  await guestFacets.dispose();
  guestMgr.close();

  const vipUrl = { href: 'https://app.example/s/demo/' };
  const vipCfg = { ...cfgFor(1, v1), viewerRole: 'guest', defaultView: 'kiosk' };
  const vipMgr = makeManager(vipCfg, vipUrl);
  const vipContainer = fakeContainer();
  let boundFacet: string | null = null;
  const bindingListeners = new Set<() => void>();
  const bindings = {
    resolve: () => boundFacet,
    onChange(fn: () => void) { bindingListeners.add(fn); return () => bindingListeners.delete(fn); },
  };
  const catalogSnapshots: string[][] = [];
  const vipFacets = await mod.mountFacets(vipMgr, vipCfg, vipContainer, {
    participantId: 'acc_vip',
    bindings,
    onCatalogChange: (list: Array<{ id: string }>) => catalogSnapshots.push(list.map(f => f.id)),
    fetch: async () => ({ ok: true, status: 200, json: async () => manifest }),
    href: () => vipUrl.href,
    pushUrl: (u: string) => { vipUrl.href = u; },
    onPopState: () => () => {},
  });
  assert.equal(vipFacets.current.id, 'kiosk', 'Invite defaultView beats participant defaultFor');
  assert.deepEqual(catalogSnapshots[0], ['admin', 'guest', 'guest-phone', 'kiosk', 'vip']);

  boundFacet = 'vip';
  for (const fn of bindingListeners) fn();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(vipFacets.current.id, 'vip', 'Live binding hot-swapped the view');
  assert.deepEqual(vipContainer.shadowRoot!.children, ['mounted:vip']);

  await vipFacets.select('guest');
  assert.equal(vipFacets.current.id, 'guest');
  assert.match(vipUrl.href, /\?view=guest$/);
  boundFacet = 'kiosk';
  for (const fn of bindingListeners) fn();
  await new Promise(r => setTimeout(r, 15));
  assert.equal(vipFacets.current.id, 'guest', 'Explicit ?view= stays pinned over binding changes');

  await vipFacets.dispose();
  assert.deepEqual(catalogSnapshots.at(-1), [], 'Catalog clears on dispose');
  vipMgr.close();
});

test('facets of a private release come from its decrypted files, and an update reloads the page', async () => {
  const shell = pub(1, [['index.html', 'h_html'], ['shell.mjs', 'h_shell']]);
  const next = pub(2, [['index.html', 'h_html'], ['shell.mjs', 'h_shell']]);
  let currentServer = { version: 1, publication: shell };
  const manifest = {
    default: 'stage',
    facets: [
      { id: 'stage', title: 'Stage', module: 'facets/stage.mjs' },
      { id: 'browser', title: 'Browser', module: 'facets/browser.mjs' },
    ],
  };
  const release = {
    files: ['facets.json', 'facets/stage.mjs', 'facets/browser.mjs'],
    readAsset: async (path: string) => path === 'facets.json' ? new TextEncoder().encode(JSON.stringify(manifest)) : null,
    moduleUrl: async (path: string) => `private:${path}`,
  };
  let privateRelease: typeof release | null = release;
  const cfg = cfgFor(1, shell);
  const imported: string[] = [];
  const manager = mod.createSlotManager(cfg, {
    latest: async () => currentServer,
    privateRelease: () => privateRelease,
    href: () => 'https://app.example/s/demo/?view=browser',
    importModule: async (url: string) => { imported.push(url); return { mount() {} }; },
  });
  const options = {
    fetch: async () => { throw new Error('nothing is asked of the host'); },
    href: () => 'https://app.example/s/demo/?view=browser',
    pushUrl() {},
    onPopState: () => () => {},
  };
  const facets = await mod.mountFacets(manager, cfg, fakeContainer(), options);
  assert.equal(facets.current.id, 'browser');
  assert.deepEqual(imported, ['private:facets/browser.mjs']);
  currentServer = { version: 2, publication: next };
  assert.deepEqual(await manager.handlePublicationChange(2), { handled: false, kind: 'reload' });
  await facets.dispose();
  privateRelease = null;
  await assert.rejects(mod.mountFacets(manager, cfg, fakeContainer(), options), { code: 'asset_not_found' });
});

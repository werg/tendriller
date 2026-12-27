// An opener that names no build (an agent's desktop_open_app) gets the build the browser computes
// from the app's packs, on the real window manager bound to a real log.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createBuiltinRuntime, createLog, createLogIdentity, LogApplicationSession, LogService, machineProvider, notaryPolicy, sqliteProvider } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { bindPageTopics, pageLogDomains } from '../../session/log-page.ts';
import { desktopDrawExcalidraw, desktopOpenApp } from '../../contract/sandbox-tools.ts';
import { imports, topics } from '../../docs/tutorial/templates/desktop/domain.ts';
import { builtin } from '../../docs/tutorial/templates/desktop/app-assets.ts';
import { liveGame } from '../../docs/tutorial/templates/desktop/live-games.ts';
import { catalog } from '../../docs/tutorial/templates/desktop/gui-catalog.ts';
import { fake } from './helpers/fake.ts';

/** Serves the app packs from the checkout, where a page fetches them from its release or its host. */
function packsFromDisk(t: TestContext): void {
  const real = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const rawUrl = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const name = /\/([a-z0-9-]+\.json)$/u.exec(rawUrl)?.[1];
    if (!name) return real(input, init);
    for (const folder of ['desktop', 'desktop-assets']) {
      const bytes = await readFile(new URL(`../../docs/tutorial/templates/${folder}/${name}`, import.meta.url)).catch(() => null);
      if (bytes) return new Response(bytes);
    }
    return new Response(null, { status: 404 });
  };
  t.after(() => { globalThis.fetch = real; });
}

async function desktop(t: TestContext): Promise<LogApplicationSession> {
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, {
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs: 3_000, intervalMs: 20 }),
    domains: pageLogDomains(fake({ topics: { ...topics, 'os/desktop': {} }, privateLog: false })),
  });
  const app = await LogApplicationSession.open({
    host, genesis, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false,
    derive: { policy: { mode: 'execute' }, attest: 'own' }, builtins: createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] }),
  });
  t.after(() => app.close());
  await app.sync();
  await bindPageTopics(app, { cas: app.cas, topics, imports });
  await app.sync();
  return app;
}

const windowOf = async (app: LogApplicationSession, id: string): Promise<{ kind: string; build?: string; points: { id: string }[] }> =>
  ((await app.query('wm', { query: 'wm', arguments: {} })) as { windows: Record<string, { kind: string; build?: string; points: { id: string }[] }> }).windows[id];

test('every catalog app opened without a build has the build the browser computes for it, and a live game is a process window', async t => {
  packsFromDisk(t);
  const app = await desktop(t);
  for (const { id } of catalog) {
    const opened = await desktopOpenApp(app, { app: id });
    const window = await windowOf(app, opened.id);
    if (liveGame(id)) assert.deepEqual([window.kind, window.build], ['canvas', undefined], id);
    else assert.equal(window.build, (await builtin(id)).build, id);
  }
});

test('an unknown app is refused, a named build is kept, and a package opens with its installed build', async t => {
  const app = await desktop(t);
  await assert.rejects(desktopOpenApp(app, { app: 'no-such-app' }), { code: 'wm:gui_invalid' });
  await assert.rejects(desktopOpenApp(app, { app: 'constructor' }), { code: 'wm:gui_invalid' });
  await assert.rejects(desktopOpenApp(app, { app: 'pkg-absent' }), { code: 'wm:gui_invalid' });
  await assert.rejects(desktopOpenApp(app, { app: 'excalidraw', build: 'not-a-digest' }), { code: 'wm:gui_invalid' });
  const named = await desktopOpenApp(app, { app: 'excalidraw', build: 'c'.repeat(64) });
  assert.equal((await windowOf(app, named.id)).build, 'c'.repeat(64));

  const build = 'a'.repeat(64);
  const installed = await app.submit({
    updates: [{
      topic: 'wm', command: 'installPackage',
      input: { command: 'installPackage', arguments: { name: 'pkg-small', build, bytes: 1024, title: 'Small', base: null } },
    }],
  });
  assert.equal((await installed.materialized()).outcome, 'accepted');
  await app.sync();
  const small = await desktopOpenApp(app, { app: 'pkg-small' });
  assert.equal((await windowOf(app, small.id)).build, build);
  await assert.rejects(desktopOpenApp(app, { app: 'pkg-small', build: 'b'.repeat(64) }), { code: 'wm:gui_invalid' });
});

test('an agent opens Excalidraw and draws in it', async t => {
  const app = await desktop(t);
  const opened = await desktopOpenApp(app, { app: 'excalidraw' });
  const drawn = await desktopDrawExcalidraw(app, { windowId: opened.id, shapes: [{ type: 'rectangle', text: 'VM' }] });
  assert.equal((await windowOf(app, opened.id)).points.at(-1)?.id, drawn.pointId);
});

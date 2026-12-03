import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';

const root = fileURLToPath(new URL('../../../', import.meta.url));

test('browser declared groups use the compiled QuickJS module for the real Home recovery partition', { timeout: 45_000 }, async t => {
  const wasm = await readFile(fileURLToPath(import.meta.resolve('@jitl/quickjs-ng-wasmfile-release-sync/wasm')));
  const bundle = await build({
    stdin: { resolveDir: root, sourcefile: 'declared-groups-browser.mjs', contents: `
      import { createApplicationSession, createLogGenesis, openApplicationDevice, MemoryBytesStore } from '@chronolog/peer-session';
      import { declaredGroups, ensureDeclaredGroups, partitionGroupReducers } from './session/groups.mjs';
      import { imports, topics } from './docs/tutorial/templates/home/domain.mjs';
      import manifest from './docs/tutorial/templates/home/tendril.json';
      window.check = async () => {
        const wasmModule = await WebAssembly.compile(await (await fetch('/assets/quickjs.wasm')).arrayBuffer());
        const declarations = declaredGroups(manifest);
        const partition = await partitionGroupReducers({ imports, topics, groups: declarations, wasmModule });
        const store = new MemoryBytesStore();
        let device = await openApplicationDevice({ store, create: true });
        let session;
        try {
          const created = await createLogGenesis({ privateLog: true, creator: {
            publicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, subject: 'device',
            reader: true, writer: true, administrator: true, publisher: true,
          } });
          const options = { device, genesis: created.genesisBytes, casNodes: created.casNodes,
            epochKeys: new Map([[0, created.epoch0Key]]), wasmModule };
          session = await createApplicationSession(options);
          const results = await ensureDeclaredGroups(session, device.store, { groups: manifest.groups, imports, topics, wasmModule });
          const group = results[0]?.id;
          const operation = await session.submit({ updates: [{ topic: 'homeRecovery', input: {
            action: 'prepare', logId: 'a'.repeat(64), expected: null, secret: 'b'.repeat(64),
            origin: 'https://child.example', pageId: 'child',
          } }] });
          const outcome = await operation.materialized();
          const before = (await session.query('homeRecovery', { logId: 'a'.repeat(64) })).value;
          const visibility = await session.groups.visibility('homeRecovery');
          const policy = session.groups.policy(group);
          const resolved = session.resolveTopic('homeRecovery');
          await session.close();
          await device.close();
          device = await openApplicationDevice({ store });
          session = await createApplicationSession({ ...options, device });
          const after = (await session.query('homeRecovery', { logId: 'a'.repeat(64) })).value;
          const repeated = await ensureDeclaredGroups(session, device.store, { groups: manifest.groups, imports, topics, wasmModule });
          return { group, results, outcome: outcome.outcome, before, after, repeated, visibility, policy, resolved,
            groupImports: Object.keys(partition.groupReducers.recovery.imports),
            defaultImports: Object.keys(partition.defaultImports),
            defaultTopics: Object.keys(partition.defaultTopics), publicKey: device.identity.publicKey };
        } finally { await session?.close(); await device.close(); }
      };
    ` },
    bundle: true, write: false, format: 'esm', platform: 'browser', target: 'es2022',
  });
  const requests = [], browserErrors = [];
  const server = createServer((request, response) => {
    requests.push(request.url);
    response.setHeader('Cache-Control', 'no-store');
    if (request.url === '/app.mjs') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' }); response.end(bundle.outputFiles[0].text);
    } else if (request.url === '/assets/quickjs.wasm') {
      response.writeHead(200, { 'Content-Type': 'application/wasm' }); response.end(wasm);
    } else if (request.url === '/') {
      response.writeHead(200, { 'Content-Type': 'text/html' }); response.end('<!doctype html><title>Declared groups</title><script type="module" src="/app.mjs"></script>');
    } else { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.on('pageerror', error => browserErrors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => typeof window.check === 'function');
  const result = await page.evaluate(() => window.check());
  assert.deepEqual(result.groupImports, ['app/home-recovery']);
  assert(!result.defaultImports.includes('app/home-recovery'));
  assert(!result.defaultTopics.includes('homeRecovery'));
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].status, 'created');
  assert.match(result.group, /^[0-9a-f]{64}$/);
  assert.equal(result.resolved, `g.${result.group}.homeRecovery`);
  assert.deepEqual(result.policy.members, ['owner']);
  assert.equal(result.policy.agents, false);
  assert.equal(result.visibility.canRead, true);
  assert.equal(result.visibility.everyone, false);
  assert.equal(result.outcome, 'accepted');
  assert.equal(result.before.secret, 'b'.repeat(64));
  assert.equal(result.before.pending, true);
  assert.deepEqual(result.after, result.before, 'The encrypted recovery row survives reopening the real session.');
  assert.deepEqual(result.repeated, [], 'An already bound recovery group is not recreated.');
  assert.match(result.publicKey, /^[0-9a-f]{3904}$/);
  assert.deepEqual(requests.filter(path => path.endsWith('.wasm')), ['/assets/quickjs.wasm'], 'No default Emscripten WASM lookup is permitted.');
  assert.deepEqual(browserErrors, []);
});

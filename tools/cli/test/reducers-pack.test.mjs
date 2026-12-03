import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packRoot, runSessionCommand } from '../lib/session.mjs';

test('reducers publish --pack accepts an absolute reducer path and packs it reproducibly from its package root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-pack-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0', type: 'module' }));
  mkdirSync(join(root, 'src'));
  const file = join(root, 'src', 'reducer.ts');
  writeFileSync(file, 'export function reduce(state: { n?: number } | null, op: { n: number }) { return { n: (state?.n ?? 0) + op.n }; }\n');
  const { cwd, entry } = packRoot(file);
  assert.equal(cwd, root);
  assert.equal(entry, 'src/reducer.ts');
  const { packReducers } = await import('@chronolog/pack');
  const first = await packReducers({ cwd, entries: { '@app/fixture': entry } });
  const second = await packReducers({ cwd, entries: { '@app/fixture': entry } });
  assert.match(first.entries['@app/fixture'].pkgRef, /^cas:sha256-[0-9a-f]{64}$/);
  assert.equal(first.entries['@app/fixture'].pkgRef, second.entries['@app/fixture'].pkgRef);
});

test('reducers publish --verify --closed-imports verifies, binds direct casUri with closedImports, and seals spec/audit commands work', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-verify-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'verify-fixture', version: '0.0.0', type: 'module' }));
  mkdirSync(join(root, 'src'));
  const goodFile = join(root, 'src', 'good.ts');
  writeFileSync(
    goodFile,
    'export default { reduce(state: { n?: number } | null, tx: { payload?: unknown }) { const cur = state && typeof state === "object" ? state : { n: 0 }; return { ok: true, state: { n: (cur.n ?? 0) + (typeof tx.payload === "number" ? tx.payload : 0) } }; }, query(state: unknown) { return state ?? { n: 0 }; } };\n',
  );
  const badFile = join(root, 'src', 'bad.ts');
  writeFileSync(badFile, 'export default { reduce() { throw new Error("boom"); } };\n');

  const submitted = [];
  const published_ = [];
  const operation = async req => ({ id: 'a'.repeat(64), operationId: req.operationId ?? 'op', inspect: async () => ({ stored: true, materialized: { outcome: 'accepted' } }) });
  const session = {
    seals: () => ({ reducers: {}, paths: {} }),
    topic: name => (name === '$seals' ? { reducers: {}, paths: {}, specs: { shop: { core: { kind: 'prop-suite' } } } } : null),
    verificationAuditMismatches: [],
    verificationAuditSkipped: [],
    auditTopicVerifications: async () => [],
    // Reducer bytes reach the owner through updateReducers/installPackage (the `commands` capability), never mergeFacts.
    updateReducers: async options => { published_.push(['updateReducers', options]); return operation(options); },
    installPackage: async (pkg, options) => { published_.push(['installPackage', pkg, options]); return { pkgRef: pkg.ref, operation: await operation(options) }; },
    submit: async req => {
      submitted.push(req);
      return { id: 'a'.repeat(64), operationId: req.operationId ?? 'op', inspect: async () => ({ stored: true, materialized: { outcome: 'accepted' } }) };
    },
  };

  const owned = { session };
  const published = await runSessionCommand(
    owned,
    'reducers',
    ['publish', '@app/shop', goodFile],
    { verify: true, 'closed-imports': true, bind: 'shop=@app/shop', operation: 'pub-shop-1' },
  );
  assert.equal(published.packed, true);
  assert.equal(published.verification.verdict, 'passed-bounded');
  assert.match(published.verification.drvRef, /^cas:sha256-[0-9a-f]{64}$/);
  assert.equal(published.topics.shop.closedImports, true);
  assert.equal(published.topics.shop.module, published.casUri);
  // The packed package is seeded first, then the closedImports binding (which installPackage cannot express) under the given operation id.
  assert.deepEqual(published_.map(call => call[0]), ['installPackage', 'updateReducers']);
  assert.equal(published_[0][1].ref, published.casUri); assert(published_[0][1].casNodes.length > 0);
  assert.equal(published_[0][2].operationId, 'pub-shop-1-package');
  assert.equal(published_[1][1].operationId, 'pub-shop-1');
  assert.equal(published_[1][1].topics.shop.closedImports, true);

  await assert.rejects(
    runSessionCommand(owned, 'reducers', ['publish', '@app/bad', badFile], { verify: true, 'skip-dry-run': true, operation: 'pub-bad-1' }),
    /PACK_VERIFY_REFUTED|Packed reducer verification failed/,
  );

  const inspected = await runSessionCommand(owned, 'seals', ['inspect'], {});
  assert.deepEqual(inspected.specs, { shop: { core: { kind: 'prop-suite' } } });
  assert.deepEqual(inspected.audit, { mismatches: [], skipped: [] });

  const specPayload = { topic: 'shop', specId: 'core', kind: 'prop-suite', specRef: published.casUri, engineRef: published.verification.engineRef, obligations: ['determinism'] };
  await runSessionCommand(owned, 'seals', ['spec', JSON.stringify(specPayload)], { operation: 'seal-spec-1' });
  assert.equal(submitted.at(-1).updates[0].topic, '$seals');
  assert.equal(submitted.at(-1).updates[0].input.action, 'sealSpec');
  assert.equal(submitted.at(-1).updates[0].input.specId, 'core');

  const audited = await runSessionCommand(owned, 'seals', ['audit'], {});
  assert.deepEqual(audited, { ok: true, mismatches: [], skipped: [] });
});

test('publishReducers: sources pin through updateReducers in one operation; a package with plain alias bindings installs in one operation', async () => {
  const { publishReducers } = await import('../lib/reducer-publish.mjs');
  const calls = [];
  const session = {
    updateReducers: async options => { calls.push(['updateReducers', options]); return { op: 'update' }; },
    installPackage: async (pkg, options) => { calls.push(['installPackage', pkg, options]); return { operation: { op: 'install' } }; },
  };
  assert.deepEqual(await publishReducers(session, { sources: { '@app/a': 'export default {};' }, topics: { a: { module: '@app/a' } }, operationId: 'one', authorTimestampMs: 5n }), { op: 'update' });
  assert.deepEqual(calls[0], ['updateReducers', { imports: { '@app/a': 'export default {};' }, topics: { a: { module: '@app/a' } }, operationId: 'one', authorTimestampMs: 5n }]);
  calls.length = 0;
  const pkg = { specifier: '@app/p', ref: 'cas:sha256-' + 'a'.repeat(64), casNodes: [] };
  assert.deepEqual(await publishReducers(session, { pkg, topics: { p: { module: '@app/p', export: 'reducer' } }, operationId: 'two' }), { op: 'install' });
  assert.deepEqual(calls, [['installPackage', { ref: pkg.ref, casNodes: [] }, { alias: '@app/p', topics: { p: { export: 'reducer' } }, operationId: 'two' }]]);
  await assert.rejects(publishReducers(session, { pkg, sources: { x: 'y' } }), /separate calls/);
});

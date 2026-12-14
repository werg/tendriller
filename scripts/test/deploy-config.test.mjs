import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployConfigPath, writeDeployConfig } from '../deploy-config.mjs';
import { assetRouting } from '../deployment-defaults.mjs';
import { deploymentConfig } from '../provision.mjs';
import { durableObjectClasses, requiredStorageSchema } from '../storage-schema.mjs';

test('checked-in Wrangler configs carry no runtime ID; the generated deploy config routes the built one statically', t => {
  for (const name of ['wrangler.jsonc', 'wrangler.public-test.jsonc', 'wrangler.staging.jsonc', 'wrangler.production.jsonc'])
    assert.doesNotMatch(readFileSync(new URL(`../../server/${name}`, import.meta.url), 'utf8'), /_tendril\/runtime\/[a-f0-9]{64}/, name);
  const directory = mkdtempSync(join(tmpdir(), 'deploy-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, 'wrangler.staging.jsonc');
  writeFileSync(source, `{
    // comments and trailing commas are accepted
    "name": "w", "main": "../dist/engine/worker.mjs",
    "assets": { "directory": "./public", "binding": "ASSETS", "run_worker_first": ["/*"], },
  }`);
  const id = 'a'.repeat(64);
  assert.throws(() => writeDeployConfig(source, { runtimeId: id, expectedRuntimeId: 'b'.repeat(64) }), /differs from the expected/);
  const { path } = writeDeployConfig(source, { runtimeId: id, expectedRuntimeId: id });
  assert.equal(path, join(directory, 'wrangler.staging.deploy.jsonc'));
  const config = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(config.main, '../dist/engine/worker.mjs');
  assert.deepEqual(config.assets, { directory: './public', binding: 'ASSETS', run_worker_first: assetRouting(id) });
  assert.throws(() => deployConfigPath(path), /checked-in/);
  assert.throws(() => assetRouting('not-an-id'), /runtime identity/);
});

test('every Worker config binds exactly the live, exported Durable Object classes; every other migrated class is deleted and unexported', async () => {
  const entry = readFileSync(new URL('../../server/src/index.ts', import.meta.url), 'utf8');
  const current = new Set([...entry.matchAll(/^export \{ ([^}]+) \} from/gm)].flatMap(([, names]) =>
    names.split(',').map(name => name.trim().split(/\s+as\s+/).at(-1))));
  // Admission is also a public API export; it is not an additional migrated class.
  assert.ok(current.delete('Admission'), 'the packaged Worker keeps its unversioned Admission export');
  // An earlier revision's classes the deployed Workers still hold, exported as the unbound
  // RetiredStorage until the migration that deletes them is deployed (Cloudflare deletes no class
  // the live version binds)
  const retired = new Set([...entry.matchAll(/^export \{ RetiredStorage as (\w+) \};/gm)].map(match => match[1]));
  const exported = new Set([...current, ...retired]);
  // The Worker exports the classes named for its storage revision, and the engine package declares them
  // (the local dev host and branch previews bind the same names)
  assert.deepEqual([...current].sort(), Object.values(durableObjectClasses(await requiredStorageSchema())).sort());
  const declared = readFileSync(new URL('../../contract/engine.d.mts', import.meta.url), 'utf8');
  assert.deepEqual([...declared.matchAll(/^export declare const (\w+): typeof CloudflareWorkersModule\.DurableObject;/gm)].map(match => match[1]).sort(), [...current].sort());
  const configs = ['wrangler.jsonc', 'wrangler.public-test.jsonc', 'wrangler.staging.jsonc', 'wrangler.production.jsonc']
    .map(file => [file, JSON.parse(readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8').replace(/^\s*\/\/.*$/gm, ''))]);
  configs.push(['scripts/provision.mjs', deploymentConfig({ worker: 'w', service: 'service.tendriller.dev', pages: 'tendriller.site', database: 'd', bucket: 'b' }, 'id', 'account')]);
  for (const [file, config] of configs) {
    const live = new Set(), tags = new Set();
    for (const step of config.migrations) {
      assert.ok(!tags.has(step.tag), `${file} repeats migration tag ${step.tag}`);
      tags.add(step.tag);
      for (const name of step.new_sqlite_classes ?? []) { assert.ok(!live.has(name), `${file} creates ${name} twice`); live.add(name); }
      for (const name of step.deleted_classes ?? []) assert.ok(live.delete(name), `${file} deletes ${name}, which no earlier migration created`);
    }
    for (const binding of config.durable_objects.bindings) {
      assert.ok(live.has(binding.class_name), `${file} binds ${binding.class_name}, which no migration keeps alive`);
      assert.ok(current.has(binding.class_name), `${file} binds ${binding.class_name}, which server/src/index.ts does not export as a current class`);
    }
    // Cloudflare rejects a deploy that keeps a class alive without exporting it, or deletes one still
    // exported. Every class it keeps alive is exported; beyond them, only retired classes a deployed
    // Worker still holds.
    for (const name of live) assert.ok(exported.has(name), `${file} keeps ${name} alive, which server/src/index.ts does not export`);
    for (const name of current) assert.ok(live.has(name), `${file} does not keep ${name} alive, which server/src/index.ts exports`);
  }
});

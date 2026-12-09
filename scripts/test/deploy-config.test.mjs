import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployConfigPath, writeDeployConfig } from '../deploy-config.mjs';
import { assetRouting } from '../deployment-defaults.mjs';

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

test('staging and production bind only live, exported Durable Object classes; every other migrated class is deleted and unexported', () => {
  const entry = readFileSync(new URL('../../server/src/index.ts', import.meta.url), 'utf8');
  const exported = new Set([...entry.matchAll(/^export \{ (\w+)(?: as (\w+))? \}/gm)].map(match => match[2] ?? match[1]));
  for (const file of ['wrangler.staging.jsonc', 'wrangler.production.jsonc']) {
    const config = JSON.parse(readFileSync(new URL(`../../server/${file}`, import.meta.url), 'utf8'));
    const live = new Set(), tags = new Set();
    for (const step of config.migrations) {
      assert.ok(!tags.has(step.tag), `${file} repeats migration tag ${step.tag}`);
      tags.add(step.tag);
      for (const name of step.new_sqlite_classes ?? []) { assert.ok(!live.has(name), `${file} creates ${name} twice`); live.add(name); }
      for (const name of step.deleted_classes ?? []) assert.ok(live.delete(name), `${file} deletes ${name}, which no earlier migration created`);
    }
    for (const binding of config.durable_objects.bindings) {
      assert.ok(live.has(binding.class_name), `${file} binds ${binding.class_name}, which no migration keeps alive`);
      assert.ok(exported.has(binding.class_name), `${file} binds ${binding.class_name}, which server/src/index.ts does not export`);
    }
    for (const name of live) assert.ok(exported.has(name), `${file} keeps ${name} alive but server/src/index.ts does not export it (Cloudflare rejects that deploy)`);
    for (const name of exported)
      if (/^(Tendril|Admission|AgentHub)S\d+$/.test(name)) assert.ok(live.has(name), `server/src/index.ts still exports ${name}, which ${file} does not keep alive`);
  }
});

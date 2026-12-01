import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listTarGz } from '@tendriller/core/archive';
import { exportSourceHandoff } from '../lib/handoff.mjs';

test('source handoff excludes environment variants, runtime identities and checkpoint bytes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-source-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const name of ['state', 'data', '.private', 'pages/demo', 'templates/demo']) mkdirSync(join(dir, name), { recursive: true });
  for (const name of ['.env.production', 'identity.json', 'device.bin', 'backup.clcp', 'state/key.mjs', 'data/application.json', '.private/key.mjs'])
    writeFileSync(join(dir, name), 'private');
  writeFileSync(join(dir, 'page.mjs'), 'export const title = "demo";');
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  for (const name of ['origin.json', 'pages/demo/tendril.json', 'pages/demo/instance.json', 'templates/demo/template.json'])
    writeFileSync(join(dir, name), '{}');
  const result = exportSourceHandoff(dir, join(dir, 'handoff.tgz'));
  assert.deepEqual(listTarGz(readFileSync(result.output)).sort(), [
    'handoff-manifest.json', 'origin.json', 'package.json', 'page.mjs',
    'pages/demo/instance.json', 'pages/demo/tendril.json', 'templates/demo/template.json',
  ]);
});
test('source handoff rejects a credential embedded in authored code', t => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-credential-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'page.mjs'), 'export const secret = "td_a_' + 'a'.repeat(64) + '";');
  assert.throws(() => exportSourceHandoff(dir, join(dir, 'handoff.tgz')), { code: 'handoff_secret_detected' });
});

test('source handoff rejects a raw signing key literal as well as host tokens', t => {
  const dir = mkdtempSync(join(tmpdir(), 'handoff-signing-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'identity.mjs'), 'export const identity = { privateKey: "' + 'a'.repeat(64) + '" };');
  assert.throws(() => exportSourceHandoff(dir, join(dir, 'handoff.tgz')), { code: 'handoff_secret_detected' });
});

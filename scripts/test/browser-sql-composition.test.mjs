import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyBrowserSqlSession } from '../release-composition.mjs';
import { readBrowserSqlPin } from '../session-pin.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('browser SQL pin derives from the one peer-session pin and rejects outside or changed archives', t => {
  const root = mkdtempSync(join(tmpdir(), 'browser-sql-pin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'artifacts'));
  const bytes = Buffer.from('exact session archive'), archive = 'artifacts/session.tgz';
  writeFileSync(join(root, archive), bytes);
  const pin = (file, lock = { resolved: 'file:' + file, integrity: sri(bytes) }) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ devDependencies: { '@chronolog/peer-session': 'file:' + file } }));
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/@chronolog/peer-session': lock } }));
  };
  assert.throws(() => readBrowserSqlPin(root), /ENOENT/);
  pin(archive);
  assert.deepEqual(readBrowserSqlPin(root), { archive: join(root, archive), sha256: hash(bytes) });
  pin('../outside.tgz'); assert.throws(() => readBrowserSqlPin(root), /IN_CHECKOUT/);
  pin(archive, { resolved: 'file:artifacts/other.tgz', integrity: sri(bytes) }); assert.throws(() => readBrowserSqlPin(root), /LOCK_REQUIRED/);
  pin(archive, { resolved: 'file:' + archive }); assert.throws(() => readBrowserSqlPin(root), /LOCK_REQUIRED/);
  pin(archive); writeFileSync(join(root, archive), 'changed');
  assert.throws(() => readBrowserSqlPin(root), /HASH_MISMATCH/);
});

test('the checkout browser SQL pin is the vendored peer-session tarball', () => {
  const root = join(import.meta.dirname, '../..'), pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const pinned = readBrowserSqlPin(root);
  assert.equal(pinned.archive, join(root, pkg.devDependencies['@chronolog/peer-session'].slice(5)));
  assert.equal(pinned.sha256, hash(readFileSync(pinned.archive)));
});

const sri = bytes => 'sha512-' + createHash('sha512').update(bytes).digest('base64');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture() {
  const identity = { repository: 'werg/chronolog', source: 'a'.repeat(40), sourceTree: 'b'.repeat(40), dirty: false };
  const files = new Map(Object.entries({ 'index.mjs': 'export {};' }).map(([name, text]) => [name, Buffer.from(text)]));
  const proof = { ...identity, format: 'chronolog-peer-session-package/v3', profile: 'chronolog-interpretation-v1', zeroNativeBuild: true };
  const pkg = { name: '@chronolog/peer-session', exports: Object.fromEntries(['.', './browser', './worker', './kernel', './websocket'].map(key => [key, './index.mjs'])) };
  const archive = {
    package: pkg,
    has: name => files.has(name),
    read: name => { assert(files.has(name), `missing ${name}`); return files.get(name); },
    json: name => name === 'provenance.json' ? proof : JSON.parse(files.get(name).toString()),
  };
  return { identity, files, proof, pkg, verify: () => verifyBrowserSqlSession(archive, identity) };
}
test('portable browser SQL graph binds exact clean Chronolog source without native engine', () => {
  const f = fixture(); assert.deepEqual(f.verify(), f.identity);
});
for (const [name, mutate] of [
  ['dirty source', f => { f.proof.dirty = true; }],
  ['source mismatch', f => { f.proof.source = 'c'.repeat(40); }],
  ['source tree mismatch', f => { f.proof.sourceTree = 'c'.repeat(40); }],
  ['native build', f => { f.proof.zeroNativeBuild = false; }],
  ['platform restriction', f => { f.pkg.os = ['linux']; }],
  ['better-sqlite3 dep', f => { f.pkg.dependencies = { 'better-sqlite3': '11.0.0' }; }],
  ['missing kernel export', f => { delete f.pkg.exports['./kernel']; }],
  ['legacy doltlite binary', f => { f.files.set('engine/build/Release/doltlite.node', Buffer.from('bin')); }],
]) test(`portable browser SQL rejects ${name}`, () => { const f = fixture(); mutate(f); assert.throws(f.verify); });

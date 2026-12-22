// scripts/reseal-oauth-secrets.mjs over a D1 HTTP API stand-in (node:sqlite): counts, a refused wrong key,
// the re-seal itself, a second run, a row changed mid-run, verify, and restore from the journal.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { loadReseal, main, parseArgs, readKeyFile } from '../reseal-oauth-secrets.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const KEY = 'worker-oauth-config-key-0123456789abcdef';

/** A D1 query endpoint backed by SQLite; `beforeUpdate` runs ahead of each UPDATE (a concurrent writer). */
function d1(beforeUpdate) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE oauth_custom_providers (id TEXT PRIMARY KEY, account_id TEXT, slug TEXT, client_secret TEXT);
    CREATE TABLE outbound_connections (id TEXT PRIMARY KEY, webhook_secret_hash TEXT);`);
  const fetch = async (url, init) => {
    assert.match(url, /^https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/acct\/d1\/database\/db-id\/query$/);
    assert.equal(init.headers.authorization, 'Bearer token');
    const { sql, params } = JSON.parse(init.body);
    if (/^UPDATE/.test(sql)) beforeUpdate?.(db, params);
    const statement = db.prepare(sql);
    const result = /^SELECT/.test(sql) ? { results: statement.all(...params), meta: {}, success: true }
      : { results: [], meta: { changes: statement.run(...params).changes }, success: true };
    return Response.json({ success: true, result: [result] });
  };
  return { db, fetch };
}

function files(t) {
  const dir = tempDir(t, 'reseal-test-');
  const config = join(dir, 'wrangler.jsonc');
  writeFileSync(config, `{\n  // an ACCOUNTS database\n "vars": { "CLOUDFLARE_ACCOUNT_ID": "acct" },\n "d1_databases": [{ "binding": "ACCOUNTS", "database_name": "accounts", "database_id": "db-id" }] }`);
  const key = (name, value, mode = 0o600) => { const path = join(dir, name); writeFileSync(path, value); chmodSync(path, mode); return path; };
  return { dir, config, keyFile: key('key', `${KEY}\n`), wrongKey: key('wrong', 'another-key'), key };
}

test('the command line takes its key only from a private file and needs a journal to write', async t => {
  assert.throws(() => parseArgs(['reseal', '--config', 'c', '--key-file', 'k']), /--journal is required/);
  assert.throws(() => parseArgs(['count', '--config', 'c', '--key', 'k']), /Unknown/);
  const f = files(t);
  assert.equal(await readKeyFile(f.keyFile), KEY, 'one trailing newline is not part of the key');
  await assert.rejects(readKeyFile(f.key('open', KEY, 0o644)), /private \(0600\)/);
});

test('re-seals every plaintext secret once, refuses a wrong key, verifies none remain, and restores from the journal', async t => {
  const reseal = await loadReseal();
  let race = null;
  const { db, fetch } = d1((sql, params) => { if (race && params[1] === race.id) { sql.prepare(race.sql).run(...race.args); race = null; } });
  // Plaintext secrets as an older Worker without a key stored them, a bearer digest and no secret
  db.exec(`INSERT INTO oauth_custom_providers VALUES ('cp_a', 'acct-1', 'alpha', 'alpha-secret'), ('cp_b', 'acct-1', 'beta', 'beta-secret'),
    ('cp_c', 'acct-2', 'gamma', NULL), ('cp_d', 'acct-2', 'delta', 'delta-secret');
    INSERT INTO outbound_connections VALUES ('oc_1', 'hmac:webhook-one'), ('oc_2', 'hmac:webhook-two'), ('oc_3', '${'ab'.repeat(32)}');`);
  const f = files(t);
  const env = { CLOUDFLARE_API_TOKEN: 'token' };
  const run = async (...argv) => { const lines = []; const code = await main([argv[0], '--config', f.config, ...argv.slice(1)], /** @type {any} */ ({ env, fetch, log: line => lines.push(JSON.parse(line)), reseal })); return { code, out: lines.at(-1) }; };

  assert.deepEqual((await run('verify')).out.plaintext, { customProviderClientSecrets: 3, webhookHmacSecrets: 2 });
  assert.equal((await run('verify')).code, 1);
  // With nothing sealed to check against, the key must be confirmed explicitly
  await assert.rejects(run('reseal', '--key-file', f.keyFile, '--journal', join(f.dir, 'j0')), /--allow-unchecked-key/);
  assert.equal(existsSync(join(f.dir, 'j0')), false);

  // First run: delta's row is rewritten by another writer between the read and the write
  race = { id: 'cp_d', sql: `UPDATE oauth_custom_providers SET client_secret = 'rotated-secret' WHERE id = 'cp_d'`, args: [] };
  const first = await run('reseal', '--key-file', f.keyFile, '--journal', join(f.dir, 'j1'), '--allow-unchecked-key');
  assert.equal(first.out.sealed.customProviderClientSecrets, 2);
  assert.equal(first.out.changed.customProviderClientSecrets, 1, 'a row changed mid-run is left to its writer');
  assert.equal(first.out.sealed.webhookHmacSecrets, 2);
  // The rotated row is still plaintext, so the run reports it and fails; a second run seals it
  assert.equal(first.code, 1);
  assert.equal(first.out.remaining, 1);
  await assert.rejects(run('reseal', '--key-file', f.wrongKey, '--journal', join(f.dir, 'j2')), /not the Worker's sealing key/);
  const second = await run('reseal', '--key-file', f.keyFile, '--journal', join(f.dir, 'j2'));
  assert.equal(second.code, 0);
  assert.equal(second.out.key, 'matches');
  assert.deepEqual(second.out.sealed, { customProviderClientSecrets: 1, webhookHmacSecrets: 0 });
  await assert.rejects(run('reseal', '--key-file', f.keyFile, '--journal', join(f.dir, 'j2')), /EEXIST/, 'a journal is never overwritten');
  assert.equal((await run('verify')).code, 0);

  // Every secret now opens with the Worker's key and its own context; the digest and the empty row are untouched
  const rows = Object.fromEntries(db.prepare('SELECT id, client_secret AS v FROM oauth_custom_providers UNION ALL SELECT id, webhook_secret_hash FROM outbound_connections').all().map(r => [r.id, r.v]));
  const keys = { OAUTH_CONFIG_KEY: KEY };
  const opened = {
    cp_a: await reseal.unsealHostConfigSecret(keys, rows.cp_a, 'custom-provider:acct-1:alpha'),
    cp_b: await reseal.unsealHostConfigSecret(keys, rows.cp_b, 'custom-provider:acct-1:beta'),
    cp_d: await reseal.unsealHostConfigSecret(keys, rows.cp_d, 'custom-provider:acct-2:delta'),
    oc_1: await reseal.unsealHostConfigSecret(keys, rows.oc_1.slice(5), 'webhook:oc_1'),
    oc_2: await reseal.unsealHostConfigSecret(keys, rows.oc_2.slice(5), 'webhook:oc_2'),
  };
  assert.deepEqual(opened, { cp_a: 'alpha-secret', cp_b: 'beta-secret', cp_d: 'rotated-secret', oc_1: 'webhook-one', oc_2: 'webhook-two' });
  assert.match(rows.cp_a, /^enc:v1:/); assert.match(rows.cp_b, /^enc:v1:/); assert.match(rows.cp_d, /^enc:v1:/);
  assert.match(rows.oc_1, /^hmac:enc:v1:/); assert.match(rows.oc_2, /^hmac:enc:v1:/);
  assert.equal(rows.cp_c, null); assert.equal(rows.oc_3, 'ab'.repeat(32));
  assert.deepEqual(readFileSync(join(f.dir, 'j1'), 'utf8').trim().split('\n').map(line => JSON.parse(line).id).sort(), ['cp_a', 'cp_b', 'oc_1', 'oc_2']);

  // Restore puts back exactly what the first run sealed
  const restored = await run('restore', '--key-file', f.keyFile, '--journal', join(f.dir, 'j1'));
  assert.equal(restored.out.restored, 4);
  const after = Object.fromEntries(db.prepare('SELECT id, client_secret AS v FROM oauth_custom_providers UNION ALL SELECT id, webhook_secret_hash FROM outbound_connections').all().map(r => [r.id, r.v]));
  assert.deepEqual([after.cp_a, after.cp_b, after.oc_1, after.oc_2], ['alpha-secret', 'beta-secret', 'hmac:webhook-one', 'hmac:webhook-two']);
  assert.match(after.cp_d, /^enc:v1:/, 'a row only the second run sealed stays sealed');
});

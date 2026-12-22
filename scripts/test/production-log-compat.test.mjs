// The production gate: a deploy that keeps production's storage revision opens the pages production
// wrote; a deploy that starts a new revision records the owner decision to start fresh instead.
//
// scripts/compat/production.json names the production commit, its Chronolog pin and its storage
// revision. A new revision needs only the record. When this checkout has the same revision (checked
// against that commit's server/src/db.ts),
// the fixture maker (scripts/fixtures/make-page-log.mjs, for any pin) writes a page log with the
// production pin's tarball from that commit (never committed), and this deploy's service and session
// code must open it: the log service starts from the stored records verbatim (the best case), the
// owner reopens with its kept store, and a second device starts fresh. Each must sync, see both
// members, hold the page key, read the notes and write one.
//
// CI checks the production commit out at `.compat/production` (service.yml); elsewhere it is read
// from git history. For a same-revision deploy, neither present is a failure, never a skip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { LogApplicationSession, LogService, MemoryBytesStore, decodeLogWire, deriveLogPrincipal } from '@chronolog/peer-session/log-service';
import { requiredStorageSchema } from '../storage-schema.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';

const root = resolve(import.meta.dirname, '../..');
const record = JSON.parse(readFileSync(join(root, 'scripts/compat/production.json'), 'utf8'));
const productionDir = join(root, '.compat/production');

/** A file of the production commit: from CI's checkout of it, else from git history. */
function productionFile(path) {
  if (existsSync(join(productionDir, path))) return readFileSync(join(productionDir, path), 'utf8');
  try {
    return execFileSync('git', ['-C', root, 'show', `${record.deployed.tendriller}:${path}`], { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    throw Error(`The production commit ${record.deployed.tendriller} is neither checked out at .compat/production nor in this clone's history (fetch it): ${error.stderr ?? error.message}`);
  }
}

const deployedRevision = record.deployed.storageRevision;
const revision = await requiredStorageSchema();

test('the production record names a full commit, its Chronolog pin and a storage revision this one does not precede', () => {
  assert.match(record.deployed.tendriller, /^[0-9a-f]{40}$/u);
  assert.match(record.deployed.chronolog, /^[0-9a-f]{8,40}$/u);
  assert.ok(Number.isSafeInteger(deployedRevision) && deployedRevision > 0, 'the production record names its storage revision');
  assert.ok(revision >= deployedRevision, `this checkout's storage revision ${revision} precedes production's ${deployedRevision}`);
});

if (revision !== deployedRevision) {
  test(`this deploy starts storage revision ${revision} (production runs ${deployedRevision}): the owner decision to start fresh is recorded`, () => {
    const decision = record.freshStarts?.[String(revision)];
    assert.equal(typeof decision, 'string', `scripts/compat/production.json records no owner decision under freshStarts["${revision}"]`);
    assert.ok(decision.trim().length > 0);
    // The operations guide names the revision the cutover deploys
    assert.match(readFileSync(join(root, 'docs/OPERATIONS.md'), 'utf8'), new RegExp(`\\*\\*revision ${revision}\\*\\*`, 'u'));
  });
} else {
  test('the recorded storage revision is the production commit\'s', () => {
    assert.equal(Number(/export const STORAGE_SCHEMA_REVISION = (\d+);/u.exec(productionFile('server/src/db.ts'))?.[1]), deployedRevision);
  });
  const scratch = ownedTempDir('production-log-compat-');
  process.on('exit', () => rmSync(scratch, { recursive: true, force: true }));
  const out = join(scratch, 'page-log.json');
  // Made by production's pin, which reads it back on both devices before writing it
  execFileSync(process.execPath, [join(root, record.deployed.fixtureMaker), '--out', out,
    ...(existsSync(productionDir) ? ['--production-dir', productionDir] : [])], { stdio: ['ignore', 'ignore', 'inherit'] });
  const fixture = JSON.parse(readFileSync(out, 'utf8'));
  const /** @type {any} */ genesis = decodeLogWire(JSON.stringify(fixture.genesis));
  const identity = name => deriveLogPrincipal(Buffer.from(fixture.secrets[name], 'hex'), `${fixture.identityInfo.prefix}${name}`,
    /** @type {any} */ ({ accountId: fixture.identityInfo.accounts[name] }));
  const storeOf = async rows => {
    const store = new MemoryBytesStore();
    for (const [key, value] of rows) await store.put(key, new Uint8Array(Buffer.from(value, 'base64')));
    return store;
  };
  /** The page's log service as it runs here, from the records production's service stored. */
  const service = async () => new LogService({ identity: identity('sequencer'), store: await storeOf(fixture.serviceRecords) });
  const open = async (host, who, store) => LogApplicationSession.open({ genesis, identity: identity(who), host, store, syncIntervalMs: 0 });

  test('the fixture is a production-pin page log: genesis, two members, two notes, one private group', () => {
    assert.equal(fixture.madeBy.chronolog, record.deployed.chronolog);
    assert.equal(genesis.logId, fixture.genesis.logId);
    assert.equal(identity('owner').publicKeyHex, genesis.creatorPublicKeyHex);
    assert.deepEqual(fixture.members, [identity('owner').publicKeyHex, identity('device').publicKeyHex].sort());
    assert.equal(fixture.notes.length, 2);
  });

  test('the owner device reopens a production page log with its kept store: reads, writes, key, members', { timeout: 120_000 }, async () => {
    const app = await open(await service(), 'owner', await storeOf(fixture.ownerRecords));
    try {
      await app.sync();
      assert.equal(app.status.syncError, null, 'the owner syncs with the service');
      assert.deepEqual(app.members().map(m => m.principalHex).sort(), fixture.members);
      assert.notEqual(app.session.getGroupKey(fixture.group, 1), null, 'the owner holds the page key');
      assert.deepEqual(await app.query(fixture.topic, null), fixture.notes, 'the owner reads the notes production stored');
      const outcome = await (await app.write(fixture.topic, 'add', 'a note written after the upgrade')).finalized();
      assert.equal(outcome.outcome, 'accepted');
      assert.deepEqual(await app.query(fixture.topic, null), [...fixture.notes, 'a note written after the upgrade']);
    } finally { await app.close(); }
  });

  test('a second device of a production page starts fresh: gets the page key, reads and writes', { timeout: 120_000 }, async () => {
    const app = await open(await service(), 'device', new MemoryBytesStore());
    try {
      await app.sync();
      assert.equal(app.status.syncError, null, 'the second device syncs with the service');
      assert.deepEqual(app.members().map(m => m.principalHex).sort(), fixture.members);
      assert.notEqual(app.session.getGroupKey(fixture.group, 1), null, 'the owner\'s lockbox opens on this device');
      assert.deepEqual(await app.query(fixture.topic, null), fixture.notes);
      const outcome = await (await app.write(fixture.topic, 'add', 'a note from the second device')).finalized();
      assert.equal(outcome.outcome, 'accepted');
    } finally { await app.close(); }
  });
}

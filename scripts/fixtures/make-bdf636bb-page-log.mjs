#!/usr/bin/env node
// Make a page log as production holds it, written by Chronolog bdf636bb (the pin of the service
// production runs, e4c8e7bf; scripts/compat/production.json). The pin's tarball comes from the
// production commit, so the log is made exactly as production's code makes it. The fixture is
// never committed: scripts/test/production-log-compat.test.mjs makes it each run.
//
// The log is shaped like a private page: one private key group, attested admission whose issuer is
// the page's sequencer, the owner's device, a second (writer) device admitted with its wrap key and
// keyed by the owner, and a `notes` topic in the private domain with two notes. The file keeps what
// production keeps: the service's records (the page object's store), the owner device's local
// store, the identities' secrets (test keys only), and what a reader must see.
//
// Usage: node scripts/fixtures/make-bdf636bb-page-log.mjs --out <file.json> [--production-dir <checkout>]
// `--production-dir` is a checkout of the production commit (CI's sparse checkout); without it the
// tarball is read from git history.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';

const root = resolve(import.meta.dirname, '../..');
const record = JSON.parse(readFileSync(join(root, 'scripts/compat/production.json'), 'utf8')).deployed;
const PRODUCTION = record.tendriller;
const PIN = 'bdf636bb';
if (record.chronolog !== PIN) throw Error(`Production runs Chronolog ${record.chronolog}: this maker writes ${PIN} logs. Name the maker for that pin in scripts/compat/production.json.`);
const arg = name => (process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : null);
if (!arg('--out')) throw Error('Pass --out <file.json>.');
const out = resolve(arg('--out'));
const productionDir = arg('--production-dir');

const scratch = mkdtempSync(join(tmpdir(), 'chronolog-bdf636bb-'));
try {
  // The production pin's package, beside the QuickJS packages it imports (the same versions are installed here)
  const pkg = join(scratch, 'peer-session');
  mkdirSync(pkg);
  const artifact = `test/artifacts/chronolog-peer-session-${PIN}.tgz`;
  const tarball = productionDir ? readFileSync(join(productionDir, artifact))
    : execFileSync('git', ['-C', root, 'show', `${PRODUCTION}:${artifact}`], { maxBuffer: 64 << 20 });
  writeFileSync(join(scratch, 'peer-session.tgz'), tarball);
  execFileSync('tar', ['xzf', join(scratch, 'peer-session.tgz'), '-C', pkg, '--strip-components=1']);
  mkdirSync(join(scratch, 'node_modules/@jitl'), { recursive: true });
  for (const dep of ['quickjs-emscripten-core', '@jitl/quickjs-ng-wasmfile-release-sync', '@jitl/quickjs-ffi-types'])
    symlinkSync(join(root, 'node_modules', dep), join(scratch, 'node_modules', dep));
  const old = await import(pathToFileURL(join(pkg, 'log-service.mjs')).href);

  const secrets = { sequencer: randomBytes(32), owner: randomBytes(32), device: randomBytes(32) };
  const identity = (name, accountId) => old.deriveLogPrincipal(secrets[name], `chaos-compat/${name}`, accountId ? { accountId } : {});
  const sequencer = identity('sequencer', 'tendriller-log-service');
  const owner = identity('owner', 'acct-owner');
  const device = identity('device', 'acct-owner');
  const serviceStore = new old.MemoryBytesStore();
  const service = new old.LogService({ identity: sequencer, store: serviceStore });

  const group = randomBytes(32).toString('hex');
  const key = old.generateEpochKey();
  const genesis = await old.createLog(service, {
    creator: owner, initialGroups: [old.groupEpoch(group, key)], admissionPreset: 'attestedAdmission',
    trustedIssuers: [sequencer.publicKeyHex], defaultSelfAdmitRole: 'writer',
    domains: [{ domain: 'app', label: group, isDefaultDomain: true, topics: ['notes'], order: 'authored' }],
  });

  // Bind `notes` to a pinned module (public content), as a page binds its topics
  const setupStore = new old.MemoryBytesStore();
  const cas = new old.ContentAddressedStore({ store: setupStore });
  const setup = new old.LogSession({ logId: genesis.logId, identity: owner, host: service, domains: genesis.domains,
    modules: { cas, sandbox: new old.QuickJsSandbox() } });
  await setup.bootFromHost();
  const program = 'export default { reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload] } }, query(state) { return state ?? [] } }';
  const module = `cas:sha256-${await cas.put(new TextEncoder().encode(program), [], 'public')}`;
  const bound = await setup.bindTopic({ domain: 'app', topic: 'notes', module, initialState: [] });
  if (!bound.ok) throw Error(`bind refused: ${bound.code}`);

  const ownerStore = new old.MemoryBytesStore();
  const app = await old.LogApplicationSession.open({ genesis, identity: owner, host: service, store: ownerStore, syncIntervalMs: 0 });
  app.session.setGroupKey(group, 1, key);
  await app.sync();
  await app.admitMember({ principalHex: device.publicKeyHex, role: 'writer', accountId: 'acct-owner', wrapKeyHex: Buffer.from(device.wrapPublicKey).toString('hex') });
  const notes = ['first note from production', 'second note from production'];
  for (const text of notes) {
    const outcome = await (await app.write('notes', 'add', text)).finalized();
    if (outcome.outcome !== 'accepted') throw Error(`write ${text}: ${JSON.stringify(outcome)}`);
  }
  await app.sync();
  if (app.status.syncError) throw Error(`owner sync: ${app.status.syncError}`);
  const seen = await app.query('notes', null);
  if (JSON.stringify(seen) !== JSON.stringify(notes)) throw Error(`owner reads ${JSON.stringify(seen)}`);
  await app.close();

  // The second device opens it on the same pin: its key arrived, it reads both notes
  const second = await old.LogApplicationSession.open({ genesis, identity: device, host: service, store: new old.MemoryBytesStore(), syncIntervalMs: 0 });
  await second.sync();
  const secondSees = await second.query('notes', null);
  if (JSON.stringify(secondSees) !== JSON.stringify(notes) || second.session.getGroupKey(group, 1) === null) throw Error(`second device reads ${JSON.stringify(secondSees)}`);
  await second.close();

  const dump = async store => {
    const rows = [];
    for await (const row of store.iteratePrefix('')) rows.push([row.key, Buffer.from(row.value).toString('base64')]);
    return rows;
  };
  const fixture = {
    format: 'tendriller-compat-page-log/v1',
    madeBy: { tendriller: PRODUCTION, chronolog: PIN, script: 'scripts/fixtures/make-bdf636bb-page-log.mjs' },
    note: 'Test keys only. The service records are what the page object stored; the owner store is the owner device\'s local store.',
    secrets: Object.fromEntries(Object.entries(secrets).map(([k, v]) => [k, v.toString('hex')])),
    identityInfo: { prefix: 'chaos-compat/', accounts: { sequencer: 'tendriller-log-service', owner: 'acct-owner', device: 'acct-owner' } },
    genesis: JSON.parse(old.encodeLogWire(genesis)),
    group, epochKey: Buffer.from(key).toString('hex'), topic: 'notes', notes,
    members: [owner.publicKeyHex, device.publicKeyHex].sort(),
    serviceRecords: await dump(serviceStore),
    ownerRecords: await dump(ownerStore),
  };
  writeFileSync(out, JSON.stringify(fixture) + '\n');
  console.log(JSON.stringify({ out, logId: genesis.logId, serviceRecords: fixture.serviceRecords.length, ownerRecords: fixture.ownerRecords.length }));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

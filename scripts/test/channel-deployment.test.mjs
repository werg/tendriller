import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { releaseChannelFixture } from '../../tools/cli/test/fixtures/release-channel.mjs';
import { releaseEntries, verifyDeployment } from '../release-channel.mjs';

const commit = 'a'.repeat(40);
const manifest = Buffer.from(JSON.stringify({
  format: 'tendriller-core-release', home: { treeRoot: 'cas:sha256-' + 'e'.repeat(64), manifestHash: 'f'.repeat(64) }, source_commit: commit, version: '1.0.0',
  artifacts: ['first-app', 'session', 'sea-linux-x64'].map((role, i) => ({
    role, file: role + '.tgz', sha256: String(i).repeat(64),
    url: `https://github.com/werg/tendriller/releases/download/source-${commit}/${role}.tgz`,
  })),
}));

test('the signed channel binds the exact deployment manifest, kit, pinned Chronolog and CLI together', async () => {
  const log = await releaseChannelFixture();
  const entries = releaseEntries(manifest);
  assert.deepEqual(entries.map(e => e.key).sort(), [
    'shell/chronolog-peer-session/universal', 'shell/tendril-cli/linux-x64',
    'shell/tendriller-host/manifest', 'shell/tendriller-kit/universal', 'template/home',
  ]);
  const publish = (rows, overrides = {}) => log.publish(Object.fromEntries(rows.map(e => [e.key, {
    ...e, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1, ...overrides,
  }])));
  const verify = (bytes = manifest, stream = 'production', pin = log.source) =>
    verifyDeployment(bytes, stream, pin, { fetcher: log.fetch });
  await assert.rejects(verify(manifest, 'production', null), /pin/i);
  await assert.rejects(verify(manifest, 'production', { ...log.source, authPolicy: 'observation' }), /quorum/i);
  await publish(entries.slice(1));
  await assert.rejects(verify(), /missing/i);
  await publish(entries, { revoked: true });
  await assert.rejects(verify(), /revoked/i);
  await publish(entries);
  assert.equal((await verify()).logId, log.source.logId);
  await assert.rejects(verify(Buffer.concat([manifest, Buffer.from('\n')])), /mismatch/i);
  await assert.rejects(verify(manifest, 'staging'));
  log.tamper();
  await assert.rejects(verify());
});

test('reject an ambiguous or incomplete artifact list before signing', () => {
  const raw = JSON.parse(manifest);
  const plan = artifacts => releaseEntries(Buffer.from(JSON.stringify({ ...raw, artifacts })));
  assert.throws(() => plan(raw.artifacts.slice(1)), /missing/i);
  assert.throws(() => plan([...raw.artifacts, raw.artifacts[0]]), /duplicate/i);
  assert.throws(() => plan([{ ...raw.artifacts[0], url: 'https://other.invalid/example' }, ...raw.artifacts.slice(1)]), /url/i);
});

test('Chronolog package review binds all npm archives without a Home or host build', async () => {
  const names = ['peer-session', 'pack', 'protocol', 'crypto', 'records', 'prolly', 'datalog',
    'kernel', 'chronolog-db', 'materializer', 'derivations'];
  const artifacts = names.map(name => ({
    name: name === 'chronolog-db' ? name : '@chronolog/' + name, sha256: 'b'.repeat(64),
  }));
  const bytes = list => Buffer.from(JSON.stringify({ format: 'chronolog-npm-release/v1',
    source_commit: commit, version: '1.0.0', artifacts: list }));
  const entries = releaseEntries(bytes(artifacts));
  assert.equal(entries.length, 11);
  assert.equal(entries[0].key, 'shell/chronolog-peer-session/npm');
  assert.deepEqual(entries[0].urls, ['https://registry.npmjs.org/@chronolog/peer-session/-/peer-session-1.0.0.tgz']);
  assert.throws(() => releaseEntries(bytes(artifacts.slice(1))), /package/i);
  assert.throws(() => releaseEntries(bytes([...artifacts.slice(1), artifacts[1]])), /package/i);
  const log = await releaseChannelFixture();
  await log.publish(Object.fromEntries(entries.map(e => [e.key, { ...e, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1 }])));
  const verify = list => verifyDeployment(bytes(list), 'production', log.source, { fetcher: log.fetch });
  assert.equal((await verify(artifacts)).source, commit);
  await assert.rejects(verify([{ ...artifacts[0], sha256: 'c'.repeat(64) }, ...artifacts.slice(1)]), /mismatch/i);
});

test('three signed server logs advance the identical package and host set through both streams', async () => {
  const { verifyPair } = await import('../paired-release.mjs');
  const { osNames, osCatalog, osEntry, verifyOS } = await import('../os-release.mjs');
  const host = await releaseChannelFixture(), packages = await releaseChannelFixture(), os = await releaseChannelFixture();
  const archives = osNames.map((name, i) => ({ name, version: '0.' + i + '.0', integrity: 'sha512-' + 'A'.repeat(86) + '==' }));
  const system = osEntry(osCatalog(archives, '5'.repeat(40)));
  const row = { ...system, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1 };
  await os.publish({ [system.key]: row });
  const osPin = { ...os.source, logUrl: 'https://os.example/_tendril/log' };
  const pins = { os: osPin, host: host.source, packages: { ...packages.source, logUrl: 'https://npm.example/_tendril/log' } };
  const fetcher = (input, init) => (String(input.url ?? input).startsWith('https://os.example/') ? os : String(input.url ?? input).startsWith('https://npm.example/') ? packages : host).fetch(input, init);
  const digest = value => createHash('sha256').update(value).digest('hex');
  const core = JSON.parse(manifest);
  core.os = { archives };
  core.artifacts[1].sha256 = digest('session');
  const bytes = Buffer.from(JSON.stringify({ ...core, composition: { id: 'd'.repeat(64) }, runtime: 'e'.repeat(64), chronolog: { source: 'c'.repeat(40), packSha256: digest('other') } }));
  const npm = { format: 'chronolog-npm-release/v1', source_commit: 'c'.repeat(40), version: '2.0.0',
    artifacts: ['peer-session', 'pack', 'protocol', 'crypto', 'records', 'prolly', 'datalog', 'kernel', 'chronolog-db', 'materializer', 'derivations']
      .map((id, i) => ({ name: id === 'chronolog-db' ? id : '@chronolog/' + id, sha256: digest(i ? 'other' : 'session') })) };
  const publish = (log, data, stream) => log.publish(Object.fromEntries(releaseEntries(data).map(e => [e.key, {
    ...e, security: 'normal', publishedAtMs: Date.now(), revoked: false, seq: 1,
  }])), 'channel/' + stream);
  for (const stream of ['staging', 'production']) {
    await publish(host, bytes, stream);
    await publish(packages, JSON.stringify(npm), stream);
  }
  const { pair } = await verifyPair(bytes, 'staging', pins, { fetcher, revision:1 });
  await assert.rejects(verifyPair(bytes, 'staging', { ...pins, os: pins.host }, { fetcher }), /distinct OS/);
  const updated = archives.map((item, i) => i === 1 ? { ...item, version: '0.1.1' } : item);
  await assert.rejects(verifyOS(updated, osPin, { fetcher }), /OS package set/);
  const next = osEntry(osCatalog(updated, '6'.repeat(40)));
  await os.publish({ [system.key]: row, [next.key]: { ...row, ...next } });
  assert.equal((await verifyOS(updated, osPin, { fetcher })).source, next.commitSha);
  let corrupt = false;
  const registry = (url, init) => String(url).startsWith('https://registry.npmjs.org/') ?
    new Response(corrupt ? 'changed' : url.includes('/peer-session/') ? 'session' : 'other') : fetcher(url, init);
  const promote = expected => verifyPair(bytes, 'production', pins, { fetcher: registry, expected, revision:1 });
  assert.equal((await promote(pair)).pair, pair);
  corrupt = true;
  await assert.rejects(promote(pair), /Registry mismatch/);
  corrupt = false;
  await assert.rejects(promote(undefined), /differs from staging/);
  npm.artifacts[4].sha256 = 'f'.repeat(64);
  await assert.rejects(verifyPair(bytes, 'staging', pins, { fetcher, revision:2, expected:pair }), /differs from staging/);
  await publish(packages, JSON.stringify(npm), 'production');
  await assert.rejects(promote(pair), /differs from staging/);
  npm.artifacts[1].sha256 = 'e'.repeat(64);
  await publish(packages, JSON.stringify(npm), 'production');
  await assert.rejects(promote(pair), /archive pins differ/);
  await os.publish({ [system.key]: { ...row, revoked: true } });
  await assert.rejects(verifyOS(archives, osPin, { fetcher }), /revoked/);
});

test('only qualified main jobs submit hosted releases and the independent check precedes migration', async () => {
  const { readFile } = await import('node:fs/promises');
  const workflow = await readFile(new URL('../../.github/workflows/service.yml', import.meta.url), 'utf8');
  for (const [stream, command] of [['staging', 'stage-host'], ['production', 'approve-host']]) {
    const job = workflow.split('\n  ' + stream + ':\n')[1].split(/\n  [a-z_-]+:\n/u)[0];
    assert.match(job, /github.ref == 'refs\/heads\/main'/u);
    assert.ok(job.includes('environment: ' + stream));
    assert.match(job,/id-token: write/);
    assert.doesNotMatch(job,/RELEASE_EXECUTOR/);
    const steps = ['node scripts/check-deployment-artifacts.mjs',
      'node scripts/hosted-release.mjs ' + command, 'npx wrangler d1 migrations apply'];
    const positions = steps.map(step => job.indexOf(step));
    assert.ok(positions.every((p, i) => p > (i ? positions[i - 1] : -1)), stream + ' job order');
    if (stream === 'staging') assert.doesNotMatch(job, /CHRONOLOG_RELEASE_EXECUTOR/u);
    else {
      assert.match(job, /needs: .*staging_acceptance.*staging_mcp_qualification/u);
      assert.equal(job.match(/needs\.staging\.outputs\.plan/gu)?.length, 2);
    }
  }
});

test('the OS catalog pins every archive, rejects a missing package and preserves package versions', async t => {
  const { buildOSCatalog, osNames, osBytes, osEntry } = await import('../os-release.mjs');
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'os-archives-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'package'));
  const pack = async (name, version, note) => {
    await writeFile(join(dir, 'package/package.json'), JSON.stringify({ name, version, note,
      repository: { url: 'git+https://github.com/werg/chronolog-os.git' } }));
    execFileSync('tar', ['czf', name.replace('@chronolog/', 'chronolog-') + '-' + version + '.tgz', 'package'], { cwd: dir });
  };
  for (let i = 0; i < 3; i++) await pack(osNames[i], '0.' + i + '.0');
  assert.throws(() => buildOSCatalog(dir, commit), /complete OS/);
  await pack(osNames[3], '0.3.0');
  const initial = buildOSCatalog(dir, commit);
  assert.deepEqual(initial.archives.map(a => a.version), ['0.0.0', '0.1.0', '0.2.0', '0.3.0']);
  const [entry] = releaseEntries(osBytes(initial));
  assert.equal(entry.sha256, createHash('sha256').update(osBytes(initial)).digest('hex'));
  assert.throws(() => releaseEntries(osBytes(initial) + ' '), /canonical/);
  await pack(osNames[3], '0.3.0', 'changed');
  assert.notEqual(osEntry(buildOSCatalog(dir, commit)).key, entry.key);
});

test('first deployment, retry, registry confirmation, host-only upgrade and owner intervention', async () => {
  const { initial, advance } = await import('../../contract/release-plan.mjs');
  const { osNames, osBytes, osCatalog, packages, nameOf } = await import('../../contract/release-manifest.mjs');
  const archives = osNames.map(name => ({ name, version:'1.0.0', integrity:'sha512-'+'A'.repeat(86)+'==' }));
  const os = osBytes(osCatalog(archives,'b'.repeat(40)));
  const npm = JSON.stringify({format:'chronolog-npm-release/v1',source_commit:'c'.repeat(40),version:'1.0.0',
    artifacts:packages.map(id => ({name:nameOf(id),sha256:'1'.repeat(64)}))});
  const host = JSON.stringify({...JSON.parse(manifest),os:{archives},chronolog:{source:'c'.repeat(40),packSha256:'1'.repeat(64)}});
  let state = initial();
  const pins = {chronolog:'a',tendriller:'b','chronolog-os':'c'};
  function step(action,text,plan,observed) {
    const event = {action,text,plan,observed,revision:1,sha:JSON.parse(text).source_commit,run:'2',attempt:1,at:1};
    const result = advance(state,event,pins);
    state = result.state;
    return result;
  }
  assert.throws(() => step('stage-host',host),/Matching/);
  const catalog = step('stage-os',os).id;
  assert.throws(() => step('promote-os',os,'wrong'),/digest/);
  step('promote-os',os,catalog);
  const pkg = step('stage-chronolog',npm).id;
  assert.throws(() => step('record-chronolog',npm,pkg),/not authorized/);
  const plan = step('stage-host',host).id;
  assert.equal(step('stage-host',host).id,plan);
  assert.throws(() => step('stage-host',host+' '),/Different bytes/);
  assert.throws(() => step('approve-host',host,'other'),/Plan changed/);
  assert.equal(step('approve-host',host,plan).writes.length,1);
  assert.deepEqual(step('approve-host',host,plan).writes,[]);
  assert.throws(() => step('deploy-host',host,plan),/Registry/);
  step('record-chronolog',npm,pkg);
  step('deploy-host',host,plan);
  assert.throws(() => step('observe-host',host,plan,'different'),/not observed/);
  step('observe-host',host,plan,commit);
  assert.equal(state.live,plan);
  step('stage-chronolog',npm.replace('1.0.0','1.1.0').replace('c'.repeat(40),'e'.repeat(40)));
  const next = host.replaceAll(commit,'d'.repeat(40));
  const upgrade = step('stage-host',next).id;
  assert.notEqual(upgrade,plan);
  assert.deepEqual(step('approve-host',next,upgrade).writes,[]);
  state.enabled = false;
  assert.throws(() => step('deploy-host',next,upgrade),/Inactive/);
  state.enabled = true;
  state.revoked[catalog] = true;
  assert.throws(() => step('deploy-host',next,upgrade),/Plan changed/);
  assert.equal(state.live,plan);
});

test('owner-approved installation validates every target before creation and resumes without replacing any pin',async()=>{
  const {installChannels}=await import('../install-release-channels.mjs');
  const {policy}=await import('../../contract/release-plan.mjs');
  const pins={chronolog:'a'.repeat(64),'chronolog-os':'b'.repeat(64),tendriller:'c'.repeat(64)};
  const result={base:'https://tendriller.dev/team/releases/aaaaaaaaaaaa',pins};
  const receipt={action:'setup-releases',slug:'example',state:'completed',result};
  const active=async()=>({policy,enabled:true,pins});
  const data=new Map();
  let interrupt=true;
  const store={read:path=>data.get(path),create(path,value){
    if(interrupt&&data.size===2)throw Error('interrupted');
    assert(!data.has(path));data.set(path,value);
  }};
  const run=()=>installChannels(receipt,'example',store,active);
  await assert.rejects(installChannels({...receipt,state:'pending'},'example',store,active),/completed/);
  await assert.rejects(installChannels(receipt,'another',store,active),/completed/);
  await assert.rejects(installChannels(receipt,'example',store,async()=>({policy,enabled:false,pins})),/active team/);
  assert.equal(data.size,0);
  const production='repos/werg/tendriller/environments/production/variables';
  data.set(production,JSON.stringify({...result,pins:{...pins,chronolog:'d'.repeat(64)}}));
  await assert.rejects(run(),/differs/);
  assert.equal(data.size,1);
  data.clear();
  await assert.rejects(run(),/interrupted/);
  interrupt=false;
  assert.equal((await run()).created,2);
  assert.equal((await run()).created,0);
  assert.equal(data.size,4);
  assert.deepEqual(JSON.parse(data.get(production)),result);
});

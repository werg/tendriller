import { advance, audience } from '../../contract/release-plan.ts';
import { verifyWorkflow } from '../src/release-github';

import { expect, it } from 'vitest';
import { evictDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { sha256Hex } from '../src/ids';
import { publicNames } from '../src/log-authority';
import { inDO, req, runAlarm, stub } from './helpers';
import { teamExists } from '../src/team-releases';
import { TEAM_RELEASE_REDUCER, TeamLogs } from '../src/release-log';
import {
  connectLogService,
  createLog,
  createLogIdentity,
  LogApplicationSession,
  MemoryBytesStore,
} from '@chronolog/peer-session/log-service';
import { computeCasHash, encodeCasNode } from '@chronolog/peer-session/kernel';
import '../src/quickjs';
import { readVerifiedReleaseChannel, readVerifiedReleaseContent } from '../../session/release-channel.ts';
import { putBlobDag } from '@chronolog/peer-session/kernel';

/** A team's release object with its three logs, readable by anybody. */
async function releaseObject(team: string) {
  const now = Date.now();
  await env.ACCOUNTS.prepare('INSERT INTO teams (id,slug,name,created_by_account,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .bind(team, team, team, null, now, now).run();
  const id = 'team-releases/' + team;
  await inDO(id, t => { t.db.set('releases:active', true); });
  return id;
}

/** A stream as a reader without any right on the log finds it: `value` is null while nothing is final. */
async function readFinal(team: string, logId: string, stream: string, clock = Date.now()) {
  const host = connectLogService('https://tendriller.dev/team/releases/' + team + '/_tendril/log', {
    fetch: (url, init) => req(String(url), { ...init, anonymous: true }),
    signals: false,
  });
  const app = await LogApplicationSession.open({
    genesis: await host.genesisOf(logId),
    identity: createLogIdentity(),
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    now: () => clock,
  });
  try {
    await app.sync();
    await app.caughtUp();
    const input = { kind: 'stream', stream: 'channel/' + stream };
    const final = await app.queryFinal('releases', input);
    return {
      final: final.kind === 'final' ? (final.value as { entries: [string, { version: string }][] }).entries : null,
      shown: ((await app.query('releases', input)) as { entries: [string, { version: string }][] }).entries,
      forks: app.session.finality('/').forks.length,
    };
  } finally {
    await app.close();
  }
}

const release = (version: string) => [{ key: 'shell/test', version, seq: 1, publishedAtMs: 1 }];

it('what the host records is final as soon as it is written, also after a restart', async () => {
  const team = 'finalrelease', id = await releaseObject(team);
  const logId = await inDO(id, async t => {
    const logs = new TeamLogs(t);
    await logs.provision();
    await logs.sign('chronolog', 'production', release('1.0.0'));
    return logs.pins.chronolog!;
  });
  expect((await readFinal(team, logId, 'production')).final).toMatchObject([['shell/test', { version: '1.0.0' }]]);
  for (const version of ['1.0.1', '1.0.2']) {
    await evictDurableObject(stub(id));
    await inDO(id, t => new TeamLogs(t).sign('chronolog', 'production', release(version)));
    const read = await readFinal(team, logId, 'production');
    expect(read.final).toMatchObject([['shell/test', { version }]]);
    expect(read.forks).toBe(0);
  }
  // The creator's key writes and never votes: another one after it changes nothing for finality
  await inDO(id, async t => {
    const logs = new TeamLogs(t);
    await logs.rotate();
    expect(logs.pins.chronolog).toBe(logId);
    await logs.sign('chronolog', 'production', release('1.0.3'));
  });
  expect((await readFinal(team, logId, 'production')).final).toMatchObject([['shell/test', { version: '1.0.3' }]]);
});

it("the object's alarm gives the votes that an interrupted write still owes", async () => {
  const team = 'alarmrelease', id = await releaseObject(team);
  const logId = await inDO(id, async t => {
    const logs = new TeamLogs(t);
    await logs.provision();
    logs.settle = async () => {};
    await logs.sign('chronolog', 'production', release('1.0.0'));
    await t.ctx.storage.setAlarm(Date.now() + 86400000);
    return logs.pins.chronolog!;
  });
  const before = await readFinal(team, logId, 'production');
  expect(before.shown).toHaveLength(1);
  expect(before.final ?? []).toHaveLength(0);
  await evictDurableObject(stub(id));
  expect(await runAlarm(id)).toBe(true);
  expect((await readFinal(team, logId, 'production')).final).toMatchObject([['shell/test', { version: '1.0.0' }]]);
});

it('a log whose only voter was its creator goes on as it was until a rotation puts a new one in its place', async () => {
  const team = 'legacyreleas', id = await releaseObject(team);
  const leaf = new TextEncoder().encode('tree-leaf'), leafHash = computeCasHash(leaf, []);
  const root = new TextEncoder().encode('tree-root'), rootHash = computeCasHash(root, [leafHash]);
  const wire = (u: Uint8Array) => btoa(String.fromCharCode(...u));
  const rows = [{ key: 'template/home', version: '2.0.0', seq: 1, publishedAtMs: 1, treeRoot: 'cas:sha256-' + rootHash }];
  const old = await inDO(id, async t => {
    const logs = new TeamLogs(t), creator = logs.identity('tendriller');
    const genesis = await createLog(logs.host, {
      creator,
      finality: { signers: { keys: [creator.id] }, quorum: 1, intervalMs: 0, quietMs: 5000 },
      grants: [{ subject: '@anyone', role: 'reader', target: 'page' }],
    });
    const app = await LogApplicationSession.open({
      genesis, identity: creator, host: logs.host, store: new MemoryBytesStore(), syncIntervalMs: 0, now: () => t.now(),
    });
    const module = await app.cas.put(new TextEncoder().encode(TEAM_RELEASE_REDUCER), [], 'public');
    expect((await app.session.bindTopic({ topic: 'releases', module: `cas:sha256-${module}` })).ok).toBe(true);
    await app.sync();
    await app.close();
    t.db.set('releases:pins', { tendriller: genesis.logId });
    await logs.provision();
    await logs.content([
      [leafHash, wire(encodeCasNode(leaf, []))],
      [rootHash, wire(encodeCasNode(root, [leafHash]))],
    ], [rootHash]);
    await logs.sign('tendriller', 'production', rows);
    return logs.pins;
  });
  const before = await readFinal(team, old.tendriller!, 'production');
  expect(before.shown).toMatchObject([['template/home', { version: '2.0.0' }]]);
  expect(before.final ?? []).toHaveLength(0);

  const pins = await inDO(id, async t => {
    const logs = new TeamLogs(t);
    await logs.rotate();
    await logs.refresh(true);
    return logs.pins;
  });
  expect(pins.tendriller).not.toBe(old.tendriller);
  expect(pins.chronolog).toBe(old.chronolog);
  expect((await readFinal(team, pins.tendriller!, 'production')).final).toMatchObject([['template/home', { version: '2.0.0' }]]);
  expect((await readFinal(team, old.tendriller!, 'production')).shown).toHaveLength(1);
  await inDO(id, async t => {
    const held = await new TeamLogs(t).host.getContent(pins.tendriller!, publicNames([rootHash, leafHash]));
    expect(held.nodes).toHaveLength(2);
  });
});

async function createAccountSession(email: string, subject = crypto.randomUUID()) {
  const accountId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const now = Date.now();
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(accountId, now, email),
    env.ACCOUNTS.prepare(
      "INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', ?, ?, ?, ?, ?)"
    ).bind(subject, accountId, email.split('@')[0]!, email, now),
    env.ACCOUNTS.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES ('github', ?, ?)").bind(
      subject,
      email
    ),
    env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(
      await sha256Hex(token),
      accountId,
      now,
      now + 3600_000
    ),
  ]);
  return { accountId, subject, email, cookie: `__Host-tendriller=${token}` };
}

it('only the linked owner can enable, rotate and pause hosted release logs', async () => {
  const owner = await createAccountSession('owner@release.example', '603348');
  const other = await createAccountSession('other@release.example');
  const post = (path: string, data: unknown, cookie = owner.cookie) =>
    req(path, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  const result = await post('/api/teams', { slug: 'release-test', name: 'Releases' });
  expect(result.status, await result.clone().text()).toBe(201);
  const { team } = await result.json<{ team: { id: string } }>();
  const path = '/api/teams/release-test/releases';
  expect((await post(path, { action: 'enable' }, other.cookie)).status).toBe(403);
  const enabled = await post(path, { action: 'enable' });
  expect(enabled.status, await enabled.clone().text()).toBe(200);
  const { pins, base, revision } = await enabled.json<{
    pins: Record<string, string>;
    base: string;
    revision: number;
  }>();
  expect(new Set(Object.values(pins)).size).toBe(3);
  expect(base).toBe('https://tendriller.dev/team/releases/' + team.id);
  const id = 'team-releases/' + team.id;
  const log = connectLogService(base + '/_tendril/log', {
    fetch: (url, init) => req(String(url), init),
    signals: false,
  });
  const genesis = await log.genesisOf(pins.chronolog!);
  expect(genesis).toBeTruthy();
  const readStream = async (logId: string, viewName: string) => {
    const clock = await inDO(id, t => t.now());
    return readVerifiedReleaseChannel(
      { logId, logUrl: base + '/_tendril/log', viewName },
      { keys: ['*'], fetcher: (url: string | URL | Request, init?: RequestInit) => req(String(url), init), now: () => clock },
    );
  };
  // Simulate process loss after the signed catalog, before the state update.
  await inDO(id, async (t) => {
    const logs = new TeamLogs(t);
    const sha = 'a'.repeat(40);
    const archives = ['', '-apps', '-nixpkgs', '-tools'].map((suffix) => ({
      name: '@chronolog/wasm-os' + suffix,
      version: '1.0.0',
      integrity: 'sha512-' + 'A'.repeat(86) + '==',
    }));
    const text = JSON.stringify({ format: 'chronolog-os-release/v1', source_commit: sha, archives }) + '\n';
    const at = t.now();
    const result = advance(logs.state, { action: 'record-os', run: '1', attempt: 1, sha, text, revision, at });
    t.db.set('releases:pending', { result, at, product: 'chronolog-os' });
    await logs.publish('chronolog-os', 'production', result.writes[0]!.value, at, 1);
  });
  const resumed = await req(path, { headers: { Cookie: owner.cookie } });
  expect(await resumed.json()).toMatchObject({ next: 2, production: { 'chronolog-os': { source: 'a'.repeat(40) } } });
  const decision = await readStream(pins['chronolog-os']!, 'channel/decision-1');
  expect(decision.entries.size).toBeGreaterThan(0);
  await inDO(id, async (t) => {
    const logs = new TeamLogs(t);
    const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
    const leafBytes = new TextEncoder().encode('home-leaf');
    const leafHash = computeCasHash(leafBytes, []);
    const rootBytes = new TextEncoder().encode('home-root');
    const rootHash = computeCasHash(rootBytes, [leafHash]);
    const brokenBytes = new TextEncoder().encode('home-broken');
    const brokenHash = computeCasHash(brokenBytes, ['b'.repeat(64)]);
    await logs.home(
      [
        [leafHash, toB64(encodeCasNode(leafBytes, []))],
        [rootHash, toB64(encodeCasNode(rootBytes, [leafHash]))],
      ],
      rootHash
    );
    await expect(
      logs.home([[brokenHash, toB64(encodeCasNode(brokenBytes, ['b'.repeat(64)]))]], brokenHash)
    ).rejects.toThrow('Incomplete Home tree');
    const platformBytes = new TextEncoder().encode('{"format":"tendriller-platform-files/v1"}\n');
    const platformCas = new (await import('@chronolog/peer-session/kernel')).ContentAddressedStore({ store: new (await import('@chronolog/peer-session/kernel')).MemoryBytesStore() });
    const platformRoot = (await putBlobDag(platformCas, platformBytes, 'public')).hash;
    const platformTransfer = toB64((await platformCas.getTransferBody(platformRoot))!.body);
    await logs.content(
      [
        [leafHash, toB64(encodeCasNode(leafBytes, []))],
        [rootHash, toB64(encodeCasNode(rootBytes, [leafHash]))],
        [platformRoot, platformTransfer],
      ],
      [rootHash, platformRoot],
    );
    const fetched = await readVerifiedReleaseContent(
      { logId: pins.tendriller!, logUrl: base + '/_tendril/log' },
      `cas:sha256-${platformRoot}`,
      { fetcher: (url: string | URL | Request, init?: RequestInit) => req(String(url), init) },
    );
    expect(new TextDecoder().decode(fetched)).toBe('{"format":"tendriller-platform-files/v1"}\n');
  });
  const published = await inDO(id, async (t) => {
    const logs = new TeamLogs(t);
    await logs.sign('chronolog', 'production', [{ key: 'test', version: '1.0.0' }]);
    const at = t.now();
    t.skew += 31 * 86400000;
    await new TeamLogs(t).refresh();
    return at;
  });
  const renewed = await readStream(pins.chronolog!, 'channel/production');
  expect(renewed.cut.cutTimeMs).toBeGreaterThanOrEqual(published);
  expect((await post(base + '/_tendril/log/openLog', {})).status).toBe(404);
  expect((await post(base + '/submit', {})).status).toBe(403);
  const rotated = await post(path, { action: 'rotate', revision });
  expect(rotated.status, await rotated.clone().text()).toBe(200);
  const current = await readStream(pins.chronolog!, 'channel/production');
  expect(current.entries.size).toBeGreaterThan(0);
  expect((await post(path, { action: 'pause', revision })).status).toBe(409);
  expect((await post(path, { action: 'pause', revision: revision + 1 })).status).toBe(200);
  expect((await post(path, { action: 'restore', revision: revision + 2 })).status).toBe(400);
  await inDO(id, async (t) => {
    t.db.run('DELETE FROM log_store');
    for (const { k } of t.db.all<{ k: string }>("SELECT k FROM meta WHERE k LIKE 'releases:%'")) t.db.del(k);
  });
  expect((await post(path, { action: 'enable' })).status).toBe(409);
  const restored = await post(path, { action: 'restore' });
  expect(await restored.json()).toMatchObject({ pins, enabled: false, revision: revision + 3 });
  const recovered = await readStream(pins.chronolog!, 'channel/production');
  expect(recovered.entries.size).toBeGreaterThan(0);
  // The votes came back with the log, so the restored host goes on voting
  await inDO(id, async (t) => {
    const logs = new TeamLogs(t);
    await logs.sign('chronolog', 'production', [{ key: 'after-restore', version: '1.0.1' }]);
    const { host, pins: held } = logs;
    // Nothing is owed now: a key change of the rotation may still come due a week on, which the alarm votes on
    const next = await host.service.nextVoteAt(held.chronolog!);
    expect(next === null || next > t.now()).toBe(true);
  });
  const after = await readFinal(team.id, pins.chronolog!, 'production', await inDO(id, t => t.now()));
  expect(after.final).toMatchObject([['after-restore', { version: '1.0.1' }]]);
});

it('binds the signed workflow to one submission and checks protected main and the actual job result', async () => {
  const alg = 'RSASSA-PKCS1-v1_5';
  const keys = (await crypto.subtle.generateKey(
    { name: alg, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  )) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const base = 'https://tendriller.dev/team/releases/aaaaaaaaaaaa';
  const input = { action: 'record-os', revision: 1, text: 'catalog' };
  const sha = 'a'.repeat(40);
  const now = Math.floor(Date.now() / 1000);
  const encode = (s: string) => btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  const claims = {
    iss: 'https://token.actions.githubusercontent.com',
    aud: audience(base, input),
    exp: now + 60,
    iat: now,
    nbf: now,
    repository: 'werg/chronolog-os',
    repository_id: '1489617468',
    repository_owner_id: '603348',
    ref: 'refs/heads/main',
    workflow_ref: 'werg/chronolog-os/.github/workflows/publish-wasm-os.yml@refs/heads/main',
    workflow_sha: sha,
    sha,
    environment: 'release',
    event_name: 'push',
    run_id: '101',
    run_attempt: '2',
  };
  const body = encode(JSON.stringify({ kid: 'test', alg: 'RS256' })) + '.' + encode(JSON.stringify(claims));
  const signature = await crypto.subtle.sign(alg, keys.privateKey, new TextEncoder().encode(body));
  const token = body + '.' + encode(String.fromCharCode(...new Uint8Array(signature)));
  const branch = { protected: true, commit: { sha } };
  let compareStatus: string = 'ahead';
  const job = { name: 'build-and-verify', run_attempt: 1, head_sha: sha, conclusion: 'success' };
  const publishArchives = { name: 'publish-archives', run_attempt: 1, head_sha: sha, conclusion: 'success' };
  const verifyRegistry = { name: 'verify-registry', run_attempt: 1, head_sha: sha, conclusion: 'success' };
  const app = { GITHUB_CLIENT_ID: 'test-client', GITHUB_CLIENT_SECRET: 'test-secret' };
  const request: typeof fetch = async (url, init) => {
    const api = new URL(String(url)).origin === 'https://api.github.com';
    expect(new Headers(init?.headers).get('authorization')).toBe(api ? 'Basic ' + btoa('test-client:test-secret') : null);
    expect(init?.redirect).toBe('manual');
    return Response.json(
      String(url).endsWith('/jwks')
        ? { keys: [{ ...jwk, kid: 'test' }] }
        : String(url).endsWith('/branches/main')
        ? branch
        : String(url).includes('/compare/')
        ? { status: compareStatus }
        : { total_count: 3, jobs: [job, publishArchives, verifyRegistry] }
    );
  };
  await expect(verifyWorkflow(base, input, token, app, async () =>
    Response.redirect('https://example.org/', 302))).rejects.toThrow('Cannot verify GitHub evidence');
  const verify = (text = input.text) => verifyWorkflow(base, { ...input, text }, token, app, request);
  const unavailable: typeof fetch = (url, init) => String(url).endsWith('/jwks')
    ? request(url, init)
    : Promise.resolve(new Response('private response body', { status: 403 }));
  await expect(verifyWorkflow(base, input, token, app, unavailable))
    .rejects.toThrow(/Cannot verify GitHub evidence: (branch|jobs) HTTP 403$/);
  await expect(verifyWorkflow(base, input, token, {}, request)).rejects.toThrow('Configure the GitHub OAuth app');
  expect(await verify()).toMatchObject({ sha, run: '101', attempt: 2 });
  // Newer commits landing on protected main during a build still allow recording an ancestor release.
  branch.commit.sha = 'f'.repeat(40);
  compareStatus = 'ahead';
  expect(await verify()).toMatchObject({ sha, run: '101', attempt: 2 });
  compareStatus = 'diverged';
  await expect(verify()).rejects.toThrow('Protected main has changed');
  branch.commit.sha = sha;
  await expect(verify('changed')).rejects.toThrow('identity');
  branch.protected = false;
  await expect(verify()).rejects.toThrow('Protected main');
  branch.protected = true;
  job.conclusion = 'skipped';
  await expect(verify()).rejects.toThrow('Required check');
});

it('public read-only release log routes allow cross-origin page checks while submit stays non-CORS', async () => {
  const preflight = await req('/team/releases/aaaaaaaaaaaa/_tendril/log/genesisOf', {
    anonymous: true,
    method: 'OPTIONS',
    headers: {
      Origin: 'https://home-f4le.tendriller.site',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  });
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');
  expect(preflight.headers.get('Access-Control-Allow-Methods')).toContain('POST');

  const submitPreflight = await req('/team/releases/aaaaaaaaaaaa/submit', {
    anonymous: true,
    method: 'OPTIONS',
    headers: { Origin: 'https://home-f4le.tendriller.site' },
  });
  expect(submitPreflight.headers.get('Access-Control-Allow-Origin')).toBeNull();
});

it('public release reads for a name no team has answer 404 without waking an object', async () => {
  const res = await req('/team/releases/zzzzzzzzzzzz/status', { anonymous: true });
  expect(res.status).toBe(404);
  expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
  await res.body?.cancel();
  const log = await req('/team/releases/zzzzzzzzzzzy/_tendril/log/genesisOf', { anonymous: true, method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(log.status).toBe(404);
  await log.body?.cancel();
  // A team created since is served at once (an unknown id is never remembered)
  const now = Date.now();
  expect(await teamExists(env as never, 'zzzzzzzzzzzx', now)).toBe(false);
  await env.ACCOUNTS.prepare('INSERT INTO teams (id,slug,name,created_by_account,created_at,updated_at) VALUES (?,?,?,?,?,?)')
    .bind('zzzzzzzzzzzx', 'exists-probe', 'Exists probe', null, now, now).run();
  expect(await teamExists(env as never, 'zzzzzzzzzzzx', now + 1)).toBe(true);
});

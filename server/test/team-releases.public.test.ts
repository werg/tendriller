import { advance, audience } from '../../contract/release-plan.mjs';
import { verifyWorkflow } from '../src/release-github';

import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { sha256Hex } from '../src/ids';
import { inDO, req } from './helpers';
import { teamExists } from '../src/team-releases';
import { TeamLogs } from '../src/release-log';
import { connectLogService } from '@chronolog/peer-session/log-service';
import { computeCasHash, encodeCasNode, QuickJsSandbox } from '@chronolog/peer-session/kernel';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { readVerifiedReleaseChannel, readVerifiedReleaseContent } from '../../session/release-channel.mjs';
import { putBlobDag } from '@chronolog/peer-session/kernel';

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
      { keys: ['*'], fetcher: (url: string | URL | Request, init?: RequestInit) => req(String(url), init), sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }), now: () => clock },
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

import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { preflightReviewDeployment, reviewComposition } from '../review/preflight.ts';
import { FIRST_APP_PROFILES } from '../release-composition.ts';
import { tempDir } from './helpers/temp-dir.ts';

const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function fixture(t: TestContext) {
  const root = tempDir(t, 'review-composition-');
  mkdirSync(join(root, 'dist'));
  mkdirSync(join(root, 'test/artifacts'), { recursive: true });
  const source = { repository: 'werg/tendriller', source: 'a'.repeat(40), sourceTree: 'b'.repeat(40), dirty: false };
  const artifact = (role: string, file: string, value: string) => {
    const bytes = Buffer.from(value);
    writeFileSync(join(root, 'dist', file), bytes);
    return { role, file, size: bytes.length, sha256: hash(bytes) };
  };
  // These synthetic bytes test identity matching; package execution is qualified separately.
  const components = ['sdk', 'runtime', 'engine', 'tools', 'kit', 'session', 'starter'].map(role => artifact(role, role + '.tgz', 'current-' + role));
  const body = {
    format: 'tendriller-release-composition-v1',
    version: '0.3.0-test',
    contract: 3,
    core: source,
    runtime: 'e'.repeat(64),
    profiles: FIRST_APP_PROFILES,
    chronolog: { session: { repository: 'werg/chronolog', source: 'c'.repeat(40), sourceTree: 'd'.repeat(40), dirty: false } },
    components,
  };
  const composition = { ...body, id: hash(Buffer.from(JSON.stringify(body))) };
  const extras = [
    artifact('composition', 'composition.json', JSON.stringify(composition)),
    artifact('first-app', 'tendriller-first-app-0.3.0-test.tgz', 'complete-kit'),
  ];
  const firstApp = {
    file: 'tendriller-first-app-0.3.0-test.tgz',
    profile: 'universal',
    packages: FIRST_APP_PROFILES.events.packages,
    build_dependency: 'esbuild@0.28.2',
  };
  const manifest = {
    format: 'tendriller-core-release',
    version: body.version,
    contract: 3,
    source_commit: source.source,
    source_tree: source.sourceTree,
    runtime: body.runtime,
    composition: { file: 'composition.json', id: composition.id },
    first_app: firstApp,
    artifacts: [...components, ...extras],
  };
  writeFileSync(join(root, 'dist/manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(root, 'test/artifacts/current.tgz'), 'current-session');
  writeFileSync(join(root, 'test/artifacts/old.tgz'), 'old-session');
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    version: body.version,
    devDependencies: { '@chronolog/peer-session': 'file:test/artifacts/current.tgz' },
  }));
  return { root, source, qualified: reviewComposition(root, { source }) };
}

type ReviewComposition = ReturnType<typeof reviewComposition>;
interface ReadinessDoc {
  schemaVersion: number;
  serviceOrigin: string;
  environment: { id: string; kind: string; label: string };
  build: ReviewComposition['build'];
  mode: string;
  creation: { available: boolean; code: string | null; message: string; nextAction: string };
  writes: { available: boolean; code: string | null };
  checkedAt: string;
  readinessUrl: string;
  statusUrl: string;
}

function readiness(origin: string, composition: ReviewComposition, mode = 'open'): ReadinessDoc {
  return {
    schemaVersion: 1,
    serviceOrigin: origin,
    environment: { id: origin, kind: 'deployment', label: 'test' },
    build: composition.build,
    mode,
    creation: {
      available: mode === 'open',
      code: mode === 'open' ? null : mode === 'unavailable' ? 'unavailable' : 'creation_paused',
      message: mode,
      nextAction: 'Check the selected service',
    },
    writes: {
      available: ['open', 'creation_paused'].includes(mode),
      code: mode === 'read_only' ? 'read_only' : mode === 'unavailable' ? 'unavailable' : null,
    },
    checkedAt: '2026-11-20T12:00:00Z',
    readinessUrl: origin + '/api/readiness',
    statusUrl: origin + '/status',
  };
}

function host(origin: string, document: ReadinessDoc, { status = 200, serviceRelease = document.build.coreRelease } = {}) {
  const calls: { url: string | URL | Request; options: RequestInit | undefined }[] = [];
  const fetchFn: typeof fetch = async (url, options) => {
    calls.push({ url, options });
    assert.equal(new URL(String(url)).origin, origin);
    assert.equal(options?.redirect, 'error');
    assert.equal(options?.cache, 'no-store');
    assert.equal(options?.method ?? 'GET', 'GET');
    assert.equal(options?.credentials, 'omit');
    assert.equal(options?.body, undefined);
    assert.equal((options?.headers as Record<string, string> | undefined)?.Authorization, undefined);
    if (url === origin + '/api/readiness') return Response.json(document, { status });
    assert.equal(url, origin + '/api/service');
    return Response.json({ contract: 3, core_release: serviceRelease, limits: {}, attestationKey: 'ab'.repeat(1952) });
  };
  return { calls, fetch: fetchFn };
}

test('live review preflight uses only same-origin anonymous reads and requires complete deployed identity', async t => {
  const { qualified } = fixture(t);
  const origin = 'https://selected.example';
  const document = readiness(origin, qualified);
  const service = host(origin, document);
  assert.deepEqual(await preflightReviewDeployment(origin, qualified, service), document);
  assert.deepEqual(service.calls.map(call => call.url), [origin + '/api/readiness', origin + '/api/service']);
  for (const key of ['coreRelease', 'runtimeId', 'sourceCommit', 'compositionId'] as const) {
    const mismatched = { ...document, build: { ...document.build, [key]: key === 'coreRelease' ? 'older-release' : null } };
    await assert.rejects(preflightReviewDeployment(origin, qualified, host(origin, mismatched)));
  }
  await assert.rejects(preflightReviewDeployment(origin, qualified, host(origin, document, { serviceRelease: 'older-release' })), /descriptor release mismatch/);
});

test('missing, unavailable, redirected and wrong-origin readiness cannot advance to credential renewal', async t => {
  const { qualified } = fixture(t);
  const origin = 'https://selected.example';
  const wrong = readiness('https://another.example', qualified);
  const attempts: (typeof fetch)[] = [
    host(origin, wrong).fetch,
    host(origin, readiness(origin, qualified, 'unavailable'), { status: 503 }).fetch,
    async () => new Response('missing', { status: 404 }),
    async () => new Response(null, { status: 302, headers: { Location: 'https://another.example/api/readiness' } }),
    async () => new Response('{bad json'),
    async () => { throw Error('network unavailable'); },
  ];
  for (const fetchFn of attempts) {
    let renewals = 0;
    await assert.rejects((async () => { await preflightReviewDeployment(origin, qualified, { fetch: fetchFn }); renewals++; })());
    assert.equal(renewals, 0);
  }
});

test('paused staging and production never authorize credential renewal, a fixture or a mode override', async t => {
  const { qualified } = fixture(t);
  const staging = 'https://staging.tendriller.dev';
  for (const [origin, mode] of [
    [staging, 'creation_paused'],
    ['https://tendriller.dev', 'creation_paused'],
    ['https://custom.example', 'creation_paused'],
    [staging, 'read_only'],
  ] as const) {
    const service = host(origin, readiness(origin, qualified, mode));
    let mutations = 0;
    await assert.rejects((async () => {
      await preflightReviewDeployment(origin, qualified, service);
      mutations++;
    })(), (error: Error & { code?: string }) => error.code === 'creation_paused');
    assert.equal(mutations, 0);
    assert.deepEqual(service.calls.map(call => call.url), [origin + '/api/readiness']);
  }
});

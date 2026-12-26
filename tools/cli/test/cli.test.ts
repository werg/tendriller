import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseArgs, intFlag } from '../lib/args.ts';
import { fileURLToPath } from 'node:url';
import { createServer, type IncomingMessage } from 'node:http';
import { cp, mkdir, rm, access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { onboardingDescriptor } from '@tendriller/core/onboarding';
import { onboardingGuide } from '../lib/guide.ts';
import { ownedTempDir, tempDir } from '../../../scripts/test/helpers/temp-dir.ts';
import type { Thrown } from '../../../scripts/test/helpers/present.ts';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/tendril.ts', import.meta.url));
const runner = fileURLToPath(new URL('./support/run-cli.ts', import.meta.url));

test('CLI accepts explicit stable operation flags and refuses missing values', () => {
  assert.deepEqual(parseArgs(['command', 'claim', '{}', '--operation', 'claim-1', '--wait', 'materialized']), {
    cmd: 'command', args: ['claim', '{}'], flags: { operation: 'claim-1', wait: 'materialized' },
  });
  assert.throws(() => parseArgs(['command', 'claim', '{}', '--operation']), /needs a value/);
  assert.throws(() => intFlag('1.5', 'timeout', 30), /safe integer/);
  assert.deepEqual(parseArgs(['self', '--page', 'notes']), { cmd: 'self', args: [], flags: { page: 'notes' } });
});

test('feedback is stored and listed without a workspace, and join takes a public URL', async (t) => {
  const dir = tempDir(t, 'tendril-feedback-');
  const env = { ...process.env, TENDRILLER_FEEDBACK_DIR: dir, TENDRIL_WORKSPACE: '' };
  // feedback needs no workspace: it stashes the report locally, and `feedback list` reads it back
  const stored = JSON.parse((await run(process.execPath, [
    cli, 'feedback', '--title', 'Search is slow',
    '--description', 'The first page of results takes ten seconds.',
    '--kind', 'performance', '--severity', 'medium',
  ], { env, cwd: dir })).stdout);
  assert.equal(stored.ok, true);
  assert.equal(stored.forwarded, false);
  const listed = JSON.parse((await run(process.execPath, [cli, 'feedback', 'list', '--limit', '5'], { env, cwd: dir })).stdout);
  assert.equal(listed.reports[0].title, 'Search is slow');
  // Unified `tendril join <public-url>` works with zero workspace setup and selects the room immediately
  const joined = JSON.parse((await run(process.execPath, [cli, 'join', 'https://demo.tendriller.site/', '--handle', 'antigravity'], {
    env: { ...env, TENDRIL_DESKTOP_HOME: join(dir, 'desktop-home') },
    cwd: dir,
  })).stdout);
  assert.equal(joined.mode, 'public-url');
  assert.equal(joined.name, 'demo');
  assert.equal(joined.current, 'demo');
  assert.equal(joined.url, 'https://demo.tendriller.site/');
});

test('CLI deadline remains explicit when cancellation closes an in-flight session', async (t) => {
  const root = ownedTempDir('tendril-timeout-');
  const path = join(root, 'session.mjs');
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path, `export async function attach(){let reject;return {session:{query(){return new Promise((_,r)=>{reject=r})}},detach(){reject(Error('APPLICATION_SESSION_CLOSED'))}}}`);
  await assert.rejects(
    run(process.execPath, [runner, '--fixture', path, '--page', 'notes', 'query', 'notes', 'null', '--timeout', '1']),
    (error: Thrown) => {
      const result = JSON.parse(error.stderr ?? '');
      return result.error.code === 'invocation_timeout' && /Invocation timed out/.test(result.error.message);
    },
  );
});

async function fixture(
  t: TestContext,
  respond: (request: IncomingMessage, origin: string) => { status?: number; body?: unknown } | undefined = () => undefined,
) {
  const root = ownedTempDir('tendril-guide-');
  const calls: { path: string | undefined; authorization: string | undefined; method: string | undefined }[] = [];
  let origin = '';
  const server = createServer((request, response) => {
    calls.push({ path: request.url, authorization: request.headers.authorization, method: request.method });
    response.setHeader('Content-Type', 'application/json');
    const result = respond(request, origin);
    response.statusCode = result?.status ?? 200;
    response.end(JSON.stringify(result?.body ?? { contract: 3, path: request.url }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Expected TCP address');
  origin = `http://127.0.0.1:${address.port}`;
  const env = { ...process.env, TENDRIL_WORKSPACE: '', TENDRIL_SERVER: '' };
  t.after(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
    await rm(root, { recursive: true, force: true });
  });
  return { origin, calls, env, root };
}

test('guide starts from a domain offline and does not open or create a workspace', async (t) => {
  const { origin, calls, env, root } = await fixture(t);
  const result = await run(process.execPath, [cli, 'guide', '--server', origin, '--pretty'], { env, cwd: root });
  const guide = JSON.parse(result.stdout);
  assert.equal(guide.service, origin);
  assert.equal(guide.network_checked, false);
  assert.deepEqual(calls, []);
  await assert.rejects(access(join(root, 'tendriller.json')), { code: 'ENOENT' });
});

function readiness(origin: string, mode = 'open') {
  return {
    schemaVersion: 1,
    serviceOrigin: origin,
    mode,
    environment: { id: origin, kind: 'local', label: 'Local test' },
    build: { coreRelease: 'test', runtimeId: 'a'.repeat(64), sourceCommit: null },
    creation: {
      available: mode === 'open',
      code: mode === 'open' ? null : 'creation_paused',
      message: mode === 'open' ? 'Creation is open.' : 'Creation is paused.',
      nextAction: 'Inspect this service; keep the selected origin.',
    },
    writes: { available: mode !== 'read_only', code: mode === 'read_only' ? 'read_only' : null },
    readinessUrl: origin + '/api/readiness',
    statusUrl: origin + '/status',
    checkedAt: new Date().toISOString(),
  };
}

test('readiness reports current mode anonymously', async (t) => {
  const { origin, calls, env } = await fixture(t, (_request, origin) => ({ body: readiness(origin, 'read_only') }));
  const result = await run(process.execPath, [cli, 'readiness', '--server', origin], { env });
  assert.equal(JSON.parse(result.stdout).creation.available, false);
  assert.deepEqual(calls, [{ path: '/api/readiness', method: 'GET', authorization: undefined }]);
  await assert.rejects(run(process.execPath, [cli, 'readiness'], { env }), (error: Thrown) => error.code === 64 && /selected connector service origin/.test(error.stderr ?? ''));
});

test('public service discovery is anonymous and rejects unsafe origins without echoing them', async (t) => {
  const { origin, calls, env } = await fixture(t, () => ({ body: { contract: 3, core_release: 'test', limits: {}, attestationKey: 'ab'.repeat(1952) } }));
  const result = await run(process.execPath, [cli, 'service', '--server', origin], { env });
  assert.equal(JSON.parse(result.stdout).contract, 3);
  const ambient = await run(process.execPath, [cli, 'service'], { env: { ...env, TENDRIL_SERVER: origin } });
  assert.equal(JSON.parse(ambient.stdout).core_release, 'test');
  assert.deepEqual(calls, [
    { path: '/api/service', authorization: undefined, method: 'GET' },
    { path: '/api/service', authorization: undefined, method: 'GET' },
  ]);
  await assert.rejects(run(process.execPath, [cli, 'guide', '--page', 'notes'], { env }),
    (error: Thrown) => error.code === 64 && /does not accept --page/.test(error.stderr ?? ''));
  await assert.rejects(run(process.execPath, [cli, 'guide', '--server', 'https://user:secret@example.com'], { env }),
    (error: Thrown) => error.code === 64 && !/secret/.test(error.stderr ?? ''));
  assert.equal(calls.length, 2);
});

test('guide uses the chosen service origin for all hosted links and validates public origins', () => {
  const guide = onboardingGuide({}, { TENDRIL_SERVER: 'https://staging.example.com/' });
  assert.deepEqual(guide.onboarding, onboardingDescriptor('https://staging.example.com'));
  assert.equal(guide.mcp_guide, guide.onboarding.documentation.mcp);
  assert.deepEqual(guide.workflow, guide.onboarding.workflow);
  for (const key of ['start_here', 'agent_guide', 'troubleshooting', 'service_descriptor', 'conversation_guide'] as const) {
    assert.equal(new URL(guide[key]).origin, 'https://staging.example.com');
  }
  assert.equal(onboardingGuide({ server: 'https://branch.example.com' }, { TENDRIL_SERVER: 'https://ignored.example.com' }).service,
    'https://branch.example.com');
  for (const server of ['http://example.com', 'https://example.com/page', 'https://example.com/?token=secret', 'https://example.com/#page', 'file:///tmp/service']) {
    assert.throws(() => onboardingGuide({ server }, {}), /service origin/);
  }
});

test('template list discovers only kit built-ins from a nested directory before workspace init', async (t) => {
  const root = tempDir(t, 'tendril-template-discover-');
  const starter = fileURLToPath(new URL('../../../dist/kit/templates', import.meta.url));
  await cp(starter, join(root, 'node_modules', '@tendriller', 'kit', 'templates'), { recursive: true });
  const cwd = join(root, 'nested');
  await mkdir(cwd);
  // A local templates directory isn't a configured workspace and cannot shadow the built-ins.
  await cp(join(starter, 'notes'), join(cwd, 'templates', 'notes'), { recursive: true });
  const result = await run(process.execPath, [cli, 'template', 'list'], {
    cwd,
    env: { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, '.config'), TENDRIL_WORKSPACE: '', TENDRIL_SEA_RUNTIME_DIR: '' },
  });
  const { templates } = JSON.parse(result.stdout) as { templates: { name: string; scope: string }[] };
  assert.ok(templates.some(({ name }) => name === 'notes'));
  assert.deepEqual(templates.filter(({ scope }) => scope !== 'builtin'), []);
});

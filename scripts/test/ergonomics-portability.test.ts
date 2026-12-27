import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import * as p from '@chronolog/peer-session';
import type { BoundApplicationSession } from '@chronolog/peer-session';
import { openExclusiveSqliteFence } from '@chronolog/peer-session/native';
import { pageClient, pageLogHost } from './page-log-fixture.ts';
import { carrying, present, type Thrown } from './helpers/present.ts';
import { tempDir } from './helpers/temp-dir.ts';
import { packTarGz, listTarGz, readTarGzFile } from '../../contract/archive.ts';
import { createReleaseDownloader, extractVerifiedTarGz } from '../../contract/release-verify.ts';
import { connectOrStartNativeSession } from '../../session/native.ts';
import { exportSourceHandoff } from '../../tools/cli/lib/handoff.ts';
import { handleStdioMcpMessage } from '../../tools/cli/lib/mcp-stdio.ts';

const VALUE_REDUCER = `
export default {
  reduce(state, tx) {
    const items = Array.isArray(state) ? [...state] : [];
    items.push(tx.payload.arguments);
    return { ok: true, state: items, events: [{ topic: 'value', payload: tx.payload.arguments }] };
  },
  query(state) { return { count: Array.isArray(state) ? state.length : 0 }; },
};
`;
const reducerOpts = { imports: { 'app/values': VALUE_REDUCER }, topics: { values: { module: 'app/values' } } };
const definition = p.defineApplication({
  id: 'ergonomics',
  version: '1',
  commands: {
    add: p.defineCommand({
      description: 'Retain one value',
      input: { type: 'object', properties: { a: { type: 'integer' } }, required: ['a'], additionalProperties: false },
      topic: 'values', command: 'add',
    }),
  },
  queries: {
    list: p.defineQuery({
      description: 'Read materialized values',
      input: { type: 'null' },
      topic: 'values', query: 'list',
    }),
  },
});

const root = resolve(import.meta.dirname, '../..');
const sha256 = (bytes: string | Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

test('pure-JS tar.gz packs, lists, reads, and rejects path traversal cleanly', () => {
  const archive = packTarGz([
    { path: 'nested/hello.txt', bytes: 'hello world' },
    { path: 'package.json', bytes: JSON.stringify({ name: 'demo' }) },
  ]);
  assert.deepEqual(listTarGz(archive), ['nested/hello.txt', 'package.json']);
  assert.equal(new TextDecoder().decode(readTarGzFile(archive, 'nested/hello.txt')), 'hello world');
  assert.throws(() => packTarGz([{ path: '../escape.txt', bytes: 'bad' }]), { code: 'ARCHIVE_PATH_UNSAFE' });
});

test('shared release verifier enforces hashes, redirect allowlists, and nondestructive extraction', async t => {
  const dir = tempDir(t, 'tendriller-release-verify-');
  const archive = packTarGz([
    { path: 'index.mjs', bytes: 'export const v = 2;\n' },
    { path: '.tendriller/device.sqlite', bytes: 'should-not-overwrite' },
  ]);
  const hash = sha256(archive);

  const downloader = createReleaseDownloader('https://github.com/werg/tendriller/releases/download/source-' + 'a'.repeat(40), {
    fetcher: (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.includes('github.com')) return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/kit.tgz' } });
      return new Response(archive as BodyInit, { status: 200, headers: { 'content-length': String(archive.byteLength) } });
    }) as typeof fetch,
  });
  const verified = present(await downloader.download('kit.tgz', hash, archive.byteLength, true));
  assert.equal(sha256(verified), hash);

  const badRedirect = createReleaseDownloader('https://github.com/werg/tendriller/releases/download/source-' + 'a'.repeat(40), {
    fetcher: async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/kit.tgz' } }),
  });
  await assert.rejects(badRedirect.download('kit.tgz', hash, archive.byteLength, true), { code: 'release_redirect_forbidden' });

  // Pre-seed private device store and verify nondestructive extraction preserves it.
  mkdirSync(join(dir, '.tendriller'), { recursive: true });
  writeFileSync(join(dir, '.tendriller/device.sqlite'), 'original-device');
  const extracted = extractVerifiedTarGz(verified, dir, {
    expectedSha256: hash,
    preserveExisting: rel => rel.startsWith('.tendriller/'),
  });
  assert.deepEqual(extracted.written, ['index.mjs']);
  assert.deepEqual(extracted.preserved, ['.tendriller/device.sqlite']);
  assert.equal(readFileSync(join(dir, '.tendriller/device.sqlite'), 'utf8'), 'original-device');
});

test('standalone zero-dependency bootstrapper probes, extracts nondestructively, and refuses tampered hashes', t => {
  const dir = tempDir(t, 'tendriller-boot-');
  const bootstrap = join(root, 'scripts/tendriller-bootstrap.mjs');
  const probeOut = JSON.parse(execFileSync(process.execPath, [bootstrap, '--probe-only'], { encoding: 'utf8' })) as { ok: boolean; readiness: string };
  assert.equal(probeOut.ok, true);
  assert.equal(probeOut.readiness, 'probe_complete');

  const kitPath = join(dir, 'kit.tgz');
  const projectDir = join(dir, 'project');
  mkdirSync(join(projectDir, '.tendriller'), { recursive: true });
  writeFileSync(join(projectDir, '.tendriller/handle.json'), '{"keep":true}');
  const bytes = packTarGz([{ path: 'README.md', bytes: 'starter' }, { path: '.tendriller/handle.json', bytes: '{"clobber":true}' }]);
  writeFileSync(kitPath, bytes);

  const okOut = JSON.parse(execFileSync(process.execPath, [
    bootstrap, '--archive-file', kitPath, '--expected-sha256', sha256(bytes), '--project', projectDir,
  ], { encoding: 'utf8' })) as { ok: boolean; readiness: string };
  assert.equal(okOut.ok, true);
  assert.equal(okOut.readiness, 'project_prepared');
  assert.equal(readFileSync(join(projectDir, '.tendriller/handle.json'), 'utf8'), '{"keep":true}');

  // Tampered hash exits with semantic code 3 (INTEGRITY_FAILURE).
  assert.throws(() => execFileSync(process.execPath, [
    bootstrap, '--archive-file', kitPath, '--expected-sha256', '0'.repeat(64), '--project', projectDir,
  ], { encoding: 'utf8' }), (error: Thrown) => error.status === 3);
});

test('the bootstrapper (the npm kit route) refuses a Node older than 24 before touching the project', t => {
  const dir = tempDir(t, 'tendriller-boot-node-');
  const preload = join(dir, 'node22.mjs'), projectDir = join(dir, 'project'), kitPath = join(dir, 'kit.tgz');
  writeFileSync(preload, "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '22.15.0' } });\n");
  const bytes = packTarGz([{ path: 'README.md', bytes: 'starter' }]);
  writeFileSync(kitPath, bytes);
  const bootstrap = join(root, 'scripts/tendriller-bootstrap.mjs');
  let failure: Thrown | undefined;
  try {
    execFileSync(process.execPath, ['--import', preload, bootstrap, '--archive-file', kitPath, '--expected-sha256', sha256(bytes), '--project', projectDir], { encoding: 'utf8', stdio: 'pipe' });
  } catch (error) {
    failure = error as Thrown;
  }
  assert.equal(failure?.status, 2, 'exit 2: a capability is missing and another route is viable');
  const out = JSON.parse(failure?.stdout ?? '{}') as { error: { code: string; message: string; viableRoutes: string[] } };
  assert.equal(out.error.code, 'node_unsupported');
  assert.match(out.error.message, /Node 24 or newer; this is Node 22\.15\.0/);
  assert.ok(out.error.viableRoutes.includes('standalone-tendril-binary'));
  assert.equal(existsSync(projectDir), false, 'nothing was extracted');
});

test('the SQLite owner fence admits one holder', async t => {
  const dir = tempDir(t, 'tendriller-ipc-');
  // The owner fence is a kernel-released SQLite lock: a second holder is refused, never reclaimed by guesswork.
  const stateDir = join(dir, 'fenced');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const fence = openExclusiveSqliteFence(join(stateDir, 'owner.sqlite'));
  try { assert.throws(() => openExclusiveSqliteFence(join(stateDir, 'owner.sqlite')), { code: 'OWNER_BUSY' }); }
  finally { fence.close(); }
});

test('connectOrStartNativeSession supports bounded zero-IPC mode and concurrent shared startup convergence over loopback TCP', async t => {
  const dir = tempDir(t, 'tendriller-cos-');
  // The page's log, and one identity every owner of this profile reopens (a fresh device store each)
  const log = await import('@chronolog/peer-session/log-service');
  const { pageOwnerExtensions } = await import('../../session/log-admission.ts');
  const { connectPageOwner } = await import('../../session/native.ts');
  const host = new log.LogService({ identity: log.createLogIdentity(), store: new log.MemoryBytesStore() });
  const identity = log.createLogIdentity();
  const genesis = await log.createLog(host, { creator: identity, domains: [{ domain: 'values', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['values'] }] });
  const setupStore = new log.MemoryBytesStore();
  const cas = new log.ContentAddressedStore({ store: setupStore });
  const { QuickJsSandbox } = await import('@chronolog/peer-session/kernel');
  const setup = new log.LogSession({ logId: genesis.logId, identity, host, domains: genesis.domains, modules: { cas, sandbox: new QuickJsSandbox() } });
  await setup.bootFromHost();
  const module = `cas:sha256-${await cas.put(new TextEncoder().encode(VALUE_REDUCER), [], 'public')}`;
  assert.equal((await setup.bindTopic({ domain: 'values', topic: 'values', module, initialState: [] })).ok, true);
  const appId = genesis.logId;
  let opened = 0;
  type OpenOwnerFn = Parameters<typeof connectOrStartNativeSession>[0]['openOwner'];
  const openOwner: OpenOwnerFn = async () => {
    opened++;
    const app = await log.LogApplicationSession.open({ genesis, identity, host, store: new log.MemoryBytesStore(), syncIntervalMs: 0 });
    await app.sync();
    const extensions = pageOwnerExtensions(app, { definition });
    const { pageSession } = await import('../../session/page-session.ts');
    return {
      session: pageSession(app, { definition }),
      attach: (port: Parameters<typeof log.serveLogApplication>[1]) => log.serveLogApplication(app, port, { access: 'admin', extensions }),
      close: () => app.close(),
    } as unknown as Awaited<ReturnType<OpenOwnerFn>>;
  };
  const connect = connectPageOwner;
  // 1. Bounded zero-IPC mode
  const boundedDir = join(dir, 'bounded');
  const bounded = await connectOrStartNativeSession({
    directory: boundedDir, profileId: 'p1', openOwner, connect,
    applicationId: appId, bounded: true,
  });
  assert.equal(bounded.mode, 'bounded');
  assert.equal(existsSync(join(boundedDir, 'endpoint.json')), false);
  await bounded.close();

  // 2. Concurrent shared callers over loopback-tcp with verbatim operationId preservation
  const sharedDir = join(dir, 'shared');
  const [first, second] = await Promise.all([
    connectOrStartNativeSession({
      directory: sharedDir, profileId: 'p1', openOwner, connect,
      applicationId: appId, preferredTransport: 'loopback-tcp',
    }),
    connectOrStartNativeSession({
      directory: sharedDir, profileId: 'p1', openOwner, connect,
      applicationId: appId, preferredTransport: 'loopback-tcp',
    }),
  ]);
  assert.equal([first.startedSupervisor, second.startedSupervisor].filter(Boolean).length, 1);
  assert.equal(first.session.identity.publicKey, second.session.identity.publicKey);
  // The owner serves a definition, so its session is the bound one of `connectPageOwner`'s two
  const commands = first.session as typeof first.session & Pick<BoundApplicationSession, 'command'>;
  const operation = await commands.command('add', { a: 42 }, { operationId: 'my-verbatim-op-42' });
  assert.equal(operation.stored, true);
  assert.equal((await operation.materialized()).outcome, 'accepted');
  assert.equal((await operation.inspect()).operationId, 'my-verbatim-op-42');
  assert.equal((await (second.session as unknown as Pick<BoundApplicationSession, 'query'>).query('list', null) as { value: { count: number } }).value.count, 1);
  assert.equal(opened, 2, 'one explicit bounded owner plus exactly one shared retained owner');
  const owner = first.startedSupervisor ? first : second;
  const peer = first.startedSupervisor ? second : first;
  await peer.detach();
  await owner.close();
});

test('source handoff blocks secrets and excludes device state', async t => {
  const dir = tempDir(t, 'tendriller-handoff-');
  const proj = join(dir, 'app');
  mkdirSync(join(proj, '.tendriller'), { recursive: true });
  writeFileSync(join(proj, 'index.html'), '<h1>Hi</h1>');
  writeFileSync(join(proj, '.tendriller/device.sqlite'), 'private-bytes');
  const handoff = exportSourceHandoff(proj, join(dir, 'handoff.tgz'));
  assert.deepEqual(listTarGz(readFileSync(handoff.output)), ['handoff-manifest.json', 'index.html']);

  // Secret detection blocks accidental token leakage
  writeFileSync(join(proj, 'leak.mjs'), `export const k = 'td_a_${'f'.repeat(64)}';`);
  assert.throws(() => exportSourceHandoff(proj, join(dir, 'leak.tgz')), { code: 'handoff_secret_detected' });
});

test('local Stdio MCP batch acknowledges locally stored operations without conflating them with materialization', { timeout: 30_000 }, async t => {
  const host = pageLogHost();
  t.after(() => host.close());
  const session = pageClient(await host.open({ definition, ...reducerOpts }), definition);
  const pages = {
    list: async () => [{ slug: 'notes', id: 'notes' }],
    open: async (page: string) => { assert.equal(page, 'notes'); return { session, detach: async () => {} }; },
  };
  const init = carrying(present(await handleStdioMcpMessage(pages, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })), 'result');
  assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, 'tendriller-local-stdio');
  const batch = carrying(present(await handleStdioMcpMessage(pages, {
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: {
      name: 'call_application_commands_batch',
      arguments: {
        page: 'notes',
        commands: [
          { command: 'add', input: { a: 1 }, operationId: 'stdio-1' },
          { command: 'add', input: { a: 2 }, operationId: 'stdio-2' },
        ],
      },
    },
  })), 'result');
  const batchResults = (batch.result as { structuredContent: { results: Array<{ stored: boolean; finalized: boolean }> } }).structuredContent.results;
  assert.equal(batchResults.length, 2);
  for (const result of batchResults) {
    assert.equal(result.stored, true);
    assert.equal(result.finalized, false);
  }
  for (const id of ['stdio-1', 'stdio-2']) assert.equal((await (await session.operations.get(id)).materialized()).outcome, 'accepted');
  assert.equal((await session.query('list', null)).value.count, 2);
});

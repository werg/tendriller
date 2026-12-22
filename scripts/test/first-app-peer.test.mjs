import assert from 'node:assert/strict';
import test from 'node:test';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { closeSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { QUALIFICATION_SOCKET_ENV, connectQualificationPeer, qualificationPageSource } from '../first-app-peer.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';

const browser = 'a'.repeat(3904);
const native = browser.slice(0, -2) + 'bb';
const APPLICATION = 'f'.repeat(64);

// The qualification page module is imported the way `tendril agent run` imports a page module. Its
// shared modules are stubs of the CURRENT public surface: openNativePage returns the workspace owner
// (the page log session with identity.publicKey, status/onStatus, query, command/materialized,
// history). Cleanup order is recorded so close semantics are observed.
const files = {
  'node_modules/@tendriller/kit/package.json': JSON.stringify({
    name: '@tendriller/kit',
    type: 'module',
    exports: {
      './native-page': './native-page.mjs',
      './media/*': './media/*.mjs',
      './helpers/*': './helpers/*.mjs',
    },
  }),
  'node_modules/@tendriller/kit/native-page.mjs': `export async function openNativePage(context) {
  const calls = globalThis.__qualificationCalls, status = { canAuthor: true, phase: 'ready', database: 'ready', online: true, pendingOperations: 0, lastSyncAtMs: 1000, syncError: null };
  if (globalThis.__qualificationFailOpen) throw Error('open failed');
  const signal = new AbortController().signal;
  const operation = (operationId, input) => ({ id: 'p'.repeat(64), operationId,
    materialized: async () => ({ outcome: 'accepted', operationId, text: input.text }),
    retained: async () => { throw Error('Local commands must not wait for peer retention'); },
    finalized: async () => { throw Error('Local commands must not wait for finality'); } });
  const session = { applicationId: ${JSON.stringify(APPLICATION)}, identity: { publicKey: ${JSON.stringify(native)} }, signal, get status() { return status; },
    onStatus(listener) { listener(status); return () => {}; },
    query: async (name, input) => ({ applicationId: ${JSON.stringify(APPLICATION)}, revision: { digest: 'd', view: 'local' }, value: [{ text: 'retained' }, name, input] }),
    // The log's settled history: another device's write as this device holds it
    history: ({ cursor } = {}) => cursor ? { commands: [{ factId: 'f'.repeat(64), authorHex: ${JSON.stringify(browser)} }], next: 'c2', more: false }
      : { commands: [], next: 'c1', more: true },
    command: async (name, input, options) => { globalThis.__qualificationCommands.push({ name, input, options }); return operation(options.operationId, input); },
    close: async () => { throw Error('The page owner closes the session, never the qualification page directly'); } };
  return { session, async close() { calls.push('owner'); } };
}`,
  'node_modules/@tendriller/kit/media/inference-service.mjs': `export function servePeerInference({ allowedDevices, maxRequests }) {
  return { snapshot: () => ({ admitted: 0, allowedDevices, maxRequests }), async close() { globalThis.__qualificationCalls.push('inference'); } };
}`,
  'node_modules/@tendriller/kit/helpers/signal-request.mjs': `export function serveSignalRequests(_session, { signal }) {
  return new Promise(resolve => signal.addEventListener('abort', () => { globalThis.__qualificationCalls.push('requests'); resolve(); }, { once: true }));
}
`,
  'pages/notes/domain.mjs': 'export const definition = { name: "fixture" };',
};

async function fixture(t, { sources = [], failOpen = false, networkQualification = false } = {}) {
  const directory = ownedTempDir('qualification-page-');
  const privateSockets = ownedTempDir('qsock-');
  // Unix socket paths are limited to ~107 bytes and a scratch TMPDIR can exceed that. Address the same private
  // directory through its open descriptor (Linux), which keeps the filesystem permissions and stays short.
  const directoryFd = process.platform === 'linux' ? openSync(privateSockets, 'r') : null;
  const sockets = directoryFd === null ? privateSockets : `/proc/self/fd/${directoryFd}`;
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), text);
  }
  const source = qualificationPageSource({ evidenceBase64: 'AA==', networkQualification, qualificationSources: sources });
  await writeFile(join(directory, 'pages/notes/agent.mjs'), source);
  const calls = globalThis.__qualificationCalls = [];
  globalThis.__qualificationCommands = [];
  globalThis.__qualificationFailOpen = failOpen;
  const previous = process.env[QUALIFICATION_SOCKET_ENV];
  process.env[QUALIFICATION_SOCKET_ENV] = sockets;
  t.after(async () => {
    if (previous === undefined) delete process.env[QUALIFICATION_SOCKET_ENV]; else process.env[QUALIFICATION_SOCKET_ENV] = previous;
    delete globalThis.__qualificationFailOpen; delete globalThis.__qualificationCommands;
    if (directoryFd !== null) closeSync(directoryFd);
    await rm(directory, { recursive: true, force: true }); await rm(privateSockets, { recursive: true, force: true });
  });
  const module = await import(pathToFileURL(join(directory, 'pages/notes/agent.mjs')).href + `?${Math.random()}`);
  const context = { report() {}, page: { slug: 'notes' }, host: {}, readPrivate: async () => ({}), openDevice: async () => { throw Error('The page module must not open a device itself'); } };
  return { module, context, calls, source, socket: join(sockets, 'notes.sock') };
}

test('the qualification page serves evidence actions over its private socket inside the agent program', async t => {
  const f = await fixture(t);
  const owner = await f.module.openPage(f.context);
  t.after(() => owner.close());
  const peer = connectQualificationPeer(f.socket);
  assert.deepEqual(await peer.request('self'), { publicKey: native });
  assert.deepEqual((await peer.request('query')).value.slice(0, 1), [{ text: 'retained' }]);
  const stored = await peer.request('command', { text: 'fixture', operationId: 'op-1' });
  assert.equal(stored.outcome, 'accepted');
  assert.deepEqual(globalThis.__qualificationCommands, [{ name: 'putNote', input: { noteId: 'op-1', text: 'fixture' }, options: { operationId: 'op-1' } }],
    'one direct session.command with the caller operation ID, no basedOn and no second queue');
  assert.deepEqual(await peer.request('configure', { browserDeviceId: browser }), { configured: true });
  assert.deepEqual(await peer.request('configure', { browserDeviceId: browser }), { configured: true }, 'Configuration is idempotent.');
  await assert.rejects(peer.request('configure', { browserDeviceId: native }), /One qualified browser device/);
  // The page's data path is its log service: the agent reports its sync with it
  assert.deepEqual(await peer.request('sync-status'), { online: true, pendingOperations: 0, lastSyncAtMs: 1000, syncError: null });
  assert.equal((await peer.request('sync-wait', { afterMs: 999 })).online, true);
  // Another device's write is found in the settled history, a page at a time
  assert.equal((await peer.request('settled', { factId: 'f'.repeat(64) })).authorHex, browser);
  assert.equal(await peer.request('settled', { factId: 'e'.repeat(64) }), null);
  assert.equal((await peer.request('inference-status')).calls, 0);
  await assert.rejects(peer.request('unknown-action'), /Unknown test action/);
  await owner.close();
  assert.deepEqual(f.calls, ['requests', 'inference', 'owner']);
  await assert.rejects(access(f.socket), { code: 'ENOENT' });
  await owner.close();
  assert.deepEqual(f.calls, ['requests', 'inference', 'owner'], 'Closing twice joins the one cleanup.');
});

test('the qualification page models only the current session API and reports public-key identity', async t => {
  const f = await fixture(t);
  // Removed generation, pairing, recovery and ordering-pause vocabulary must not return.
  assert.doesNotMatch(f.source, /orderingPause|ordering-pause|processPairings|pairing|watchSetup|superviseParticipant|\.applied\(|basedOn|session\.deviceId|connectControlParticipant|createGenerationRegistry/i);
  const owner = await f.module.openPage(f.context);
  t.after(() => owner.close());
  const peer = connectQualificationPeer(f.socket);
  for (const action of ['ordering-pause', 'pairing-process']) await assert.rejects(peer.request(action), /Unknown test action/);
  assert.equal('deviceId' in await peer.request('self'), false);
  await owner.close();
});

test('local readiness and diagnostics use local status only and report the log sync', async t => {
  const f = await fixture(t);
  const owner = await f.module.openPage(f.context);
  t.after(() => owner.close());
  const peer = connectQualificationPeer(f.socket);
  const ready = await peer.request('setup-ready');
  assert.equal(ready.before.ready, true);
  assert.equal(ready.after.ready, true, 'no connected peer or finalizer is needed');
  const diagnostics = await peer.request('diagnostics');
  assert.equal(diagnostics.status.canAuthor, true);
  assert.equal(diagnostics.sync.online, true);
  assert.equal(diagnostics.setupReadiness.ready, true);
  assert.equal(diagnostics.signalRequests.state, 'running');
  await owner.close();
});

test('inference admission is bounded by default and widened only for network qualification', async t => {
  for (const [networkQualification, expected] of [[false, 2], [true, 20]]) {
    const f = await fixture(t, { networkQualification: /** @type {any} */ (networkQualification) });
    const owner = await f.module.openPage(f.context);
    t.after(() => owner.close());
    const peer = connectQualificationPeer(f.socket);
    await peer.request('configure', { browserDeviceId: browser });
    assert.equal((await peer.request('inference-status')).maxRequests, expected);
    await owner.close();
  }
});

test('qualification actions are dispatched by name and closed before the page owner', async t => {
  const source = (async () => ({ actions: { 'fixture-echo': async ({ value }) => ({ value }) },
    async close() { globalThis.__qualificationCalls.push('qualification'); } })).toString();
  const f = await fixture(t, { sources: [source] });
  const owner = await f.module.openPage(f.context);
  t.after(() => owner.close());
  assert.deepEqual(await connectQualificationPeer(f.socket).request('fixture-echo', { value: 7 }), { value: 7 });
  await owner.close();
  assert.deepEqual(f.calls, ['requests', 'qualification', 'owner']);
});

test('a failed open leaves no socket and no half-open owner', async t => {
  const f = await fixture(t, { failOpen: true });
  await assert.rejects(f.module.openPage(f.context), /open failed/);
  assert.deepEqual(f.calls, [], 'nothing was started, so nothing needs closing and the page owner is not closed twice');
  await assert.rejects(access(f.socket), { code: 'ENOENT' });
});

test('the harness request reports a closed participant instead of waiting', async t => {
  const directory = ownedTempDir('qsock-');
  const directoryFd = process.platform === 'linux' ? openSync(directory, 'r') : null;
  t.after(async () => { if (directoryFd !== null) closeSync(directoryFd); await rm(directory, { recursive: true, force: true }); });
  const alias = directoryFd === null ? directory : `/proc/self/fd/${directoryFd}`;
  await assert.rejects(connectQualificationPeer(join(alias, 'missing.sock')).request('self', {}, 500), { code: 'ENOENT' });
});

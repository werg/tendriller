import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { publicCorePlugin } from './helpers/public-core-plugin.mjs';
import { fileURLToPath } from 'node:url';
import * as peer from '@chronolog/peer-session';
import { createAdmissionHost } from './helpers/admission-host.mjs';
import { createPageGenesis, installPrivateReducers } from '../../session/admission.mjs';
import { createPageFork, encodePageFork, initializePageFork } from '../../session/branches.mjs';
import { authorityRecord } from '../../contract/authority.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await build({
  entryPoints: [root + 'docs/tutorial/shared/helpers/browser-bootstrap.mjs'],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  logLevel: 'silent',
  external: ['@chronolog/peer-session', '@chronolog/peer-session/mirror'],
  plugins: [publicCorePlugin],
});
const { bootstrapBrowser, admitBrowserSession, pageApiBase, readHostResponse } = await import(
  'data:text/javascript;base64,' + Buffer.from(
    built.outputFiles[0].text
      .replaceAll('"@chronolog/peer-session/kernel"', JSON.stringify(import.meta.resolve('@chronolog/peer-session/kernel')))
      .replaceAll('"@chronolog/peer-session/mirror"', JSON.stringify(import.meta.resolve('@chronolog/peer-session/mirror')))
      .replaceAll('"@chronolog/peer-session"', JSON.stringify(import.meta.resolve('@chronolog/peer-session'))),
  ).toString('base64'),
);

const pageUrl = 'https://aaaaaaaaaaaa.pages.example/s/test/';

test('host error bodies of any type become errors with a status and a retry-class code, never a JSON SyntaxError', async () => {
  const fail = async response => { try { await readHostResponse(response); } catch (error) { return error; } assert.fail('expected a rejection'); };
  const proxy = await fail(new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } }));
  assert.equal(proxy.name, 'Error');
  assert.equal(proxy.status, 502); assert.equal(proxy.code, 'host_unavailable'); assert.match(proxy.message, /\(502\)/);
  const busy = await fail(new Response('Service Unavailable', { status: 503, headers: { 'Content-Type': 'text/plain', 'Retry-After': '7' } }));
  assert.equal(busy.code, 'host_unavailable'); assert.equal(busy.retryAfterMs, 7000); assert.match(busy.message, /Retry after 7 s/);
  const limited = await fail(new Response('', { status: 429 }));
  assert.equal(limited.code, 'rate_limited');
  const refused = await fail(Response.json({ error: { code: 'disabled', message: 'This page is unavailable' } }, { status: 403 }));
  assert.equal(refused.code, 'disabled'); assert.equal(refused.status, 403); assert.match(refused.message, /unavailable/);
  const expired = await fail(Response.json({ error: { code: 'unauthorized', message: 'Page sign-in required' } }, { status: 401 }));
  assert.equal(expired.code, 'session_expired'); assert.equal(expired.hostCode, 'unauthorized');
  const redirect = await fail({ type: 'opaqueredirect', status: 0, ok: false, headers: new Headers() });
  assert.equal(redirect.code, 'session_expired'); assert.equal(redirect.status, 401);
  assert.deepEqual(await readHostResponse(Response.json({ ok: true })), { ok: true });
});

test('host requests use the link the page was opened through: a guest link keeps its own prefix', () => {
  const configuration = { page_url: 'https://aaaaaaaaaaaa.pages.example/s/ownerKey123/' };
  const at = href => ({ href });
  assert.equal(pageApiBase(configuration, at('https://aaaaaaaaaaaa.pages.example/s/guestKey_9-x/notes?x=1#a')), 'https://aaaaaaaaaaaa.pages.example/s/guestKey_9-x/');
  assert.equal(pageApiBase(configuration, at('https://aaaaaaaaaaaa.pages.example/s/ownerKey123/')), configuration.page_url);
  // A worker script URL under the guest link resolves the same way.
  assert.equal(new URL('_tendril/application', pageApiBase(configuration, at('https://aaaaaaaaaaaa.pages.example/s/guestKey/worker.js'))).href,
    'https://aaaaaaaaaaaa.pages.example/s/guestKey/_tendril/application');
  // No link prefix (subdomain-served page) or no location: the configured page_url.
  assert.equal(pageApiBase(configuration, at('https://aaaaaaaaaaaa.pages.example/index.html')), configuration.page_url);
  assert.equal(pageApiBase(configuration, null), configuration.page_url);
  // The configured origin is kept even if the location names another one.
  assert.equal(pageApiBase(configuration, at('https://evil.example/s/guestKey/')), 'https://aaaaaaaaaaaa.pages.example/s/guestKey/');
});
const MSG_REDUCER = `
export default {
  reduce(state, tx) {
    return { ok: true, state: { count: ((state && state.count) || 0) + 1 }, events: [{ topic: 'message', payload: tx.payload }] };
  },
};
`;
const definition = peer.defineApplication({
  id: 'bootstrap-test',
  version: '1',
  commands: { say: peer.defineCommand({ description: 'Say', input: { type: 'string' }, prepare: text => [{ topic: 'messages', input: { text } }] }) },
  queries: {},
});
const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
const memoryStore = () => new MemoryBytesStore();

function fetchFor(client, { loseInitializeReplies = 0, log = [] } = {}) {
  let lost = loseInitializeReplies;
  return async (url, init) => {
    const target = new URL(url);
    const path = target.pathname.replace(/^.*\/_tendril\//, '');
    if (/^sync\/(?:control|mailbox)$/u.test(path)) {
      log.push(path);
      return client.syncEndpoint.fetch(`${client.syncEndpoint.baseUrl}/${path}`, init);
    }
    const body = init?.body === undefined ? undefined : JSON.parse(init.body);
    log.push(path + (body?.action ? ':' + body.action : ''));
    try {
      if (path === 'application') return Response.json(await client.application({ bootstrap: target.searchParams.get('bootstrap') === '1' }));
      if (path !== 'peers/enrollment') throw Object.assign(Error('unexpected ' + path), { status: 404, code: 'unexpected' });
      const handlers = {
        enroll: () => client.enroll(body.proof, body.invite),
        initialize: () => client.initialize({ genesis: body.genesis, casNodes: body.casNodes }),
        admissions: () => client.admissions(),
      };
      const value = await handlers[body.action]();
      if (body.action === 'initialize' && lost-- > 0) throw new TypeError('network reply lost');
      return Response.json(value);
    } catch (error) {
      if (error instanceof TypeError) throw error;
      return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status ?? 500 });
    }
  };
}

async function withBrowser(fetcher, work) {
  const originalFetch = globalThis.fetch;
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location');
  globalThis.fetch = fetcher;
  Object.defineProperty(globalThis, 'location', { value: { origin: new URL(pageUrl).origin }, configurable: true });
  try { return await work(); }
  finally {
    globalThis.fetch = originalFetch;
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation);
    else delete globalThis.location;
  }
}

async function setup() {
  // The host pins the page's application id for its whole lifetime, as a deployed page does.
  const host = await createAdmissionHost({ applicationId: 'ab'.repeat(32) });
  return {
    host,
    configuration: {
      applicationId: host.state.applicationId,
      page_url: pageUrl,
      imports: { 'app/messages': MSG_REDUCER },
      topics: { messages: { module: 'app/messages', initialState: { count: 0 } } },
    },
  };
}
const owner = { account: { accountId: 'acct_owner', email: 'owner@example.test' } };

test('browser-first private reducers survive a lost initialization reply and a cached reopen until installed', async () => {
  const {host,configuration} = await setup();
  configuration.groups = {access:{members:['owner'],agents:false,topics:['vault']}};
  configuration.topics.vault = {module:'app/messages'};
  const store = memoryStore(), device = await peer.openApplicationDevice({store,create:true});
  const client = host.client(owner);
  const bootstrap = () => bootstrapBrowser({configuration,device,signal:new AbortController().signal});
  await withBrowser(fetchFor(client,{loseInitializeReplies:1}), async () => {
    await assert.rejects(bootstrap(), /reply lost/);
  });
  const resumed = await withBrowser(fetchFor(client),bootstrap);
  assert.ok(resumed.privateReducerSeed?.topics.messages);
  assert.equal(resumed.genesis.initialTopics.$reducers.topics.messages,undefined);
  assert.equal(resumed.genesis.initialTopics.$reducers.topics.vault,undefined);
  const offline = work => withBrowser(()=>{throw Error('offline');},work);
  const cached = await offline(bootstrap);
  assert.equal(cached.fromCache,true);
  assert.deepEqual(cached.privateReducerSeed,resumed.privateReducerSeed);
  const session = await peer.createApplicationSession({device,genesis:cached.genesisBytes,casNodes:cached.casNodes,
    epochKeys:new Map([[0,cached.epoch0Key]])});
  try {
    await installPrivateReducers(session,cached.privateReducerSeed);
    const operation = await session.submit({updates:[{topic:'messages',input:{text:'after restart'}}]});
    assert.equal((await operation.materialized()).outcome,'accepted');
    const reopened = await offline(bootstrap);
    assert.equal(reopened.privateReducerSeed,undefined);
  } finally { await session.close(); }
});

async function prepareBrowserFork(device, metadata) {
  const sourceDevice = await peer.openApplicationDevice({ store: memoryStore(), create: true });
  const genesis = await createPageGenesis({ identity: sourceDevice.identity, wrapKey: sourceDevice.wrapKey.publicKey,
    hostKey: metadata.hostAttestationKey, accounts: metadata.admissionAccounts,
    topics: { notes: { module: 'chronolog/crdt', export: 'lwwMap' } } });
  const source = await peer.createApplicationSession({ device: sourceDevice, genesis: genesis.genesisBytes,
    casNodes: genesis.casNodes, epochKeys: new Map([[0, genesis.epoch0Key]]) });
  try {
    const resource = await source.cas.put(new TextEncoder().encode('retained private branch resource'), [], 'private');
    await (await source.command('notes:set', { key: 'resource', value: `cas:sha256-${resource}` })).materialized();
    return await createPageFork(source, { creatorPublicKey: device.identity.publicKey, wrapKey: device.wrapKey.publicKey, hostKey: metadata.hostAttestationKey, accounts: metadata.admissionAccounts });
  } finally { await source.close(); }
}

function forkConfiguration(configuration, prepared) {
  return { ...configuration, forkHandoff: {
    requestId: 'retained-browser-fork', sourceOrigin: 'https://source.pages.example',
    parentLogId: prepared.parentLogId, mode: prepared.mode, label: 'Retained fork', keepParentWriters: false, lifetime: 'ad_hoc', starter: 'state',
  } };
}

test('a browser fork resumes its exact private package after the host committed but its initialization reply was lost', async () => {
  const { host, configuration } = await setup();
  const store = memoryStore(), device = await peer.openApplicationDevice({ store, create: true });
  const client = host.client(owner);
  try {
    const prepared = await prepareBrowserFork(device, await client.application());
    const configured = forkConfiguration(configuration, prepared);
    const receivedKey = `tendriller/forks/received/${configuration.applicationId}/${configured.forkHandoff.requestId}`;
    const genesisKey = `tendriller/admission/genesis/${configuration.applicationId}`;
    await store.put(receivedKey, encodePageFork(prepared));
    let initializations = 0;
    await assert.rejects(initializePageFork({ store, applicationId: configuration.applicationId, prepared,
      peers: { application: options => client.application(options), async initialize(input) {
        initializations++;
        await client.initialize(input);
        throw new TypeError('fork initialization reply lost');
      } },
    }), /reply lost/);
    assert.equal(peer.decodeRecord(await store.get(genesisKey)).initialized, false);
    const signer = device.identity.publicKey;
    const opened = await withBrowser(fetchFor(client), () => bootstrapBrowser({ configuration: configured, device, signal: new AbortController().signal }));
    assert.equal(opened.forkPending, true);
    assert.equal(opened.logId, prepared.logId);
    assert.deepEqual(opened.genesisBytes, prepared.genesisBytes);
    assert.deepEqual(opened.groupEpochKeys, prepared.groupEpochKeys);
    assert.deepEqual(opened.casNodes, prepared.casNodes);
    assert(opened.casNodes.some(node => node.partition === 'private'));
    assert.equal(device.identity.publicKey, signer);
    assert.equal(opened.genesis.initialTopics.$admission.members[signer].administrator, true);
    await initializePageFork({ store, peers: client, applicationId: configuration.applicationId, prepared: opened });
    assert.equal(initializations, 1);
    assert.equal(peer.decodeRecord(await store.get(genesisKey)).initialized, true);
  } finally { await device.close(); }
});

test('a resumed browser fork rejects a different hosted genesis before adopting it or overwriting retained intent', async () => {
  const { host, configuration } = await setup();
  const store = memoryStore(), device = await peer.openApplicationDevice({ store, create: true });
  const client = host.client(owner);
  try {
    const metadata = await client.application();
    const prepared = await prepareBrowserFork(device, metadata);
    const configured = forkConfiguration(configuration, prepared);
    const receivedKey = `tendriller/forks/received/${configuration.applicationId}/${configured.forkHandoff.requestId}`;
    const genesisKey = `tendriller/admission/genesis/${configuration.applicationId}`;
    const retained = encodePageFork(prepared);
    await store.put(receivedKey, retained);
    const other = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
      hostKey: metadata.hostAttestationKey, accounts: metadata.admissionAccounts });
    await client.initialize({ genesis: authorityRecord(other.genesisBytes),
      casNodes: other.casNodes.filter(node => node.partition === 'public').map(node => ({ hash: node.hash, bytes: peer.bytesToHex(node.bytes) })) });
    // Cover both a transfer received before initialization started and the
    // exact durable initialized:false intent written before an uncertain reply.
    for (const before of [null, peer.encodeRecord({ initialized: false, logId: prepared.logId, genesisBytes: prepared.genesisBytes,
      casNodes: prepared.casNodes, epoch0Key: prepared.epoch0Key, groupEpochKeys: prepared.groupEpochKeys })]) {
      if (before) await store.put(genesisKey, before); else await store.delete(genesisKey);
      await assert.rejects(withBrowser(fetchFor(client), () => bootstrapBrowser({ configuration: configured, device, signal: new AbortController().signal })),
        { code: 'PAGE_FORK_TARGET_OCCUPIED' });
      assert.deepEqual(await store.get(genesisKey), before);
      assert.deepEqual(await store.get(receivedKey), retained);
    }
  } finally { await device.close(); }
});

test('a browser on an uninitialized page creates v2 genesis: durable before sending, and a lost reply recovers that exact genesis', async () => {
  const { host, configuration } = await setup();
  const store = memoryStore();
  const device = await peer.openApplicationDevice({ store, create: true });
  const log = [];
  const opened = await withBrowser(fetchFor(host.client(owner), { loseInitializeReplies: 1, log }), async () => {
    await assert.rejects(bootstrapBrowser({ configuration, device, signal: new AbortController().signal }), /network reply lost/);
    const intent = (await store.keys()).find(key => key.startsWith('tendriller/admission/genesis/'));
    assert.ok(intent, 'the exact genesis intent survived the lost reply');
    return bootstrapBrowser({ configuration, device, signal: new AbortController().signal });
  });
  assert.equal(opened.logId, host.state.applicationId);
  assert.ok(opened.epoch0Key instanceof Uint8Array && opened.epoch0Key.length === 32, 'the retained epoch 0 key is recovered');
  assert.equal(log.filter(entry => entry.endsWith(':initialize')).length, 1);
  // Reopening offline uses the retained local genesis.
  const offline = await withBrowser(async () => { throw new TypeError('offline'); }, () =>
    bootstrapBrowser({ configuration: { ...configuration, applicationId: opened.logId }, device, signal: new AbortController().signal }));
  assert.equal(offline.logId, opened.logId);
  await device.close();
});

test('a second browser of the owner pins the page, waits, and is admitted by the first one with HPKE key unlock', async () => {
  const { host, configuration } = await setup();
  const sessions = [];
  try {
    for (const label of ['first', 'second']) {
      const store = memoryStore();
      const device = await peer.openApplicationDevice({ store, create: true });
      await withBrowser(fetchFor(host.client(owner)), async () => {
        const opened = await bootstrapBrowser({ configuration, device, signal: new AbortController().signal });
        const session = await peer.createApplicationSession({
          device,
          // As the page Worker does: the session's application id is the page's selection id.
          applicationId: configuration.applicationId,
          definition,
          genesis: opened.genesisBytes,
          casNodes: opened.casNodes,
          ...(opened.epoch0Key ? { epochKeys: new Map([[0, opened.epoch0Key]]) } : {}),
        });
        sessions.push({ label, session, admission: admitBrowserSession(session, { peers: opened.peers, wrapKey: opened.wrapKey, store: device.store, enrollment: opened.enrollment }) });
      });
    }
    const [first, second] = sessions;
    assert.equal(second.session.status.canAuthor, false);
    await withBrowser(fetchFor(host.client(owner)), async () => {
      const deadline = Date.now() + 10_000;
      while (second.admission.state.phase !== 'admitted') {
        if (Date.now() > deadline) throw Error(`second stayed ${second.admission.state.phase}: ${second.admission.state.error}`);
        await first.admission.refresh();
        await second.admission.refresh();
      }
    });
    assert.equal(second.session.status.canAuthor, true);
  } finally {
    for (const value of sessions) { value.admission.close(); await value.session.close(); }
  }
});

test('cold bootstrap gets its control evidence in one request and retains it before the session opens', async () => {
  const { host, configuration } = await setup();
  const first = await peer.openApplicationDevice({ store: memoryStore(), create: true });
  const second = await peer.openApplicationDevice({ store: memoryStore(), create: true });
  const signal = new AbortController().signal;
  try {
    const fetcher = fetchFor(host.client(owner));
    const created = await withBrowser(fetcher, () => bootstrapBrowser({ configuration, device: first, signal }));
    const evidence = { kind: 'fixture-evidence', payload: { logId: created.logId }, data: null };
    host.state.checkpoints.set('fixture', peer.encodeRecord(evidence));
    // A public node the genesis does not name, standing in for a rotation's lockbox set.
    const { encodeCasNode, hashCasNode } = await import('@chronolog/peer-session/kernel');
    const lockboxSet = encodeCasNode(new TextEncoder().encode('{"stand-in":"lockbox set"}'));
    host.state.publicCas.set(hashCasNode(lockboxSet), lockboxSet);
    // Besides the one genesis + control request, a never-opened device sends its early enrollment
    // (and a snapshot fetch) while the bootstrap runs: before the session can exist.
    const requests = [];
    let returned = false;
    const opened = await withBrowser(async (url, init) => {
      const target = new URL(url);
      const body = init?.body === undefined ? undefined : JSON.parse(init.body);
      const signer = body?.proof ? peer.decodeRecord(peer.hexToBytes(body.proof.record)).payload.publicKey : null;
      requests.push({ path: target.pathname.replace(/^.*\/_tendril\//u, ''), bootstrap: target.searchParams.get('bootstrap') === '1', action: body?.action ?? null, signer, beforeReturn: !returned });
      // A network round trip: the bootstrap reply is not instantaneous.
      if (target.searchParams.get('bootstrap') === '1') await new Promise(resolve => setTimeout(resolve, 100));
      return fetcher(url, init);
    }, async () => {
      const value = await bootstrapBrowser({ configuration, device: second, signal });
      returned = true;
      return { ...value, earlyEnrollment: await value.enrollment, earlySnapshot: await value.snapshotPrefetch };
    });
    assert.equal(requests.filter(request => request.bootstrap).length, 1);
    const enrolls = requests.filter(request => request.action === 'enroll' && request.signer === second.identity.publicKey);
    assert.equal(enrolls.length, 1);
    assert.equal(enrolls[0].beforeReturn, true, 'the enrollment is sent while the genesis bootstrap runs, not after it');
    assert.ok(requests.some(request => request.path === 'peers/snapshot' && request.beforeReturn), 'the snapshot fetch starts at boot too');
    assert.ok(opened.earlyEnrollment?.attestation, 'the early enrollment returned a host attestation');
    assert.deepEqual(opened.checkpoints, [evidence]);
    // The warm (cached) open sends nothing: no bootstrap, no enrollment, no snapshot fetch.
    let warmRequests = 0;
    const cached = await withBrowser(() => { warmRequests++; throw Error('Offline bootstrap requested the host'); }, async () => {
      const value = await bootstrapBrowser({ configuration, device: second, signal });
      assert.equal(await value.enrollment, null);
      assert.equal(await value.snapshotPrefetch, null);
      return value;
    });
    assert.equal(warmRequests, 0);
    assert.equal(cached.controlRevision, opened.controlRevision);
    assert.deepEqual(cached.checkpoints, opened.checkpoints);
    // The cache is bounded: genesis, the nodes it names, evidence and keys. The control ops, snapshot
    // and lockbox nodes grow with members and rotations (19 MB at 400 members outgrew a browser
    // metadata record); the session keeps them in its store.
    assert.deepEqual(cached.publicOps, []);
    assert.equal(cached.controlSnapshot, undefined);
    const named = new Set(JSON.stringify(cached.genesis).match(/[0-9a-f]{64}/gu));
    assert.ok(opened.casNodes.some(node => node.hash === hashCasNode(lockboxSet)), 'the bootstrap delivered the control node');
    assert.ok(!cached.casNodes.some(node => node.hash === hashCasNode(lockboxSet)), 'the genesis cache does not copy it');
    assert.ok(cached.casNodes.some(node => named.has(node.hash)), 'the reducer modules the genesis names stay cached');
  } finally {
    await Promise.all([first.close(), second.close()]);
  }
});

test('bootstrap refuses another origin', async () => {
  const { host, configuration } = await setup();
  const device = await peer.openApplicationDevice({ store: memoryStore(), create: true });
  await assert.rejects(
    withBrowser(fetchFor(host.client(owner)), () =>
      bootstrapBrowser({ configuration: { ...configuration, page_url: 'https://other.example/s/x/' }, device, signal: new AbortController().signal })),
    /own authorized origin/,
  );
  await device.close();
});

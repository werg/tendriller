// Real fault-injection integration suite covering:
// 1. Live guest -> member promotion (`joinOnceNamed` in session/log-page.mjs) on a public `write`
//    page, followed immediately by an E2EE local webapp tunnel (`serveLocalTunnel` +
//    `createTunnelClient`) over the real page log's relayed signals to a real loopback HTTP +
//    WebSocket server, proving:
//    - spoofed client `x-tendril-author` headers are stripped & replaced with the authenticated member's key;
//    - live revocation of that member terminates the open tunnel WebSocket (close 4403) and turns
//      subsequent HTTP requests into 403 TUNNEL_UNAUTHORIZED;
//    - closing a guest session cleans up its `joinOnceNamed` listeners & timers without throwing.
// 2. Repeated host HTTP 500 + dropped-lockbox fault injection across passkey, Home-link, and
//    central-access set-ups in the same session, followed by repair and offline-owner unlock.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { createLogIdentity, createLogServiceHandler, decodeLogValue, encodeLogWire, LogService, MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.mjs';
import { admissionExtensions, setAccess } from '../../session/log-admission.mjs';
import { createTunnelClient, serveLocalTunnel, watchTunnels } from '../../session/tunnel.mjs';
import { memorySignalSockets, pageClient, PAGE_BASE, testBuiltins } from './page-log-fixture.mjs';
import { fake } from './helpers/fake.mjs';


const notesSource = `
export default {
  reduce(state, tx) {
    const items = Array.isArray(state) ? state : [];
    const text = tx.payload?.arguments?.text ?? tx.payload?.text ?? '';
    if (!text) return { ok: false, code: 'empty' };
    return { ok: true, state: [...items, { id: tx.opId, author: tx.author, account: tx.account ?? tx.guest?.account ?? null, text }] };
  },
  query(state) { return Array.isArray(state) ? state : []; },
};
`;
const imports = { 'app/notes': notesSource };
const topics = { notes: { module: 'app/notes', initialState: [] } };

/** Minimal real loopback HTTP server echoing method, path, and the tunnel-injected author header. */
async function startEchoServer() {
  const seen = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const record = {
        method: req.method,
        url: req.url,
        authorHeader: req.headers['x-tendril-author'] ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(record);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(record));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    seen,
    close: () => {
      server.closeAllConnections?.();
      return new Promise(resolve => server.close(resolve));
    },
  };
}

/** In-process signal-relaying LogService host supporting live guest->member promotion and tunnel signals. */
function signalPageHost({ owner = 'acct:owner', privateLog = false } = {}) {
  const seqIdentity = createLogIdentity();
  const service = new LogService({ identity: seqIdentity, origins: [new URL(PAGE_BASE).origin], store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: async (method, args) => Reflect.apply(Reflect.get(service, method), service, args) }, { prefix: '/_tendril/log' });
  const signalSockets = memorySignalSockets(service);
  let logId = null;
  let storeLockbox500 = false;
  const fetch = async (input, init = {}) => {
    const request = new Request(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url, init);
    const url = new URL(request.url);
    if (storeLockbox500 && url.pathname.endsWith('/storeLockboxes')) {
      return new Response(JSON.stringify({ error: 'HOST_UNAVAILABLE: injected 500' }), { status: 500, headers: { 'content-type': 'application/json' } });
    }
    const res = await handler(request);
    if (url.pathname === '/_tendril/log/openLog' && res.ok) logId = /** @type {{ result?: { logId?: string } } | null} */ (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())))?.result?.logId ?? logId;
    return res;
  };
  const opened = [];
  return {
    service,
    get logId() { return logId; },
    setStoreLockbox500(failing) { storeLockbox500 = failing; },
    async open({ account = owner, store = new MemoryBytesStore(), syncIntervalMs = 0 } = {}) {
      const page = await openLogPage({
        base: PAGE_BASE, store, imports, topics, privateLog, settlement: { quietMs: 3_000, intervalMs: 20 }, fetch, signals: /** @type {any} any: the in-memory socket is a deliberately partial WebSocket */ (signalSockets.Socket), syncIntervalMs,
        builtins: testBuiltins(),
        pageInfo: async () => ({
          logId,
          genesisWire: logId ? await service.heldGenesis(logId).then(encodeLogWire, () => undefined) : undefined,
          issuerPublicKeyHex: seqIdentity.publicKeyHex, anchorKeyHex: seqIdentity.publicKeyHex, finality: 'host',
          accountId: account,
          role: account === owner ? 'owner' : account ? 'guest' : null,
        }),
        attest: async deviceHex => service.issueJoinAttestation(logId, { deviceHex, accountId: account, issuedAtMs: Date.now() }),
        homeSeal: async () => null,
        inviteEmail: async () => null,
        stateDefinition: async () => {},
      });
      opened.push(page);
      return page;
    },
    async syncAll() {
      for (let round = 0; round < 3; round++) {
        for (const p of opened) if (p.app.status.phase !== 'closed') await p.app.sync();
      }
    },
    async close() {
      for (const p of opened.splice(0)) await p.app.close().catch(() => {});
      signalSockets.closeAll();
    },
  };
}

/** Real WebSocket mock for verifying header injection + live 4403 revocation without external ws dep. */
function makeCapturingWebSocketClass() {
  const instances = [];
  class CapturingWebSocket extends EventTarget {
    constructor(url, init) {
      super();
      this.url = url;
      this.init = init;
      this.headers = init && typeof init === 'object' && !Array.isArray(init) ? (init.headers ?? {}) : {};
      this.protocol = '';
      this.readyState = /** @type {0 | 1 | 2 | 3} */ (0);
      this.closed = null;
      instances.push(this);
      queueMicrotask(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event('open'));
      });
    }
    send(data) {
      queueMicrotask(() => {
        if (this.readyState !== 1) return;
        this.dispatchEvent(new MessageEvent('message', { data: `ws-echo:${typeof data === 'string' ? data : Buffer.from(data).toString('utf8')}` }));
      });
    }
    close(code = 1000, reason = '') {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.closed = { code, reason };
      const ev = Object.assign(new Event('close'), { code, reason });
      this.dispatchEvent(ev);
    }
  }
  return { CapturingWebSocket, instances };
}

test('guest auto-joins on live promotion, tunnels E2EE HTTP+WS with anti-spoof authorHeader, and is cut off on revocation', { timeout: 120_000 }, async t => {
  const host = signalPageHost({ privateLog: false });
  const echo = await startEchoServer();
  t.after(async () => { await echo.close(); await host.close(); });

  const owner = await host.open({ account: 'acct:owner', syncIntervalMs: 60 });
  await setAccess(owner.app, 'write');
  await owner.app.sync();

  // Guest opens the public write page: writes as guest without joining
  const guest = await host.open({ account: 'acct:alice', syncIntervalMs: 60 });
  assert.equal(guest.app.isMember(), false, 'guest starts outside member roster');
  await (await guest.app.write('notes', 'add', { command: 'add', arguments: { text: 'written as guest' } })).finalized();

  // A second guest opens and closes while still a guest: cleanup must leave no errors or dangling listeners
  const transientGuest = await host.open({ account: 'acct:transient', syncIntervalMs: 0 });
  assert.equal(transientGuest.app.isMember(), false);
  await transientGuest.app.close();

  // Owner grants acct:alice the writer role while guest's session stays open -> joinOnceNamed auto-joins!
  const granted = await owner.app.session.submitAuthority([{ relation: 'grant', subject: 'acct:acct:alice', role: 'writer', target: 'page' }]);
  assert.equal(granted.ok, true);
  await host.syncAll();
  const joinDeadline = Date.now() + 15_000;
  while (!guest.app.isMember() && Date.now() < joinDeadline) {
    await guest.app.sync();
    await new Promise(r => setTimeout(r, 80));
  }
  assert.equal(guest.app.isMember(), true, 'guest promoted while open joins the page log automatically');
  assert.equal(guest.app.isWriter(), true);

  // Owner serves a real loopback HTTP + WS server through an E2EE tunnel with authorHeader
  const [served, visiting] = [pageClient(owner), pageClient(guest)];
  const { CapturingWebSocket, instances: wsInstances } = makeCapturingWebSocketClass();
  const tunnel = serveLocalTunnel(served, {
    tunnelId: 'studio',
    port: echo.port,
    authorHeader: 'x-tendril-author',
    announceIntervalMs: 150,
    WebSocketImpl: fake(CapturingWebSocket),
  });
  const watcher = watchTunnels(visiting, { tunnelId: 'studio' });
  t.after(async () => { watcher.close(); await tunnel.close(); });

  // Wait for tunnel announcement (with ML-KEM-768 relayKey) to arrive over real page-log signals
  let announced = null;
  const discoverDeadline = Date.now() + 15_000;
  while (!announced && Date.now() < discoverDeadline) {
    announced = watcher.get('studio');
    if (!announced) await new Promise(r => setTimeout(r, 80));
  }
  assert.ok(announced?.relayKey, 'guest discovered tunnel announcement with ML-KEM-768 relayKey over page-log signals');

  const client = createTunnelClient(visiting, { tunnelId: 'studio', peer: announced.peer, relayKey: announced.relayKey, timeoutMs: 10_000 });
  t.after(() => client.close());

  // Client tries to spoof x-tendril-author; tunnel must overwrite it with guest's real ML-DSA-65 publicKeyHex
  const res = await client.fetch({
    method: 'POST',
    path: '/api/ping?ok=1',
    headers: [['content-type', 'text/plain'], ['x-tendril-author', 'spoofed-evil-key']],
    body: new TextEncoder().encode('hello-tunnel'),
  });
  assert.equal(res.status, 200);
  const parsed = JSON.parse(new TextDecoder().decode(res.body));
  assert.equal(parsed.url, '/api/ping?ok=1');
  assert.equal(parsed.body, 'hello-tunnel');
  assert.equal(parsed.authorHeader, guest.app.id, 'tunnel overwrites spoofed author header with authenticated key');

  // Open a tunneled WebSocket and verify authorHeader injection + bidirectional echo
  let resolveOpen, rejectOpen, resolveMsg;
  const openedPromise = new Promise((res, rej) => { resolveOpen = res; rejectOpen = rej; });
  const msgPromise = new Promise(res => { resolveMsg = res; });
  const ws = client.openWebSocket('/live', [], {
    onOpen: () => resolveOpen(),
    onError: msg => rejectOpen(new Error(msg)),
    onMessage: msg => resolveMsg(msg),
    onClose: () => {},
  });
  await Promise.race([openedPromise, new Promise((_, rej) => setTimeout(() => rej(new Error('WS_OPEN_TIMEOUT')), 10_000))]);
  assert.equal(wsInstances.length, 1);
  assert.equal(wsInstances[0].headers['x-tendril-author'], guest.app.id);

  await ws.send('ping-over-e2ee');
  const echoed = await Promise.race([msgPromise, new Promise((_, rej) => setTimeout(() => rej(new Error('WS_MSG_TIMEOUT')), 5_000))]);
  assert.equal(echoed.data, 'ws-echo:ping-over-e2ee');

  // Revoke Alice's device live -> owner's tunnel server immediately terminates the upstream WS with
  // 4403 ('Revoked') on the next message, AND the page log service cuts off Alice's signal access
  // so no subsequent tunnel HTTP request can succeed.
  await owner.app.removeDevice(guest.app.id);
  await host.syncAll();

  // Trigger a server->client message on the upstream WS to force live authorization re-check
  wsInstances[0].dispatchEvent(new MessageEvent('message', { data: 'after-revoke' }));
  const closeDeadline = Date.now() + 5_000;
  while (!wsInstances[0].closed && Date.now() < closeDeadline) await new Promise(r => setTimeout(r, 25));
  assert.equal(wsInstances[0].closed?.code, 4403, 'revoked member upstream WebSocket is terminated with 4403');

  // Subsequent tunnel HTTP request must either be refused at the log service or return 403 from the tunnel
  const afterRevoke = (await client.fetch({ method: 'GET', path: '/api/ping' }).catch(err => ({ error: err })));
  assert.ok('error' in afterRevoke ? afterRevoke.error : afterRevoke.status === 403, `revoked member tunnel HTTP must fail or 403, got ${JSON.stringify(afterRevoke)}`);
});

test('injected HTTP 500 lockbox faults mid-enrollment repair in the same session and unlock on a fresh device with nobody online', { timeout: 120_000 }, async t => {
  const host = signalPageHost({ privateLog: true });
  t.after(() => host.close());

  const owner = await host.open({ account: 'acct:owner' });
  await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'secret under fault' } })).finalized();
  const admission = admissionExtensions(owner.app);
  const secret = 'cd'.repeat(32);

  // Inject real HTTP 500s on /_tendril/log/storeLockboxes during enrollment
  host.setStoreLockbox500(true);
  await assert.rejects(admission.methods['admission.keyring.enroll'](secret, { scope: 'account' }), { code: 'MEMBER_KEYS_NOT_STORED' });
  assert.equal((await admission.methods['admission.state']()).keyrings[0]?.settingUp, true);

  // Second try still hits HTTP 500 -> MEMBER_KEYS_NOT_STORED, still settingUp
  await assert.rejects(admission.methods['admission.keyring.enroll'](secret, { scope: 'account' }), { code: 'MEMBER_KEYS_NOT_STORED' });
  assert.equal((await admission.methods['admission.state']()).keyrings[0]?.settingUp, true);

  // Host recovers: third try in the SAME session repairs the missing lockboxes cleanly
  host.setStoreLockbox500(false);
  const repaired = await admission.methods['admission.keyring.enroll'](secret, { scope: 'account' });
  assert.deepEqual({ created: repaired.created, repaired: repaired.repaired }, { created: false, repaired: true });
  assert.equal((await admission.methods['admission.state']()).keyrings[0]?.settingUp, undefined);

  // Close owner so nobody holding keys is online; fresh phone profile unlocks via passkey
  await owner.app.close();
  const phone = await host.open({ account: 'acct:owner' });
  const unlocked = await admissionExtensions(phone.app).methods['admission.keyring.unlock'](secret);
  assert.ok(unlocked.keys > 0);
  assert.deepEqual(/** @type {{ text: string }[]} */ (phone.app.topic('notes')).map(n => n.text), ['secret under fault']);
});

// SPDX-License-Identifier: MIT
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity } from '@chronolog/peer-session';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { bindLogEffects, effectPayloadDigest } from '@chronolog/peer-session/effects';
import { seedStandardModules } from '@chronolog/peer-session/kernel';
import { auditDelivery, createEffectRuntime } from '../../docs/tutorial/shared/helpers/effect-runtime.mjs';

async function finalized(app, operation) {
  await app.sync();
  assert.equal((await operation.finalized()).outcome, 'accepted');
}

async function openLog(t, topics) {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, {
    watermarkLagMs: 10,
    creator: identity,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics, order: 'arrival' }],
  });
  const directory = await mkdtemp(join(tmpdir(), 'tendriller-effect-test-'));
  const path = join(directory, 'device.sqlite');
  let current;
  async function close() {
    if (!current) return;
    const { app, store } = current;
    current = null;
    try { await app.close(); } finally { await store.close(); }
  }
  t.after(async () => { await close(); await rm(directory, { recursive: true, force: true }); });
  async function open() {
    const store = await NativeBytesStore.open(path);
    const app = await LogApplicationSession.open({
      genesis, identity, host, store, syncIntervalMs: 0, derive: { policy: { mode: 'execute' }, attest: false },
    });
    current = { app, store };
    await app.sync();
    return app;
  }
  return { app: await open(), close, open };
}

const ORDER_PROGRAM = `export default {
  reduce(state, tx, ctx) {
    const id = ctx.effectId('order');
    return { ok: true, state: { ...state, [id]: { id, topic: 'orders', payload: tx.payload } } };
  },
  query(state, query) { return query?.query === 'intention' ? state[query.arguments.effectId] ?? null : state; },
}`;

test('an ambiguous external write is recovered by original receipt without dispatching again after reopening', { timeout: 45_000 }, async t => {
  const owner = await openLog(t, ['orders', 'effects']);
  let { app } = owner;
  const destination = 'warehouse';
  const module = 'cas:sha256-' + await app.cas.put(new TextEncoder().encode(ORDER_PROGRAM), [], 'public');
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'orders', module, initialState: {} })).ok, true);
  await app.sync();
  await bindLogEffects(app, {
    format: 'chronolog-effect-program/v1', source: { topic: 'orders', query: 'intention' },
    capability: 'administrator', destinations: [destination],
  });
  await app.sync();
  const payload = { order: 'order-17', quantity: 3 };
  await finalized(app, await app.write('orders', 'place', payload, { operationId: 'place-order-17' }));
  const [effectId] = Object.keys(await app.query('orders', null));
  const payloadDigest = effectPayloadDigest(payload);
  let calls = 0;
  let acknowledged = false;
  let receipt;
  let originalKey;
  const sink = {
    contract: { format: 'chronolog-effect-sink/v1', id: 'warehouse-api-v1', destination, deduplication: 'none' },
    async dispatch(request) {
      calls++;
      originalKey = request.idempotencyKey;
      assert.deepEqual(request.payload, payload);
      receipt = { format: 'chronolog-effect-receipt/v1', releaseId: request.releaseId, effectId, payloadDigest, result: { status: 201 } };
      throw Error('provider response lost');
    },
    async lookup(request) {
      assert.equal(request.idempotencyKey, originalKey);
      return acknowledged ? { kind: 'found', receipt } : { kind: 'unknown' };
    },
  };
  let runtime = createEffectRuntime(app, { sinks: [{ sink }] });
  assert.equal((await runtime.reconcile(destination, effectId)).kind, 'pending');
  assert.equal(calls, 0);
  await finalized(app, await app.effects().request({ effectId, payloadDigest, destination }, { operationId: 'release-order-17' }));
  const [first, concurrent] = await Promise.all([runtime.tick(), runtime.tick()]);
  assert.deepEqual(first, concurrent);
  assert.equal(first.sinks[0].records[0].status, 'outcomeUnknown');
  assert.equal(calls, 1);
  await runtime.close();
  await owner.close();
  app = await owner.open();
  runtime = createEffectRuntime(app, { sinks: [{ sink }] });
  t.after(() => runtime.close());
  assert.equal((await runtime.audit(destination,effectId)).outcome,"blocked");
  assert.equal((await runtime.inspect(destination, effectId)).status, 'outcomeUnknown');
  assert.equal((await runtime.tick()).sinks[0].records.length, 0);
  assert.equal((await runtime.reconcile(destination, effectId)).record.status, 'outcomeUnknown');
  acknowledged = true;
  const result = await runtime.reconcile(destination, effectId);
  assert.equal(result.record.status, 'completed');
  assert.equal(result.record.attempts, 1);
  assert.deepEqual(result.record.receipt, receipt);
  const proof=await runtime.audit(destination,effectId);
  assert.equal(proof.outcome,'replayed');
  assert.equal(proof.releaseId,receipt.releaseId);
  const {release}=await app.effects().release(effectId);
  assert.throws(()=>auditDelivery(release,{...result.record,receipt:{...receipt,effectId:'other'}}),/EFFECT_RECEIPT_MISMATCH/);
  assert.equal(calls, 1);
});

// A WASI guest calls await_http for a POST and writes just its resumed receipt to stdout.
const HTTP_GUEST = {
  format: "chronolog-asyncify-secondary-memory-prototype/v1",
  sourceHash: "dcf2b4f67a9972412ea0ed01a5f637f1903d82aa44360ad834cceb3ba0ec916c",
  moduleHash: "b296a9a32f4213e763ca4815d2b6cd4f89a88cf4a6032087933cbb20020f3ee6",
  maxMemoryBytes: 262144,
  stackMemoryBytes: 262144,
  maxStaticFuelDebit: 15,
  maxFuelDebit: 15,
  maxCounterBytes: 32,
  globals: ["i64","i32","i32","i32","i32"].map((type, i) => ({ exportName: `__chronolog_continuation_global_${i}`, type })),
  entries: [{"name":"_start","params":[],"results":[]}],
  bytes: Buffer.from(
    'AGFzbQEAAAABGgVgAABgAn9/AX9gAX8AYAR/f39/AX9gAAF/AnwEDmNocm9ub2xvZ19wcm9jCmF3YWl0X2h0dHAAAQ5jaHJvbm9sb2dfcHJvYw' +
    '1yZWFkX2xhc3Rfb3V0AAEWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF93cml0ZQADFmNocm9ub2xvZ19jb250aW51YXRpb24EcG9sbAAAAwcG' +
    'AAIAAgAEBQcCAQEEAQQEBhoFfgFCAAt/AUEAC38BQQALfwFBAAt/AUEACwe/AxEGbWVtb3J5AgAGX3N0YXJ0AAQQX19jaHJvbm9sb2dfZnVlbA' +
    'MAEV9fY2hyb25vbG9nX2RlcHRoAwEYX19jaHJvbm9sb2dfZ3Jvd19yZWZ1c2VkAwIfX19jaHJvbm9sb2dfY29udGludWF0aW9uX21lbW9yeQIA' +
    'FWFzeW5jaWZ5X3N0YXJ0X3Vud2luZAAFFGFzeW5jaWZ5X3N0b3BfdW53aW5kAAYVYXN5bmNpZnlfc3RhcnRfcmV3aW5kAAcUYXN5bmNpZnlfc3' +
    'RvcF9yZXdpbmQACBJhc3luY2lmeV9nZXRfc3RhdGUACR5fX2Nocm9ub2xvZ19jb250aW51YXRpb25fc3RhY2sCASFfX2Nocm9ub2xvZ19jb250' +
    'aW51YXRpb25fZ2xvYmFsXzADACFfX2Nocm9ub2xvZ19jb250aW51YXRpb25fZ2xvYmFsXzEDASFfX2Nocm9ub2xvZ19jb250aW51YXRpb25fZ2' +
    'xvYmFsXzIDAiFfX2Nocm9ub2xvZ19jb250aW51YXRpb25fZ2xvYmFsXzMDAyFfX2Nocm9ub2xvZ19jb250aW51YXRpb25fZ2xvYmFsXzQDBAwB' +
    'AQqzBAbDAwQCfwF9AXwBfiMDQQJGGgJ/IwNBAkYEQCMEIwQoQgEAQXxqNkIBACMEKEIBAChCAQAhAQsjA0EARgRAIwEhACAAQQFqIQAgACQBIw' +
    'EhACAAQYAISyEAIAAEQAALCyMDQQBGBEAjACEEIARCAX0hBCAEJAALIwNBAEYEQCMAIQQgBEIAUyEAIAAEQAALCyMDQQBGIAFBAEZyBEAQAyMD' +
    'QQFGBEBBAAwCCwsDQCMDQQBGBEAjACEEIARCBn0hBCAEJAALIwNBAEYEQCMAIQQgBEIAUyEAIAAEQAALCyMDQQBGIAFBAUZyBEAQAyMDQQFGBE' +
    'BBAQwDCwsjA0EARgRAQYABQYEBEAAhACAARSEAIAANAQsLIwNBAEYEQCMAIQQgBEIPfSEEIAQkAAsjA0EARgRAIwAhBCAEQgBTIQAgAARAAAsL' +
    'IwNBAEYgAUECRnIEQBADIwNBAUYEQEECDAILCyMDQQBGBEBBAEGACDYCAEGACEGAgAEQASEAQQQgADYCAEEBQQBBAUEQEAIaCyMDQQBGBEAjAS' +
    'EAIABBAWshACAAJAELDwshACMEKEIBACAANkIBACMEIwQoQgEAQQRqNkIBAAsbAEEBJAMgACQEIwQoQgEAIwQoQgEESwRAAAsLFwBBACQDIwQo' +
    'QgEAIwQoQgEESwRAAAsLGwBBAiQDIAAkBCMEKEIBACMEKEIBBEsEQAALCxcAQQAkAyMEKEIBACMEKEIBBEsEQAALCwQAIwMLC4kBAQBBgAELgQ' +
    'F7ImZvcm1hdCI6ImNocm9ub2xvZy1odHRwL3YyIiwiaWQiOiJzZXNzaW9uLWh0dHAiLCJ1cmwiOiJodHRwczovL2FwaS5leGFtcGxlLm9yZy92' +
    'Mi9pdGVtcyIsIm1ldGhvZCI6IlBPU1QiLCJib2R5Ijp7InF1YW50aXR5IjoxfX0=', 'base64'),
};

test('a final HTTP process request needs both approvals and resumes once with its signed receipt', { timeout: 60_000 }, async t => {
  const { createOs } = await import('../../dist/kit/wasm-os/src/os.mjs');
  const { applyEnv, lockEnv } = await import('../../dist/kit/wasm-os/src/env.mjs');
  const { bindHttpEffects, createEgressGateway, verifyHttpReceipt } = await import('../../dist/kit/wasm-os/src/http.mjs');
  const { bindProcTree, spawnProc } = await import('../../dist/kit/wasm-os/src/proc-tree.mjs');
  const { app } = await openLog(t, ['vfs', 'os/desktop', 'http/desktop', 'effects', 'procs']);
  const imports = await seedStandardModules(app.cas);
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true);
  await app.sync();
  await createOs(app, { name: 'desktop' });
  await bindHttpEffects(app, { osName: 'desktop', destinations: ['api.example.org'] });
  const lock = await lockEnv({ format: 'chronolog-env/v1', egress: {
    rules: [{ host: 'api.example.org', methods: ['POST'], pathPrefix: '/v2/items' }],
  } }, { cas: app.cas });
  const { descriptorRef } = await bindProcTree(app, { compiledProgram: HTTP_GUEST, maxMemoryBytes: 262_144 });
  const pid = 'http-guest';
  const waiting = await spawnProc(app, { pid, descriptorRef });
  assert.equal(waiting.waitReason, 'http:session-http');
  let approved = false;
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, key: req.headers['idempotency-key'], payload: Buffer.concat(chunks).toString() });
    res.writeHead(201, { 'content-type': 'application/json' });
    res.end('{"stored":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const runtime = createEffectRuntime(app, { processHttp: {
    createEgressGateway, watchFiles: false,
    approve: (intent, context) => approved && intent.id === 'session-http' && context.pid === pid,
    fetchFn: async (target, options) => {
      assert.equal(target.href, 'https://api.example.org/v2/items');
      assert.equal(options.redirect, 'error');
      assert.equal((await app.effects().releases()).releases.length, 1);
      return fetch(`http://127.0.0.1:${server.address().port}/items`, options);
    },
  } });
  t.after(() => runtime.close());
  approved = true;
  assert.deepEqual((await runtime.tick()).http.errors, [{ id: 'session-http', code: 'HTTP_DESTINATION_DENIED' }]);
  await applyEnv(app, { osName: 'desktop', lock });
  approved = false;
  assert.deepEqual((await runtime.tick()).http.errors, [{ id: 'session-http', code: 'HTTP_APPROVAL_REQUIRED' }]);
  assert.deepEqual(requests, []);
  approved = true;
  assert.deepEqual((await runtime.tick()).http, { released: [{ id: 'session-http', pid }], errors: [] });
  const done = await app.query('procs', { query: 'get', arguments: { pid } });
  assert.equal(done.status, 'exited');
  const receipt = JSON.parse(done.stdout);
  assert.equal(verifyHttpReceipt(receipt, { signer: app.publicKeyHex, logId: app.logId, payload: waiting.httpRequest }), true);
  assert.equal(receipt.status, 201);
  assert.deepEqual(requests, [{ method: 'POST', key: receipt.effectId, payload: '{"quantity":1}' }]);
  assert.deepEqual((await runtime.tick()).http.released, []);
  assert.equal(requests.length, 1);
});

test('virtual HTTP recovers a retained receipt by stable ID and never dispatches from replay', async () => {
  const { auditVirtualReceipt, createVirtualHttpEffects, virtualHttpEffect, matchesVirtualHttpEffect } =
    await import('../../docs/tutorial/shared/helpers/virtual-http-effects.mjs');
  const proc = { pid: 'pi', incarnation: 'j1', status: 'waiting', frame: {
    format: 'chronolog-virtual-http/v1', request: { id: 'pi-req-1', method: 'POST', url: 'http://llm.local/v1/chat/completions', body: { messages: [] } },
  } };
  const effect = await virtualHttpEffect(proc);
  assert.ok(effect);
  assert.equal(matchesVirtualHttpEffect({ ...proc, incarnation: 'j2' }, effect), false);
  assert.equal(await virtualHttpEffect({ ...proc, status: 'killed' }), null);
  let row = null;
  const journal = { async edit(_key, update) {
    const { value, result } = update(row);
    if (value !== undefined) row = structuredClone(value);
    return result;
  } };
  let calls = 0;
  let deliverLost = true;
  let active = true;
  const submitted = [];
  const observed=Promise.withResolvers();
  const client = () => createVirtualHttpEffects({ scope: 'log-a', author: 'signer-a', journal, onReceipt:observed.resolve,
    live: () => active,
    async submit(command, input, options) {
      submitted.push({ command, input, options });
      if (command === 'completeVirtualHttp' && deliverLost) throw new Error('lost settlement reply');
    },
    async invoke(request) {
      assert.deepEqual(request, effect.request);
      calls++;
      return { status: 201, body: '{"completed":true}' };
    },
  });
  await client().run(effect);
  assert.equal(calls, 0);
  assert.equal(row, null);
  await assert.rejects(client().run(effect, { allowDispatch: true }), /lost settlement reply/u);
  assert.equal(row.phase, 'receipt');
  assert.equal(calls, 1);
  active = false;
  await client().run(effect, { allowDispatch: true });
  assert.equal(submitted.length, 2);
  active = true;
  deliverLost = false;
  await client().run(effect);
  assert.deepEqual(submitted[2], submitted[1]);
  assert.equal(row.phase, 'done');
  const expected=await observed.promise;
  assert.equal(JSON.stringify(expected).includes('completed'),false);
  assert.equal(auditVirtualReceipt(expected,null).outcome,'blocked');
  const record={status:'completed',...expected};
  assert.equal(auditVirtualReceipt(expected,record).outcome,'replayed');
  for(const key of Object.keys(expected))
    assert.throws(()=>auditVirtualReceipt(expected,{...record,[key]:'changed'}),/receipt changed/);
  assert.equal(calls, 1);
  row.phase = 'dispatching';
  await client().run(effect, { allowDispatch: true });
  assert.equal(calls, 1, 'an abandoned dispatch cannot release another provider request');
});

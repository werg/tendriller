import { MLDSA65_SIGNATURE_BYTES } from '@chronolog/authority';
import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { create, inDO, ownerHeaders, req } from './helpers';
import { createVersion, storeContent } from '../src/files';
import { sha256Hex } from '../src/ids';
import { createPageGenesis } from '../../session/admission.mjs';
import { authorityRecord } from '../../contract/authority.mjs';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  bytesToHex, createApplicationSession, createLogGenesis, decodeSignedOperation, encodeSignedOperation, hexToBytes, openApplicationDevice, signOperationCore, verifySignedOperation,
  type ApplicationSession,
} from '@chronolog/peer-session';
import { decodeEncryptedEnvelope, encodeEncryptedEnvelope, encryptedEnvelopeDigest, MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { createPageFork, initializePageFork } from '../../session/branches.mjs';
import type { AuthorityClient, HostApplication } from '../../contract/authority.mjs';
import { createTestPage } from './public-fixture';
import { syncPullAll, syncRequest } from './sync-v3';
import { FORK_INTENT_TTL, FORK_INTENTS_PER_ACCOUNT, handlePageBranches } from '../src/page-branches';

async function json<T>(response: Response): Promise<T> {
  const body = await response.json() as T & { error?: { code?: string; message?: string } };
  if (!response.ok) throw Object.assign(Error(body.error?.message ?? 'host request failed'), { status: response.status, code: body.error?.code });
  return body;
}

it('retains the signed public target through tombstoning and applies revocation only to destination-targeted facts', async () => {
  const page = await createTestPage();
  const { id: pageId } = await json<{ id: string }>(await page.api('GET', ''));
  const owner = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const writer = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createPageGenesis({ identity: owner.identity, wrapKey: owner.wrapKey.publicKey,
    authority: { mode: 'open', openRead: true, openWrite: true }, privateLog: false,
    topics: { notes: { module: 'chronolog/crdt', export: 'lwwMap' } } });
  const session = await createApplicationSession({ device: owner, genesis: created.genesisBytes, casNodes: created.casNodes, wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
  try {
    await json(await page.ownerApi('POST', 'peers/enrollment', { action: 'initialize', genesis: authorityRecord(created.genesisBytes),
      casNodes: created.casNodes.map(node => ({ hash: node.hash, bytes: bytesToHex(node.bytes) })) }));
    expect((await syncRequest(page.ownerSync, 'control', (await session.exportFacts()).publicOps)).rejected).toEqual([]);
    const foreignId = 'ab'.repeat(32);
    const sign = async (logId: string, operationId: string) => encodeSignedOperation(await signOperationCore({
      version: 1, logId: hexToBytes(logId), author: hexToBytes(writer.identity.publicKey), operationId,
      authorTimestampMs: BigInt(Date.now()), nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public',
      updates: [{ topic: 'notes', input: { action: 'set', key: operationId, value: 'retained target' } }],
    }, writer.identity.privateKey));
    const local = await sign(created.logId, 'local-target'), foreign = await sign(foreignId, 'foreign-target');
    const localOp = bytesToHex((await verifySignedOperation(decodeSignedOperation(local))).opId);
    const foreignOp = bytesToHex((await verifySignedOperation(decodeSignedOperation(foreign))).opId);
    expect((await syncRequest(page.ownerSync, 'control', [local, foreign])).rejected).toEqual([]);
    const stored = await inDO(pageId, t => t.db.all<{ op_id: string; log_id: string }>('SELECT op_id, log_id FROM mailbox_ops ORDER BY op_id'));
    expect(stored).toEqual(expect.arrayContaining([{ op_id: localOp, log_id: created.logId }, { op_id: foreignOp, log_id: foreignId }]));
    // Quota eviction keeps the verified identity but discards the signed bytes. Revocation must
    // still know which target was signed and must never try to decode an empty tombstone.
    await inDO(pageId, t => { t.db.run("UPDATE mailbox_ops SET raw = X''"); });
    const block = await session.submit({ visibility: 'public', updates: [{ topic: '$admission', input: {
      action: 'blockAuthor', publicKey: writer.identity.publicKey, reason: 'destination policy changed',
    } }] });
    expect((await block.materialized()).outcome).toBe('accepted');
    const result = await syncRequest(page.ownerSync, 'control', (await session.exportFacts()).publicOps);
    expect(result.status).toBe(200); expect(result.rejected).toEqual([]);
    expect(await inDO(pageId, t => t.db.all<{ op_id: string; log_id: string; bytes: number }>('SELECT op_id, log_id, LENGTH(raw) AS bytes FROM mailbox_ops')))
      .toEqual([{ op_id: foreignOp, log_id: foreignId, bytes: 0 }]);
    const pull = await syncRequest(page.ownerSync, 'control', [], { want: [foreignOp] });
    expect(pull.status).toBe(200); expect(pull.reply!.push).toEqual([]);
    expect((await syncRequest(page.ownerSync, 'control', [foreign])).rejected).toEqual([]);
    expect(await inDO(pageId, t => t.db.one<{ bytes: number }>('SELECT LENGTH(raw) AS bytes FROM mailbox_ops WHERE op_id = ?', foreignOp)?.bytes)).toBe(0);
  } finally { await session.close(); await writer.close(); }
});

it('initializes an open page fork from its signed origin and relays original parent envelopes only with child-key proof', async () => {
  const page = await createTestPage();
  const metadata = await json<HostApplication>(await page.ownerApi('GET', 'application'));
  const owner = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const parentWriter = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const parent = await createLogGenesis({ privateLog: true,
    creator: { publicKey: owner.identity.publicKey, wrapKey: owner.wrapKey.publicKey,
      reader: true, writer: true, administrator: true, publisher: true },
    topics: { notes: { module: 'chronolog/crdt', export: 'lwwMap' } },
  });
  const source = await createApplicationSession({ device: owner, genesis: parent.genesisBytes, casNodes: parent.casNodes,
    epochKeys: new Map([[0, parent.epoch0Key!]]), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
  const peer = await createApplicationSession({ device: parentWriter, genesis: parent.genesisBytes, casNodes: parent.casNodes,
    wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
  let child: ApplicationSession | undefined;
  try {
    await source.rotateEpoch({ newEpochKey: parent.epoch0Key!, authorTimestampMs: 50n });
    await source.admitMember({ publicKey: parentWriter.identity.publicKey, wrapKey: parentWriter.wrapKey.publicKey, reader: true, writer: true, authorTimestampMs: 100n });
    await peer.mergeFacts(await source.exportFacts());
    await (await peer.command('notes:set', { key: 'example', value: 'PRIVATE_PARENT_BRANCH_VALUE' },
      { operationId: 'parent-change', authorTimestampMs: 200n })).materialized();
    await source.mergeFacts(await peer.exportFacts());
    const prepared = await createPageFork(source, { mode: 'open', keepParentWriters: true, label: 'Host branch test',
      hostKey: metadata.hostAttestationKey!, accounts: metadata.admissionAccounts,
      wrapKey: owner.wrapKey.publicKey });
    const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true,
      managedSigner: owner.identity, managedWrapKey: owner.wrapKey });
    child = await createApplicationSession({ device, genesis: prepared.genesisBytes, casNodes: prepared.casNodes,
      epochKeys: new Map([[0, prepared.epoch0Key!]]), wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
    await child.initializeBranchKeys(prepared.groupEpochKeys, { operationId: 'child-key' });
    expect((await child.query('notes')).value).toEqual({ example: 'PRIVATE_PARENT_BRANCH_VALUE' });
    await (await peer.command('notes:set', { key: 'later', value: 'PRIVATE_LATER_PARENT_VALUE' }, { operationId: 'later-parent-change' })).materialized();
    await child.followOperations(await peer.exportBranchOperations());
    expect((await child.query('notes')).value).toEqual({ example: 'PRIVATE_PARENT_BRANCH_VALUE', later: 'PRIVATE_LATER_PARENT_VALUE' });
    expect(child.isWriter(parentWriter.identity.publicKey)).toBe(true);
    expect(child.isReader(parentWriter.identity.publicKey)).toBe(false);
    expect(child.isAdministrator(parentWriter.identity.publicKey)).toBe(false);
    const facts = await child.exportFacts();
    const peers = {
      application: () => page.ownerApi('GET', 'application?bootstrap=1').then(json<HostApplication>),
      initialize: (input: object) => page.ownerApi('POST', 'peers/enrollment', { action: 'initialize', ...input }).then(json<HostApplication>),
    } as unknown as AuthorityClient;
    await initializePageFork({ store: device.store, peers, applicationId: metadata.selection.id, prepared,
      publicOps: facts.publicOps, casNodes: facts.casNodes, wasmModule: quickJsWasm, sqliteWasmModule: sqliteCasWasm });
    const initial = await peers.application();
    expect(initial.control!.publicOps.length).toBeLessThanOrEqual(32);

    const controls = await syncRequest(page.ownerSync, 'control', facts.publicOps);
    expect(controls.status).toBe(200);
    expect(controls.rejected).toEqual([]);
    const inherited = facts.encryptedEnvelopes.filter(bytes => bytesToHex(decodeEncryptedEnvelope(bytes).logId) === parent.logId);
    expect(inherited.length).toBeGreaterThan(0);
    const writerEnvelope = inherited.find(bytes => bytesToHex(decodeEncryptedEnvelope(bytes).author) === parentWriter.identity.publicKey)!;
    expect(writerEnvelope).toBeDefined();
    const parsed = decodeEncryptedEnvelope(writerEnvelope);
    expect(parsed.mailboxTag).toHaveLength(MLDSA65_SIGNATURE_BYTES);
    const { mailboxTag: _tag, ...withoutProof } = parsed;
    const unsigned = encodeEncryptedEnvelope(withoutProof);
    const forgedTag = encodeEncryptedEnvelope({ ...parsed, mailboxTag: new Uint8Array(MLDSA65_SIGNATURE_BYTES) });
    const rejected = await syncRequest(page.ownerSync, 'mailbox', [unsigned, forgedTag]);
    expect(rejected.status).toBe(200);
    expect(rejected.rejected.map(item => item.code)).toEqual(['signature', 'signature']);
    const delivered = await syncRequest(page.ownerSync, 'mailbox', inherited);
    expect(delivered.status).toBe(200);
    expect(delivered.rejected).toEqual([]);
    expect((await syncPullAll(page.ownerSync, 'mailbox')).map(item => item.id)).toContain(bytesToHex(encryptedEnvelopeDigest(writerEnvelope)));
    expect(new TextDecoder().decode(writerEnvelope)).not.toContain('PRIVATE_PARENT_BRANCH_VALUE');
  } finally { await child?.close(); await peer.close(); await source.close(); }
});


it('retains one owner allocation across retries, copies public UI only and refuses changed or cross-origin requests', async () => {
  const handle = await create();
  const endpoint = `${handle.page_url}_tendril/branches`;
  const headers = { ...ownerHeaders(handle.page_url), 'Content-Type': 'application/json' };
  const send = (body: object, extra: Record<string, string> = {}) => req(endpoint, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body) });
  const metadata = await json<HostApplication>(await req(`${handle.page_url}_tendril/application`));
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  try {
    const genesis = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
      hostKey: metadata.hostAttestationKey!, accounts: metadata.admissionAccounts });
    await json(await req(`${handle.page_url}_tendril/peers/enrollment`, { method: 'POST', headers, body: JSON.stringify({
      action: 'initialize', genesis: authorityRecord(genesis.genesisBytes),
      casNodes: genesis.casNodes.filter(node => node.partition === 'public').map(node => ({ hash: node.hash, bytes: bytesToHex(node.bytes) })),
    }) }));
    const files = [['index.html', '<!doctype html><h1>Branch test</h1>', 'text/html'],
      ['configuration.json', JSON.stringify({ applicationId: handle.application.id, page_url: handle.page_url, optionalFeature: 'kept', blueprint: { removed: true }, authority: { removed: true } }), 'application/json']];
    await inDO(handle.id, async t => {
      const rows = new Map();
      for (const [path, value, type] of files) {
        const bytes = new TextEncoder().encode(value), hash = await sha256Hex(bytes);
        await storeContent(t, bytes.slice().buffer, type);
        rows.set(path, { path, hash, type, size: bytes.length });
      }
      await createVersion(t, rows, null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
      t.db.run('INSERT OR REPLACE INTO mcp_store(k, v) VALUES (?, ?)', 'private-device-state', new Uint8Array([7, 8, 9]).buffer);
    });
    const request = { requestId: 'browser-fork-stable-request', name: 'Owned fork', mode: 'closed', announce: false, keepParentWriters: false };
    const createdResponse = await send(request);
    expect(createdResponse.status).toBe(201);
    const allocated = await json<any>(createdResponse);
    expect(allocated.application.id).not.toBe(handle.application.id);
    expect(allocated.forkHandoff).toMatchObject({ requestId: request.requestId, sourceOrigin: new URL(handle.page_url).origin, parentLogId: genesis.logId });
    const replayed = await json<any>(await send(request));
    expect(replayed).toEqual(allocated);
    expect((await send({ ...request, mode: 'open' })).status).toBe(409);
    expect((await send({ ...request, requestId: 'another-request' }, { Origin: 'https://attacker.example' })).status).toBe(403);
    expect((await send({ ...request, privateState: 'must-never-upload' })).status).toBe(400);
    const snapshot = await inDO(allocated.id, t => ({
      application: t.db.get('application', null), mcp: t.db.all('SELECT k FROM mcp_store'), ops: t.db.all('SELECT op_id FROM control_ops'),
      config: t.db.one<{ hash: string }>('SELECT hash FROM version_files WHERE version = 1 AND path = ?', 'configuration.json'),
    }));
    expect(snapshot.mcp).toEqual([]);
    expect(snapshot.ops).toEqual([]);
    const config = JSON.parse(await (await env.FILES.get(`t/${allocated.id}/files/${snapshot.config!.hash}`))!.text());
    expect(config.applicationId).toBe(allocated.application.id);
    expect(config.optionalFeature).toBe('kept');
    expect(config.blueprint).toBeUndefined();
    expect(config.authority).toBeUndefined();
    expect(config.forkHandoff).toEqual(allocated.forkHandoff);
    // Simulate losing the allocation response and the response marker after the
    // target already committed. Recovery selects the exact retained app id.
    await inDO(handle.id, t => {
      const key = `fork:${request.requestId}`, retained = t.db.get<Record<string, unknown>>(key, {});
      delete retained.result; t.db.set(key, retained);
    });
    const recovered = await json<any>(await send(request));
    expect(recovered.id).toBe(allocated.id);
    expect(recovered.application.id).toBe(allocated.application.id);
    const rows = await env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE owner_account = ?').bind(handle.account).all();
    expect(rows.results).toHaveLength(2);
  } finally { await device.close(); }
});

it('bounds fork intents per account, expires them, and only names a routed page origin as the handoff source', async () => {
  const handle = await create();
  const endpoint = `${handle.page_url}_tendril/branches`;
  const headers = { ...ownerHeaders(handle.page_url), 'Content-Type': 'application/json' };
  const send = (body: object) => req(endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
  const metadata = await json<HostApplication>(await req(`${handle.page_url}_tendril/application`));
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  try {
    const genesis = await createPageGenesis({ identity: device.identity, wrapKey: device.wrapKey.publicKey,
      hostKey: metadata.hostAttestationKey!, accounts: metadata.admissionAccounts });
    await json(await req(`${handle.page_url}_tendril/peers/enrollment`, { method: 'POST', headers, body: JSON.stringify({
      action: 'initialize', genesis: authorityRecord(genesis.genesisBytes),
      casNodes: genesis.casNodes.filter(node => node.partition === 'public').map(node => ({ hash: node.hash, bytes: bytesToHex(node.bytes) })),
    }) }));
    const bytes = new TextEncoder().encode('<!doctype html><h1>Bounds</h1>');
    await inDO(handle.id, async t => {
      await storeContent(t, bytes.slice().buffer, 'text/html');
      await createVersion(t, new Map([['index.html', { path: 'index.html', hash: await sha256Hex(bytes), type: 'text/html', size: bytes.length }]]),
        null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
    });
    const base = { name: 'Bounded fork', mode: 'closed', announce: false, keepParentWriters: false };
    // Policy is one rule: following is `open`, a tryout is a closed copy.
    expect((await send({ ...base, requestId: 'policy-follow-closed', starter: 'follow' })).status).toBe(400);
    expect((await send({ ...base, requestId: 'policy-old-starter', starterMode: 'sample-data' })).status).toBe(400);
    expect((await send({ ...base, requestId: 'policy-open-tryout', mode: 'open', starter: 'follow', lifetime: 'ephemeral' })).status).toBe(400);

    // Sixteen retained intents of this account fill its share of the page.
    const now = await inDO(handle.id, t => t.now());
    await inDO(handle.id, t => {
      for (let i = 0; i < FORK_INTENTS_PER_ACCOUNT; i++) t.db.set(`fork:held-request-${i}`, { accountId: handle.account, createdAt: now, request: {}, applicationId: '0'.repeat(64), handoff: {} });
    });
    const limited = await send({ ...base, requestId: 'one-more-request' });
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as any).error.code).toBe('fork_intent_limit');
    // Expired intents are purged, which frees the account's share again.
    await inDO(handle.id, t => {
      for (let i = 0; i < FORK_INTENTS_PER_ACCOUNT; i++) t.db.set(`fork:held-request-${i}`, { accountId: handle.account, createdAt: now - FORK_INTENT_TTL - 1, request: {}, applicationId: '0'.repeat(64), handoff: {} });
    });
    const allowed = await send({ ...base, requestId: 'one-more-request' });
    expect(allowed.status).toBe(201);
    expect(await inDO(handle.id, t => t.db.all("SELECT k FROM meta WHERE k >= 'fork:held' AND k < 'fork:helf'"))).toEqual([]);

    // A request whose routed origin is not one of this page's origins is refused,
    // even when its Origin header matches: the handoff origin is never caller-chosen.
    const spoofed = await inDO(handle.id, async t => {
      const principal = { kind: 'page' as const, name: 'owner', role: 'owner' as const, accountId: handle.account!, linkId: 'l_main', sessionHash: null };
      try {
        await handlePageBranches(t, new Request('https://tendril.internal/page', { method: 'POST',
          headers: { 'x-tendril-origin': 'https://attacker.example', Origin: 'https://attacker.example', 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...base, requestId: 'spoofed-origin-request' }) }), principal);
        return null;
      } catch (error) { return (error as { code?: string }).code; }
    });
    expect(spoofed).toBe('bad_origin');
  } finally { await device.close(); }
});

it('lets only the owner carry parent writers into a fork', async () => {
  const handle = await create();
  const res = await inDO(handle.id, async t => {
    t.db.set('open_readers', true);
    const principal = { kind: 'page' as const, name: 'visitor', role: 'guest' as const, accountId: 'acct_some_visitor', linkId: 'l_main', sessionHash: null };
    const origin = new URL(handle.page_url).origin;
    try {
      await handlePageBranches(t, new Request('https://tendril.internal/page', { method: 'POST',
        headers: { 'x-tendril-origin': origin, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: 'visitor-keeps-writers', name: 'Mine', mode: 'open', starter: 'follow', announce: false, keepParentWriters: true }) }), principal as any);
      return null;
    } catch (error) { return (error as { code?: string }).code; }
  });
  expect(res).toBe('owner_required');
});

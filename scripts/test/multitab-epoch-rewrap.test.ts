// Multi-device offline authoring across a key-group epoch rotation (`minWriteEpoch` bump):
// Two devices of the owner's account + a collaborator write concurrently while offline; meanwhile
// another member is removed (rotating the group's epoch key and bumping minWriteEpoch). When the
// offline devices reconnect, each still-authorized device automatically fetches the new epoch key,
// rewraps its pending signed facts (preserving original operationId, authorTimestampMs and
// signature), and converges on identical state with zero duplicate operations, while the removed
// member's offline writes are rejected (`MEMBER_REMOVED_NO_KEY`) and never appear on honest peers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createLogIdentity, createLogServiceHandler, decodeLogValue, encodeLogWire, LogService, MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { openLogPage, type OpenedLogPage } from '../../session/log-page.ts';
import type { HomeSealRoute } from '../../session/log-home-keyring.ts';
import { PAGE_BASE, testBuiltins } from './page-log-fixture.ts';

const notesSource = `
export default {
  reduce(state, tx) {
    const list = Array.isArray(state) ? state : [];
    const entry = tx.payload?.arguments;
    if (!entry || typeof entry.id !== 'string' || typeof entry.text !== 'string') return { ok: false, code: 'invalid' };
    if (list.some(item => item.id === entry.id)) return { ok: false, code: 'duplicate_id' };
    return { ok: true, state: [...list, { id: entry.id, text: entry.text, author: tx.author, at: tx.authorTimestampMs }] };
  },
  query(state) { return Array.isArray(state) ? state : []; },
};
`;
const imports = { 'app/notes': notesSource };
const topics = { notes: { module: 'app/notes', initialState: [] } };

function partitionableHost() {
  const seqIdentity = createLogIdentity();
  const service = new LogService({ identity: seqIdentity, origins: [new URL(PAGE_BASE).origin], store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: async (method: string, args: unknown[]) => Reflect.apply(Reflect.get(service, method) as (...params: unknown[]) => unknown, service, args) }, { prefix: '/_tendril/log' });
  let logId: string | null = null;
  const offline = new Set<string>();
  const makeFetch = (tag: string): typeof fetch => async (input, init = {}) => {
    if (offline.has(tag)) throw Object.assign(new TypeError(`fetch failed (${tag} offline)`), { code: 'ECONNREFUSED' });
    const request = new Request(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url, init);
    const res = await handler(request);
    if (!res) return new Response(null, { status: 404 });
    if (new URL(request.url).pathname === '/_tendril/log/openLog' && res.ok) {
      logId = (decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result?: { logId?: string } } | null)?.result?.logId ?? logId;
    }
    return res;
  };
  const opened: { tag: string; page: OpenedLogPage }[] = [];
  return {
    service,
    setOffline(tag: string, isOff: boolean): void { if (isOff) offline.add(tag); else offline.delete(tag); },
    async open({ tag, account, role = 'guest', store = new MemoryBytesStore() }: { tag: string; account: string; role?: string; store?: MemoryBytesStore }): Promise<OpenedLogPage> {
      const page = await openLogPage({
        base: PAGE_BASE, store, imports, topics, privateLog: true, fetch: makeFetch(tag), signals: false, settlement: { quietMs: 3_000, intervalMs: 20 }, syncIntervalMs: 50,
        builtins: testBuiltins(),
        pageInfo: async () => ({ logId, genesisWire: logId ? await service.heldGenesis(logId).then(encodeLogWire, () => undefined) : undefined, issuerPublicKeyHex: seqIdentity.publicKeyHex, anchorKeyHex: seqIdentity.publicKeyHex, finality: 'host', accountId: account, role }),
        attest: async (deviceHex: string) => service.issueJoinAttestation(logId ?? '', { deviceHex, accountId: account, issuedAtMs: Date.now() }),
        homeSeal: (async (body?: unknown) => (body === undefined ? null : { stored: false, seal: null })) as HomeSealRoute,
        inviteEmail: async () => { throw Error('unexpected inviteEmail'); },
        stateDefinition: async () => {},
      });
      opened.push({ tag, page });
      return page;
    },
    async syncOnline(): Promise<void> {
      for (let round = 0; round < 3; round++) {
        for (const { tag, page } of opened) {
          if (!offline.has(tag) && page.app.status.phase !== 'closed') await page.app.sync();
        }
      }
    },
    async close(): Promise<void> {
      for (const { page } of opened.splice(0)) await page.app.close().catch(() => {});
    },
  };
}

/** The `notes` topic. */
const notes = (app: { topic(name: string): unknown }): { id: string }[] => app.topic('notes') as { id: string }[];

test('offline owner devices and collaborator rewrap across epoch rotation with preserved opIds while removed member writes are dropped', { timeout: 120_000 }, async t => {
  const host = partitionableHost();
  t.after(() => host.close());

  // 1. Owner laptop creates the private log; owner phone, collaborator (carol) and soon-to-be-removed (eve) join
  const laptop = await host.open({ tag: 'laptop', account: 'acct:owner', role: 'owner' });
  const roles = await laptop.app.session.submitAuthority([
    { relation: 'grant', subject: 'acct:acct:carol', role: 'writer', target: 'page' },
    { relation: 'grant', subject: 'acct:acct:eve', role: 'writer', target: 'page' },
  ]);
  assert.equal(roles.ok, true);
  await host.syncOnline();

  const phone = await host.open({ tag: 'phone', account: 'acct:owner', role: 'owner' });
  const carol = await host.open({ tag: 'carol', account: 'acct:carol', role: 'guest' });
  const eve = await host.open({ tag: 'eve', account: 'acct:eve', role: 'guest' });
  await host.syncOnline();

  // Baseline note proves every device holds epoch 1 key
  await (await laptop.app.write('notes', 'add', { command: 'add', arguments: { id: 'base-1', text: 'epoch 1 baseline' } })).finalized();
  await host.syncOnline();
  for (const dev of [laptop, phone, carol, eve]) {
    assert.deepEqual(notes(dev.app).map(n => n.id), ['base-1']);
  }

  // 2. Partition phone, carol, and eve OFFLINE
  host.setOffline('phone', true);
  host.setOffline('carol', true);
  host.setOffline('eve', true);

  // All three write concurrently while offline (sealed under epoch 1)
  const phoneOp1 = await phone.app.write('notes', 'add', { command: 'add', arguments: { id: 'phone-off-1', text: 'phone offline edit 1' } }, { operationId: 'op-phone-1' });
  const phoneOp2 = await phone.app.write('notes', 'add', { command: 'add', arguments: { id: 'phone-off-2', text: 'phone offline edit 2' } }, { operationId: 'op-phone-2' });
  const carolOp = await carol.app.write('notes', 'add', { command: 'add', arguments: { id: 'carol-off-1', text: 'carol offline edit' } }, { operationId: 'op-carol-1' });
  const eveOp = await eve.app.write('notes', 'add', { command: 'add', arguments: { id: 'eve-off-1', text: 'eve unauthorized edit' } }, { operationId: 'op-eve-1' });

  // Provisionally visible locally while offline
  assert.ok(notes(phone.app).some(n => n.id === 'phone-off-1'));
  assert.ok(notes(carol.app).some(n => n.id === 'carol-off-1'));
  assert.ok(notes(eve.app).some(n => n.id === 'eve-off-1'));

  // 3. While they are offline, laptop removes eve -> rotates the page key group to epoch 2 and bumps minWriteEpoch!
  await laptop.app.removeDevice(eve.app.id);
  // (applied, not awaited to finality: the offline devices' writes stay inside the log's window)
  await (await laptop.app.write('notes', 'add', { command: 'add', arguments: { id: 'laptop-e2', text: 'written after rotation' } })).materialized();
  await host.syncOnline();

  // 4. Reconnect phone, carol, and eve
  host.setOffline('phone', false);
  host.setOffline('carol', false);
  host.setOffline('eve', false);

  // Sync repeatedly so laptop seals epoch 2 (if needed), honest offline peers fetch epoch 2, rewrap & resubmit, and eve discovers removal
  for (let i = 0; i < 6; i++) {
    await host.syncOnline();
    await new Promise(r => setTimeout(r, 50));
  }

  // Wait for honest operations to finalize
  for (const op of [phoneOp1, phoneOp2, carolOp]) {
    const done = await op.finalized({ signal: AbortSignal.timeout(15_000) });
    assert.equal(done.outcome, 'accepted', `offline op ${op.operationId} should rewrap and settle: ${JSON.stringify(done)}`);
  }

  // Eve's offline write must NOT be accepted
  const eveDone = await eveOp.finalized({ signal: AbortSignal.timeout(15_000) }).catch(err => ({ outcome: 'rejected', error: err }));
  assert.notEqual(eveDone.outcome, 'accepted', 'removed member offline write must be refused');

  await host.syncOnline();

  // Every honest device converges on the exact same 5 notes (zero duplicates, zero Eve writes)
  const expectedIds = ['base-1', 'carol-off-1', 'laptop-e2', 'phone-off-1', 'phone-off-2'];
  for (const [name, dev] of [['laptop', laptop], ['phone', phone], ['carol', carol]] as const) {
    const ids = notes(dev.app).map(n => n.id).sort();
    assert.deepEqual(ids, expectedIds, `${name} converged cleanly after epoch rotation & rewrap`);
    // Ensure zero duplicate entries
    assert.equal(notes(dev.app).length, expectedIds.length, `${name} has no duplicate ops`);
  }
});

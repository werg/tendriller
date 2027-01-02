// A page's owner closed its tab, and no agent runs: whoever comes next writes at once, alone with
// the host. On a write-anonymous page a visitor without an account, and a signed-in one the page
// names nowhere, write as guests; on a page whose signed-in visitors are writers, a signed-in person
// joins with the host's attestation and writes. None waits for another device, and each takes a
// counted number of log-service requests from opening the page until its first write is accepted
// (`SOLO_JOIN_LOG_REQUESTS`). Chronolog's side: packages/peer-session/src/log-solo-join.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { admissionExtensions, admissionState } from '../../session/log-admission.ts';
import type { AccessLevel } from '../../session/log-admission.ts';
import { pageLogHost } from './page-log-fixture.ts';

interface BookEntry {
  text: string;
  by: string;
}

const imports = { 'app/book': `export default {
  reduce(state, tx) {
    const entries = Array.isArray(state) ? state : [];
    return { ok: true, state: [...entries, { text: String(tx.payload.text), by: tx.guest === undefined ? 'member' : (tx.guest.account ?? 'anyone') }] };
  },
  query(state) { return state; },
};` };
const topics = { book: { module: 'app/book', initialState: [] as BookEntry[] } };

/**
 * Log-service requests a visitor's device makes from opening the page until its first write is
 * accepted on the device (the write reaches the host afterwards, from the outbox). The page
 * response carries the genesis. A guest waits for `boot` alone: the app's programs come from
 * the code the device runs. Its write goes out at once (`submitEntries`), with what is new asked
 * for behind it (`newsSince`, `pullAfter`); nothing waits for these. A signed-in joiner also asks
 * to be admitted and pulls three times.
 */
const SOLO_JOIN_LOG_REQUESTS = { guest: 4, joined: 5 } as const;

type PageHost = ReturnType<typeof pageLogHost>;

/** A public page its owner made, set to `access`, then closed: the host is the only one left. */
async function ownerGone(access: AccessLevel | null): Promise<PageHost> {
  const host = pageLogHost();
  const owner = await host.open({ imports, topics, privateLog: false });
  if (access !== null) await admissionExtensions(owner.app).methods['admission.access'](access);
  await owner.app.sync();
  await owner.app.close();
  return host;
}

/** `account` opens the page alone and writes once: what it asked the log service until the write was accepted. */
async function writeAlone(host: PageHost, account: string | null, text: string) {
  const requests: string[] = [];
  const visitor = await host.open({ account, imports, topics, privateLog: false, requests });
  assert.equal(requests.includes(`${account} genesisOf`), false, 'use the genesis included by the page host');
  const op = await visitor.app.write('book', 'sign', { text });
  assert.equal((await op.materialized()).outcome, 'accepted', 'accepted on the device at once');
  const asked = requests.filter(line => line.startsWith(`${account} `)).map(line => line.split(' ')[1]);
  // It reaches the host with no other device online
  await visitor.app.sync();
  return { visitor, asked };
}

test('with the owner offline, a visitor without an account writes at once on a write-anonymous page', { timeout: 120_000 }, async () => {
  const host = await ownerGone('write-anonymous');
  try {
    const { visitor, asked } = await writeAlone(host, null, 'hi from nobody');
    assert.equal(visitor.app.isMember(), false, 'a guest: no join, no admitter');
    assert.equal(asked.includes('selfAdmit'), false);
    assert.ok(asked.length <= SOLO_JOIN_LOG_REQUESTS.guest, `${asked.length} requests: ${asked.join(' ')}`);
    // A device that opens later reads it from the host
    const later = await host.open({ account: null, imports, topics, privateLog: false });
    await later.app.sync();
    assert.deepEqual((await later.app.query('book', null) as BookEntry[]).map(e => [e.text, e.by]), [['hi from nobody', 'anyone']]);
    // A signed-in visitor the page names nowhere writes as a guest under its account, as at once
    const signed = await writeAlone(host, 'acct:pat', 'hi from pat');
    assert.equal(signed.visitor.app.isMember(), false, 'a guest: no join, no admitter');
    assert.ok(signed.asked.length <= SOLO_JOIN_LOG_REQUESTS.guest, `${signed.asked.length} requests: ${signed.asked.join(' ')}`);
    await later.app.sync();
    assert.deepEqual((await later.app.query('book', null) as BookEntry[]).map(e => [e.text, e.by]), [['hi from nobody', 'anyone'], ['hi from pat', 'acct:pat']]);
  } finally { await host.close(); }
});

test('with the owner offline, a signed-in person joins with the host\'s attestation and writes at once', { timeout: 120_000 }, async () => {
  // No access set: signed-in visitors join as writers
  const host = await ownerGone(null);
  try {
    const { visitor, asked } = await writeAlone(host, 'acct:sam', 'hi from sam');
    assert.equal(visitor.app.isMember(), true, 'joined');
    assert.equal(visitor.app.can('write'), true);
    assert.equal(asked.filter(method => method === 'selfAdmit').length, 1, 'one join, decided by the host on the log\'s rules');
    assert.ok(asked.length <= SOLO_JOIN_LOG_REQUESTS.joined, `${asked.length} requests: ${asked.join(' ')}`);
    const later = await host.open({ account: null, imports, topics, privateLog: false });
    await later.app.sync();
    assert.deepEqual((await later.app.query('book', null) as BookEntry[]).map(e => [e.text, e.by]), [['hi from sam', 'member']]);
  } finally { await host.close(); }
});

test('on a private page with central access off no key reaches without a member: a joiner\'s writes are saved, said so, kept across a reload and sent once the owner is back', { timeout: 120_000 }, async () => {
  // The page-log fixture runs no host courier (central access): only a member online seals keys
  const host = pageLogHost();
  const ownerStore = new MemoryBytesStore(), samStore = new MemoryBytesStore();
  try {
    let owner = await host.open({ imports, topics, store: ownerStore });
    await (await owner.app.write('book', 'sign', { text: 'welcome' })).materialized();
    await owner.app.sync();
    await owner.app.close();

    let sam = await host.open({ account: 'acct:sam', imports, topics, store: samStore });
    assert.equal(sam.app.can('write'), true, 'joined alone');
    assert.equal((await (await sam.app.write('book', 'sign', { text: 'from sam' })).materialized()).outcome, 'accepted');
    await sam.app.sync();
    let state = await admissionState(sam.app);
    assert.deepEqual([state.waitingForKeys, state.keysNeedMember, state.savedWrites], [true, true, 1]);
    await sam.app.close();

    // Reloaded: still saved here, still said so
    sam = await host.open({ account: 'acct:sam', imports, topics, store: samStore });
    await sam.app.sync();
    state = await admissionState(sam.app);
    assert.deepEqual([state.keysNeedMember, state.savedWrites], [true, 1]);
    assert.deepEqual((await sam.app.query('book', null) as BookEntry[]).map(e => e.text), ['from sam']);

    // The owner's device comes back and seals sam the keys: the write goes out, and sam reads the page
    owner = await host.open({ imports, topics, store: ownerStore });
    for (let i = 0; i < 40 && (sam.app.status.pendingOperations > 0 || sam.app.status.awaitingKeys); i++) {
      await owner.app.sync();
      await sam.app.sync();
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    await owner.app.sync();
    assert.deepEqual((await owner.app.query('book', null) as BookEntry[]).map(e => e.text), ['welcome', 'from sam']);
    assert.deepEqual((await sam.app.query('book', null) as BookEntry[]).map(e => e.text), ['welcome', 'from sam']);
    state = await admissionState(sam.app);
    assert.deepEqual([state.waitingForKeys, state.keysNeedMember, state.savedWrites], [false, false, 0]);
  } finally { await host.close(); }
});

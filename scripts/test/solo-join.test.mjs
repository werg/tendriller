// A page's owner closed its tab, and no agent runs: whoever comes next writes at once, alone with
// the host. On a write-anonymous page a visitor without an account, and a signed-in one the page
// names nowhere, write as guests; on a page whose signed-in visitors are writers, a signed-in person
// joins with the host's attestation and writes. None waits for another device, and each takes a
// counted number of log-service requests from opening the page until its first write is accepted
// (`SOLO_JOIN_LOG_REQUESTS`). Chronolog's side: packages/peer-session/src/log-solo-join.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admissionExtensions } from '../../session/log-admission.mjs';
import { pageLogHost } from './page-log-fixture.mjs';

const imports = { 'app/book': `export default {
  reduce(state, tx) {
    const entries = Array.isArray(state) ? state : [];
    return { ok: true, state: [...entries, { text: String(tx.payload.text), by: tx.guest === undefined ? 'member' : (tx.guest.account ?? 'anyone') }] };
  },
  query(state) { return state; },
};` };
const topics = { book: { module: 'app/book', initialState: [] } };

/**
 * Log-service requests a visitor's device makes from opening the page until its first write is
 * accepted on the device (the write reaches the host afterwards, from the outbox). Measured: a
 * guest 6, with or without an account (genesisOf, boot, pullAfter, getContent x2 for the page's
 * programs, pullAfter; the sign-in attestation is the page host's, not the log service's);
 * a signed-in joiner 10 (the same, then selfAdmit and the three pulls of the join's sync). A change
 * that adds a round trip before a solo visitor can write raises this, on purpose.
 */
const SOLO_JOIN_LOG_REQUESTS = { guest: 6, joined: 10 };

/** A public page its owner made, set to `access`, then closed: the host is the only one left. */
async function ownerGone(access) {
  const host = pageLogHost();
  const owner = await host.open({ imports, topics, privateLog: false });
  if (access !== null) await admissionExtensions(owner.app).methods['admission.access'](access);
  await owner.app.sync();
  await owner.app.close();
  return host;
}

/** `account` opens the page alone and writes once: what it asked the log service until the write was accepted. */
async function writeAlone(host, account, text) {
  const requests = [];
  const visitor = await host.open({ account, imports, topics, privateLog: false, requests });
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
    assert.deepEqual((await later.app.query('book', null)).map(e => [e.text, e.by]), [['hi from nobody', 'anyone']]);
    // A signed-in visitor the page names nowhere writes as a guest under its account, as at once
    const signed = await writeAlone(host, 'acct:pat', 'hi from pat');
    assert.equal(signed.visitor.app.isMember(), false, 'a guest: no join, no admitter');
    assert.ok(signed.asked.length <= SOLO_JOIN_LOG_REQUESTS.guest, `${signed.asked.length} requests: ${signed.asked.join(' ')}`);
    await later.app.sync();
    assert.deepEqual((await later.app.query('book', null)).map(e => [e.text, e.by]), [['hi from nobody', 'anyone'], ['hi from pat', 'acct:pat']]);
  } finally { await host.close(); }
});

test('with the owner offline, a signed-in person joins with the host\'s attestation and writes at once', { timeout: 120_000 }, async () => {
  // No access set: signed-in visitors join as writers
  const host = await ownerGone(null);
  try {
    const { visitor, asked } = await writeAlone(host, 'acct:sam', 'hi from sam');
    assert.equal(visitor.app.isMember(), true, 'joined');
    assert.equal(visitor.app.isWriter(), true);
    assert.equal(asked.filter(method => method === 'selfAdmit').length, 1, 'one join, decided by the host on the log\'s rules');
    assert.ok(asked.length <= SOLO_JOIN_LOG_REQUESTS.joined, `${asked.length} requests: ${asked.join(' ')}`);
    const later = await host.open({ account: null, imports, topics, privateLog: false });
    await later.app.sync();
    assert.deepEqual((await later.app.query('book', null)).map(e => [e.text, e.by]), [['hi from sam', 'member']]);
  } finally { await host.close(); }
});

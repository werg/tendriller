import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  bytesToHex, createLogGenesis, createSigningIdentity, encodeLogGenesis, encodeRecord, encodeSignedOperation, genesisLogId, hexToBytes,
  signOperationCore, signRecord, type SigningIdentity, type TopicUpdate,
} from '@chronolog/peer-session';
import { decodeRecord } from '@chronolog/authority';
import { authorityRecord, authorityRecordBytes } from '../../contract/authority.mjs';
import { preparePublication } from '../../session/publication.mjs';
import { propagateOrgDepartures } from '../src/groups/org-groups';
import { sha256Hex } from '../src/ids';
import { generateWrapKeyPair } from '../src/mcp-crypto';
import { createTestPage } from './public-fixture';
import { inDO, req, testWrapKey } from './helpers';
import { syncRequest } from './sync-v3';

const hostKey = JSON.parse(env.HOST_ATTESTATION_KEY!).publicKey as string;
const ENG = 'github-team:acme/eng';
const encoder = new TextEncoder();

async function body(response: Response): Promise<any> {
  const value = await response.json();
  if (!response.ok) throw Error(`${response.status}: ${JSON.stringify(value)}`);
  return value;
}

/**
 * A branch restricted to an org group (`read.groups`), end to end through the host: the group
 * reaches the log only inside the account's host attestation; joining and leaving take effect
 * through a refreshed attestation an administrator submits (`refreshAttestation`), and nothing a
 * participant sends names a group.
 */
it('serves a group-restricted branch to attested group members only, and follows joins and departures', async () => {
  const page = await createTestPage();
  const pageId = new URL(page.pageUrl).hostname.split('.')[0]!;
  const owner = await createSigningIdentity();
  const metadata = await body(await page.ownerApi('GET', 'application'));
  const created = await createLogGenesis({
    creator: { publicKey: owner.publicKey, wrapKey: testWrapKey(), reader: true, writer: true, administrator: true, publisher: true },
    privateLog: true, hostPublicKey: hostKey,
  });
  const genesis = structuredClone(created.genesis);
  (genesis.initialTopics.$admission as any).admission = {
    mode: 'attested', hostKey, accounts: [...metadata.admissionAccounts], grant: { reader: true, writer: true, administrator: true }, invites: [],
  };
  const genesisBytes = encodeLogGenesis(genesis);
  const logId = genesisLogId(genesisBytes);
  await body(await page.ownerApi('POST', 'peers/enrollment', { action: 'initialize', genesis: authorityRecord(genesisBytes),
    casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })) }));
  let seq = 0;
  const sign = async (updates: readonly TopicUpdate[], signer: SigningIdentity = owner) => encodeSignedOperation(await signOperationCore({
    version: 1, logId, author: hexToBytes(signer.publicKey), operationId: `op-${++seq}`, authorTimestampMs: BigInt(Date.now() + seq),
    nonce: crypto.getRandomValues(new Uint8Array(16)), visibility: 'public', updates,
  }, signer.privateKey));
  const control = async (updates: readonly TopicUpdate[], signer: SigningIdentity = owner) => {
    const exchange = await syncRequest(page.ownerSync, 'control', [await sign(updates, signer)]);
    expect(exchange.status).toBe(200);
    return exchange;
  };
  const publish = async (branch: string) => {
    const release = await preparePublication([{ path: 'index.html', bytes: encoder.encode(`<!doctype html><title>${branch}</title>`) }]);
    const op = await sign([{ topic: '$publications', input: { action: 'publish', branch, entry: 'index.html', files: release.files, treeRoot: release.treeRoot } }]);
    await body(await page.ownerApi('POST', 'peers/publication', { action: 'publish', op: authorityRecord(op), assets: release.assets }));
  };

  // The branch names the group before anyone enrolls (so the page names it to the host).
  expect((await control([{ topic: '$publications', input: { action: 'configureBranch', branch: 'team',
    policy: { kind: 'shared', write: { mode: 'publishers' }, read: { mode: 'restricted', groups: [ENG], hidden: true } } } }])).reply?.accepted).toBe(1);
  await publish('main');
  await publish('team');

  /** A guest account on the page with an enrolled, owner-admitted device key. */
  async function guest(groups: readonly string[]) {
    const account = crypto.randomUUID(), secret = crypto.randomUUID(), email = `${account}@example.test`;
    await env.ACCOUNTS.prepare('INSERT INTO accounts(id,created_at,email) VALUES(?,?,?)').bind(account, Date.now(), email).run();
    await env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', ?, ?, ?, ?, ?)")
      .bind(account, account, `u-${account.slice(0, 6)}`, email, Date.now()).run();
    for (const group of groups) {
      await env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
        VALUES ('github', ?, ?, ?, ?, ?, ?)`).bind(account, account, group, group, Date.now(), Date.now() + 1_800_000).run();
    }
    const link = await body(await page.ownerApi('POST', 'links', { role: 'guest', label: `g-${account.slice(0, 6)}` }));
    const linkKey = new URL(link.url).pathname.split('/')[2]!;
    await inDO(pageId, async t => {
      const claim = await t.fetch(new Request('https://tendril.internal/claim/guest', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-tendril-key': linkKey },
        body: JSON.stringify({ account_id: account, identities: [{ provider: 'email', login: email, emails: [email] }] }),
      }));
      if (!claim.ok) throw Error(`claim/guest ${claim.status}`);
      t.db.run('INSERT INTO page_sessions(hash,account_id,role,expires_at) VALUES(?,?,?,?)', await sha256Hex(secret), account, 'guest', t.now() + 86_400_000);
    });
    const headers = { Cookie: `__Host-tendril=${secret}`, Origin: new URL(link.url).origin };
    const api = (method: string, path: string, payload?: unknown) => req(`${link.url}_tendril/${path}`, {
      method, headers: { ...headers, ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    const device = await createSigningIdentity();
    const wrap = await generateWrapKeyPair();
    const proof = await signRecord('chronolog/enrollment-request/v2', {
      applicationId: metadata.selection.id, publicKey: device.publicKey, wrapKey: wrap.publicKeyHex,
      issuedAt: Date.now(), nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
    }, device);
    const enrolled = await body(await api('POST', 'peers/enrollment', { action: 'enroll', proof: authorityRecord(encodeRecord(proof)) }));
    const attestation = decodeRecord<{ payload: { publicKey: string; groups?: string[] }; signature: string }>(authorityRecordBytes(enrolled.attestation));
    expect((await control([{ topic: '$admission', input: { action: 'setMember',
      member: { publicKey: device.publicKey, wrapKey: wrap.publicKeyHex, reader: true, writer: true, subject: 'device' }, attestation } }])).reply?.accepted).toBe(1);
    return { account, device, attestation, readsTeam: async () => (await api('GET', 'info?branch=team')).status };
  }

  const alice = await guest([ENG, 'github-org:unrelated']);
  const bob = await guest([]);
  // Only the groups the page names reach the (public) log.
  expect(alice.attestation.payload.groups).toEqual([ENG]);
  expect(bob.attestation.payload.groups).toEqual([]);
  expect(await alice.readsTeam()).toBe(200);
  expect(await bob.readsTeam()).toBe(404);

  // A forged group list never verifies: `$admission` rejects the op (as every replica does), so
  // Bob still cannot read, and his recorded attestation is unchanged.
  await control([{ topic: '$admission', input: { action: 'refreshAttestation',
    attestation: { ...bob.attestation, payload: { ...bob.attestation.payload, groups: [ENG], issuedAt: (bob.attestation.payload as any).issuedAt + 1 } } } }], bob.device);
  expect(await bob.readsTeam()).toBe(404);

  const refreshes = async () => (await body(await page.ownerApi('GET', 'groups'))).refreshes as { payload: { publicKey: string; groups: string[] } }[];
  const submitRefreshes = async () => {
    for (const attestation of await refreshes()) {
      expect((await control([{ topic: '$admission', input: { action: 'refreshAttestation', attestation } }])).reply?.accepted).toBe(1);
    }
  };
  expect(await refreshes()).toEqual([]);

  // Bob joins the group: the change reaches this page (it names the group), and after the
  // administrator submits Bob's refreshed attestation he reads the branch.
  await env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
    VALUES ('github', ?, ?, ?, ?, ?, ?)`).bind(bob.account, bob.account, ENG, ENG, Date.now(), Date.now() + 1_800_000).run();
  expect(await propagateOrgDepartures(env, bob.account, [], Date.now(), [ENG])).toBe(1);
  expect((await refreshes()).map(r => [r.payload.publicKey, r.payload.groups])).toEqual([[bob.device.publicKey, [ENG]]]);
  await submitRefreshes();
  expect(await bob.readsTeam()).toBe(200);

  // Alice leaves it: no host gate (the page admits nobody by that group), but her refreshed
  // attestation drops the group and the branch is hidden from her again.
  await env.ACCOUNTS.prepare('DELETE FROM identity_groups WHERE account_id = ? AND group_id = ?').bind(alice.account, ENG).run();
  expect(await propagateOrgDepartures(env, alice.account, [ENG], Date.now())).toBe(1);
  expect((await refreshes()).map(r => [r.payload.publicKey, r.payload.groups])).toEqual([[alice.device.publicKey, []]]);
  await submitRefreshes();
  expect(await alice.readsTeam()).toBe(404);
  expect(await refreshes()).toEqual([]);

  // A policy that names a group later (Alice still holds `github-org:unrelated`) refreshes the
  // members who hold it, with no membership change at all.
  await control([{ topic: '$publications', input: { action: 'configureBranch', branch: 'partners',
    policy: { kind: 'shared', write: { mode: 'publishers' }, read: { mode: 'restricted', groups: ['github-org:unrelated'] } } } }]);
  expect((await refreshes()).map(r => [r.payload.publicKey, r.payload.groups])).toEqual([[alice.device.publicKey, ['github-org:unrelated']]]);
});

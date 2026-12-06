import { expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  bytesToHex,
  createLogGenesis,
  createSigningIdentity,
  encodeLogGenesis,
  encodeRecord,
  encodeSignedOperation,
  genesisLogId,
  hexToBytes,
  signOperationCore,
  signRecord,
  type JsonValue,
  type SigningIdentity,
} from '@chronolog/peer-session';
import { decodeRecord } from '@chronolog/authority';
import { generateWrapKeyPair } from '../src/mcp-crypto';
import { authorityRecord, authorityRecordBytes } from '../../contract/authority.mjs';
import { syncRequest } from './sync-v3';
import { create, inDO, req } from './helpers';
import { sha256Hex } from '../src/ids';
import { recordGoogleWorkspaceDomain, syncGitHubOrgGroups } from '../src/groups/org-groups';
import { applyPlanToAccount } from '../src/billing/entitlements';
import { attestDevice } from '../src/attestation-issuer';

const ENROLLMENT_REQUEST_DOMAIN = 'chronolog/enrollment-request/v2';

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)));
  return Array.from(sig, b => b.toString(16).padStart(2, '0')).join('');
}

async function initPageAuthority(h: Awaited<ReturnType<typeof create>>) {
  const ownerId = await createSigningIdentity();
  const ownerWrap = await generateWrapKeyPair();
  const appMetaRes = await req(`${h.page_url}_tendril/application`);
  const appMeta = await appMetaRes.json() as {
    selection: { id: string };
    hostAttestationKey: string;
    admissionAccounts: string[];
  };
  const created = await createLogGenesis({
    creator: {
      publicKey: ownerId.publicKey,
      wrapKey: ownerWrap.publicKeyHex,
      reader: true,
      writer: true,
      administrator: true,
      publisher: true,
    },
    privateLog: true,
    hostPublicKey: appMeta.hostAttestationKey,
  });
  const genesis = structuredClone(created.genesis) as any;
  genesis.initialTopics.$admission = {
    ...(genesis.initialTopics.$admission as any),
    admission: {
      mode: 'attested',
      hostKey: appMeta.hostAttestationKey,
      accounts: appMeta.admissionAccounts,
      grant: { reader: true, writer: true, administrator: true },
      invites: [],
    },
  };
  const genesisBytes = encodeLogGenesis(genesis);
  const applicationId = bytesToHex(genesisLogId(genesisBytes));
  const initRes = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'initialize',
      genesis: authorityRecord(genesisBytes),
      casNodes: created.casNodes.map(n => ({ hash: n.hash, bytes: bytesToHex(n.bytes) })),
    }),
  });
  expect(initRes.status).toBe(200);
  return { ownerId, ownerWrap, applicationId, selectionId: appMeta.selection.id, hostKey: appMeta.hostAttestationKey };
}

/** An `$admission` `setGroupPolicy` control op, as an administrator's session signs it. */
async function groupPolicyOp(applicationId: string, signer: SigningIdentity, rules: JsonValue[]) {
  const signed = await signOperationCore({
    version: 1,
    logId: hexToBytes(applicationId),
    author: hexToBytes(signer.publicKey),
    operationId: crypto.randomUUID(),
    authorTimestampMs: BigInt(Date.now()),
    nonce: crypto.getRandomValues(new Uint8Array(16)),
    visibility: 'public',
    updates: [{ topic: '$admission', input: { action: 'setGroupPolicy', groupPolicy: { revision: 1, rules } } }],
  }, signer.privateKey);
  return authorityRecord(encodeSignedOperation(signed));
}

async function createUserWithGitHub(ghUserId: number, login: string, email: string) {
  const accountId = crypto.randomUUID();
  const now = Date.now();
  const rawSession = `svc-${crypto.randomUUID()}`;
  await env.ACCOUNTS!.batch([
    env.ACCOUNTS!.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(accountId, now, email),
    env.ACCOUNTS!.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', ?, ?, ?, ?, ?)")
      .bind(String(ghUserId), accountId, login, email, now),
    env.ACCOUNTS!.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES ('github', ?, ?)").bind(String(ghUserId), email),
    env.ACCOUNTS!.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await sha256Hex(rawSession), accountId, now, now + 86_400_000),
  ]);
  return { accountId, cookie: `__Host-tendriller=${rawSession}` };
}

it('records Google Workspace hd domains (excluding consumer gmail.com) and syncs GitHub orgs/teams', async () => {
  const acc = crypto.randomUUID();
  const now = Date.now();
  await env.ACCOUNTS!.batch([
    env.ACCOUNTS!.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(acc, now, 'alice@acme.com'),
    env.ACCOUNTS!.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('google', 'g-sub-1', ?, 'alice', 'alice@acme.com', ?)").bind(acc, now),
    env.ACCOUNTS!.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', '9001', ?, 'alicegh', 'alice@acme.com', ?)").bind(acc, now),
  ]);

  await recordGoogleWorkspaceDomain(env, 'g-sub-1', acc, 'gmail.com');
  expect((await env.ACCOUNTS!.prepare('SELECT group_id FROM identity_groups WHERE account_id = ?').bind(acc).all()).results).toEqual([]);

  await recordGoogleWorkspaceDomain(env, 'g-sub-1', acc, 'Acme.COM');
  const gRows = await env.ACCOUNTS!.prepare('SELECT group_id FROM identity_groups WHERE account_id = ?').bind(acc).all<{ group_id: string }>();
  expect(gRows.results.map(r => r.group_id)).toEqual(['google-domain:acme.com']);

  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes('/user/orgs')) return Response.json([{ login: 'Acme' }]);
    if (url.includes('/user/teams') && !url.includes('page=2')) {
      return new Response(JSON.stringify([{ slug: 'eng', name: 'Engineering', organization: { login: 'Acme' } }]), {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          Link: '<https://api.github.com/user/teams?per_page=100&page=2>; rel="next"',
        },
      });
    }
    if (url.includes('/user/teams') && url.includes('page=2')) {
      return Response.json([{ slug: 'platform', name: 'Platform', organization: { login: 'Acme' } }]);
    }
    throw new Error(`Unexpected fetch: ${url}`);
  });
  try {
    const synced = await syncGitHubOrgGroups(env, '9001', acc, 'gho_token');
    expect(synced.groups.sort()).toEqual(['github-org:acme', 'github-team:acme/eng', 'github-team:acme/platform']);
    expect(synced.departed).toEqual([]);
  } finally {
    fetchMock.mockRestore();
  }
});

it('admin-signed group policy admits verified org members seamlessly on the page URL and offboards them seamlessly on GitHub org webhook', async () => {
  const h = await create({ name: 'Acme Eng Board' });
  const { ownerId, applicationId, selectionId } = await initPageAuthority(h);

  const rules = [{ ruleId: 'r_eng', group: 'github-team:acme/eng', role: 'writer', label: 'Acme Engineering' }];
  const sync = (op: { record: string }) => syncRequest((scope, body) => req(`${h.page_url}_tendril/sync/${scope}`, {
    method: 'POST', headers: { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor' }, body,
  }), 'control', [authorityRecordBytes(op)]);
  const groupRules = async () => ((await (await req(`${h.page_url}_tendril/groups`)).json()) as { rules: unknown[] }).rules;

  // The host-signed policy route is gone; rules only come from the log.
  expect((await req(`${h.page_url}_tendril/groups/policy`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(404);

  // A non-administrator's policy op is rejected by `$admission` and, from a non-member, not even stored.
  const rogue = await createSigningIdentity();
  const rogueSync = await sync(await groupPolicyOp(applicationId, rogue, rules));
  expect(rogueSync.status).toBe(200);
  expect(rogueSync.reply!.accepted).toBe(0);
  expect(rogueSync.rejected).toEqual([expect.objectContaining({ code: 'kernel' })]);
  expect(await groupRules()).toEqual([]);

  // The administrator's on-log policy is mirrored for admission and webhooks.
  expect((await sync(await groupPolicyOp(applicationId, ownerId, rules))).status).toBe(200);
  expect(await groupRules()).toEqual(rules);
  await applyPlanToAccount(env, h.account!, 'team');

  // Alice signs in with GitHub and is verified in github-team:acme/eng
  const alice = await createUserWithGitHub(4242, 'alice-eng', 'alice@acme.test');
  await env.ACCOUNTS!.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
    VALUES ('github', '4242', ?, 'github-team:acme/eng', 'Acme/Engineering', ?, ?)`).bind(alice.accountId, Date.now(), Date.now() + 30 * 60_000).run();

  // Alice opens the NORMAL page URL (/auth/page?tendril=...&key=...) with NO individual email invite!
  const key = new URL(h.page_url).pathname.split('/')[2]!;
  const authRes = await req(`/auth/page?tendril=${h.id}&key=${key}`, {
    anonymous: true, headers: { Cookie: alice.cookie }, redirect: 'manual',
  });
  expect(authRes.status).toBe(303);
  const redeemRes = await req(authRes.headers.get('Location')!, { anonymous: true, redirect: 'manual' });
  expect(redeemRes.status).toBe(303);
  const alicePageCookie = redeemRes.headers.get('Set-Cookie')!.split(';')[0]!;

  // Alice can open the page HTML and gets viewerRole:"guest"
  const aliceOrigin = new URL(h.page_url).origin;
  const aliceHtml = await (await req(h.page_url, { anonymous: true, headers: { Cookie: alicePageCookie } })).text();
  expect(aliceHtml).toContain('"viewerRole":"guest"');

  // Alice enrolls her device -> her host attestation carries the page-named verified group
  const aliceDev = await createSigningIdentity();
  const aliceWrap = await generateWrapKeyPair();
  const proof = await signRecord(ENROLLMENT_REQUEST_DOMAIN, {
    applicationId: selectionId, publicKey: aliceDev.publicKey, wrapKey: aliceWrap.publicKeyHex,
    issuedAt: Date.now(), nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
  }, aliceDev);
  const enrollRes = await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', anonymous: true,
    headers: { Cookie: alicePageCookie, Origin: aliceOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'enroll', proof: authorityRecord(encodeRecord(proof)) }),
  });
  expect(enrollRes.status).toBe(200);

  // Her pending admission is the ordinary host attestation, naming the group the page's rule names
  // (the one group record an administrator admits her by: `groups`, not a companion attestation).
  const pending = await (await req(`${h.page_url}_tendril/peers/enrollment`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'admissions' }),
  })).json() as { pending: { record: string }[] };
  const payloads = pending.pending.map(r => (decodeRecord(authorityRecordBytes(r)) as { payload: { publicKey: string; groups?: string[] } }).payload);
  expect(payloads.find(p => p.publicKey === aliceDev.publicKey)?.groups).toEqual(['github-team:acme/eng']);
  expect(Object.keys(await (await req(`${h.page_url}_tendril/groups`)).json() as object).sort()).toEqual(['departures', 'refreshes', 'rules']);

  // Now Alice is removed from Acme/eng via GitHub webhook -> instant host gate!
  (env as any).GITHUB_ORG_WEBHOOK_SECRET = 'gh-org-webhook-test-secret';
  const whPayload = JSON.stringify({
    action: 'removed',
    organization: { login: 'Acme' },
    team: { slug: 'eng' },
    membership: { user: { id: 4242 } },
  });
  const sig = `sha256=${await hmacHex('gh-org-webhook-test-secret', whPayload)}`;
  const whRes = await req('/api/webhooks/github-org', {
    method: 'POST', anonymous: true,
    headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'membership', 'X-Hub-Signature-256': sig },
    body: whPayload,
  });
  expect(whRes.status).toBe(200);
  const whJson = await whRes.json() as { handled: boolean; pages_notified: number };
  expect(whJson).toMatchObject({ handled: true, pages_notified: 1 });

  // Alice's page session is immediately invalidated (redirect to sign-in / 401)
  const denied = await req(h.page_url, { anonymous: true, headers: { Cookie: alicePageCookie }, redirect: 'manual' });
  expect(denied.status).toBe(302);

  // Confirm owner session was NOT touched (guardrail)
  const ownerOk = await req(`${h.page_url}_tendril/groups`);
  expect(ownerOk.status).toBe(200);
});

/** An administrator's `$admission` op admitting or removing a member, as its session signs it. */
async function memberOp(applicationId: string, signer: SigningIdentity, input: JsonValue) {
  const signed = await signOperationCore({
    version: 1,
    logId: hexToBytes(applicationId),
    author: hexToBytes(signer.publicKey),
    operationId: crypto.randomUUID(),
    authorTimestampMs: BigInt(Date.now()),
    nonce: crypto.getRandomValues(new Uint8Array(16)),
    visibility: 'public',
    updates: [{ topic: '$admission', input }],
  }, signer.privateKey);
  return authorityRecord(encodeSignedOperation(signed));
}

it('an account that is a member on the log opens the page by its plain URL on a new device; removing its devices ends that', async () => {
  const h = await create({ name: 'Shared notes' });
  const { ownerId, applicationId } = await initPageAuthority(h);
  const sync = (op: { record: string }) => syncRequest((scope, body) => req(`${h.page_url}_tendril/sync/${scope}`, {
    method: 'POST', headers: { 'Content-Type': 'application/vnd.chronolog.sync-v3+cbor' }, body,
  }), 'control', [authorityRecordBytes(op)]);
  const bob = await createUserWithGitHub(5151, 'bob-reader', 'bob@example.test');
  const key = new URL(h.page_url).pathname.split('/')[2]!;
  const openPlainUrl = async () => {
    const auth = await req(`/auth/page?tendril=${h.id}&key=${key}`, { anonymous: true, headers: { Cookie: bob.cookie }, redirect: 'manual' });
    if (auth.status !== 303) return { status: auth.status, cookie: null };
    const redeem = await req(auth.headers.get('Location')!, { anonymous: true, redirect: 'manual' });
    return { status: redeem.status, cookie: redeem.headers.get('Set-Cookie')?.split(';')[0] ?? null };
  };

  // Not a member: the page's plain URL belongs to another account.
  expect((await openPlainUrl()).status).toBe(403);

  // An administrator admits Bob's first device (as an invite would) with its host attestation.
  const device = await createSigningIdentity();
  const wrap = await generateWrapKeyPair();
  const attestation = await inDO(h.id, t => attestDevice(t, { accountId: bob.accountId, publicKey: device.publicKey, wrapKey: wrap.publicKeyHex, commit() {} }));
  const admitted = await sync(await memberOp(applicationId, ownerId, { action: 'setMember', attestation: attestation as unknown as JsonValue,
    member: { publicKey: device.publicKey, wrapKey: wrap.publicKeyHex, reader: true, writer: false, administrator: false, publisher: false, subject: 'device', label: 'Bob laptop' } }));
  expect(admitted.reply!.accepted).toBe(1);
  expect(await inDO(h.id, t => t.db.get<string[]>('member_account_ids', []))).toContain(bob.accountId);

  // A new device of Bob's account (only his sign-in, no invite link) opens the plain URL as a guest.
  const opened = await openPlainUrl();
  expect(opened.status).toBe(303);
  const html = await (await req(h.page_url, { anonymous: true, headers: { Cookie: opened.cookie! } })).text();
  expect(html).toContain('"viewerRole":"guest"');

  // Removing his last device ends the account's access by the plain URL.
  const removed = await sync(await memberOp(applicationId, ownerId, { action: 'removeMember', publicKey: device.publicKey }));
  expect(removed.reply!.accepted).toBe(1);
  expect(await inDO(h.id, t => t.db.get<string[]>('member_account_ids', []))).not.toContain(bob.accountId);
  expect((await openPlainUrl()).status).toBe(403);
  const after = await req(h.page_url, { anonymous: true, headers: { Cookie: opened.cookie! }, redirect: 'manual' });
  expect(after.status).not.toBe(200);
});

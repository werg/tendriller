import { expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  LogApplicationSession, MemoryBytesStore, connectLogService, createLog, createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { create, inDO, req } from './helpers';
import { sha256Hex } from '../src/ids';
import { recordGoogleWorkspaceDomain, syncGitHubOrgGroups } from '../src/groups/org-groups';

/** The page's log, opened by its signed-in owner, with the owner's session on it. */
async function openPageLog(h: Awaited<ReturnType<typeof create>>) {
  const host = connectLogService(`${h.page_url}_tendril/log`, { fetch: (input, init) => req(String(input), init) });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, creatorAccountId: h.account! });
  return LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
    sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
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
    const synced = await syncGitHubOrgGroups(env, '9001', acc, 'alicegh', 'gho_token');
    expect(synced.groups.sort()).toEqual(['github-org:acme', 'github-team:acme/eng', 'github-team:acme/platform']);
    expect(synced.departed).toEqual([]);
  } finally {
    fetchMock.mockRestore();
  }
});

it('an account that is a member on the log opens the page by its plain URL on a new device; removing its devices ends that', async () => {
  const h = await create({ name: 'Shared notes' });
  const app = await openPageLog(h);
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

  // An administrator admits Bob's first device, naming his account (role on this device alone).
  const device = createLogIdentity();
  await app.admitMember({ principalHex: device.publicKeyHex, role: null, accountId: bob.accountId });
  await app.grant({ subject: `pid:${device.id}`, role: 'reader', target: 'page' });
  // Plain-URL sign-in reads the latest projection on demand, without notifying the DO on admission.

  // A new device of Bob's account (only his sign-in, no invite link) opens the plain URL as a guest.
  const opened = await openPlainUrl();
  expect(opened.status).toBe(303);
  const html = await (await req(h.page_url, { anonymous: true, headers: { Cookie: opened.cookie! } })).text();
  expect(html).toContain('"viewerRole":"guest"');

  // Removing the person (all their devices and grants) ends the account's access by the plain URL.
  await app.removePerson(bob.accountId);
  await app.close();
  expect((await openPlainUrl()).status).toBe(403);
  const after = await req(h.page_url, { anonymous: true, headers: { Cookie: opened.cookie! }, redirect: 'manual' });
  expect(after.status).not.toBe(200);
});

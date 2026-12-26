// A private page through the real server, with people who sign in to it by its URL, each with devices of their own.
import { expect } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  ContentAddressedStore, LogApplicationSession, LogSession, MemoryBytesStore, connectLogService, createLog, createLogIdentity,
  generateEpochKey, groupEpoch, notaryPolicy, type LogPrincipalIdentity, type LogServiceApi,
} from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { pageRoleOf } from '@chronolog/peer-session';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { create, inDO, req, type Handle } from '../helpers';
import { sha256Hex } from '../../src/ids';
import { applyPlanToAccount } from '../../src/billing/entitlements';
import { logServiceHost } from '../../src/log-service';

const logBase = (h: Handle) => `${h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`}_tendril/log`;
const ORG_IDS: Record<string, string> = { 'github-org:acme': 'org:1', 'github-team:acme/eng': 'org:1/team:2' };
const hex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');

/** A signed-in GitHub account whose groups the host verified (the organizations' and teams' ids on GitHub are `ORG_IDS`). */
export async function member(ghUserId: number, groups: string[]) {
  const accountId = crypto.randomUUID(), now = Date.now(), raw = `svc-${crypto.randomUUID()}`;
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(accountId, now, `${ghUserId}@example.test`),
    env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', ?, ?, ?, ?, ?)").bind(String(ghUserId), accountId, `gh${ghUserId}`, `${ghUserId}@example.test`, now),
    env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(raw), accountId, now, now + 86_400_000),
    ...groups.map(g => env.ACCOUNTS.prepare("INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, provider_id, verified_at, expires_at) VALUES ('github', ?, ?, ?, ?, ?, ?, ?)").bind(String(ghUserId), accountId, g, g.split(':')[1], ORG_IDS[g] ?? null, now, now + 86_400_000)),
  ]);
  return { accountId, ghUserId, service: `__Host-tendriller=${raw}` };
}

export async function webhook(event: string, payload: object) {
  const secret = 'org-webhook-secret';
  (env as unknown as Record<string, string>).GITHUB_ORG_WEBHOOK_SECRET = secret;
  const body = JSON.stringify(payload);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))));
  return req('/api/webhooks/github-org', { method: 'POST', anonymous: true, headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': event, 'X-Hub-Signature-256': `sha256=${sig}` }, body });
}

const open: { close(): Promise<unknown> }[] = [];
/** After each test. */
export const closePages = async () => { for (const a of open.splice(0)) await a.close().catch(() => {}); };

const sandbox = () => new QuickJsSandbox({ wasmModule: quickJsWasm });
const NOTES = 'export default { reduce(state, tx) { return { ok: true, state: [...(state ?? []), tx.payload] } }, query(state) { return state ?? [] } }';

/** A private page with a `notes` topic: the host lets in whom the page invites, and `rules` say what a group gives. */
export async function page(rules: Record<string, string> = { 'github-org:acme': 'writer' }, signedIn: string | null = 'writer', windows?: { intervalMs: number; quietMs: number }) {
  const h = await create();
  await applyPlanToAccount(env, h.account!, 'team');
  const host = connectLogService(logBase(h), { fetch: (i, init) => req(String(i), init) });
  const info = await (await req(`${logBase(h)}/page`)).json() as { issuerPublicKeyHex: string; anchorKeyHex: string };
  const group = hex(crypto.getRandomValues(new Uint8Array(32))), key = generateEpochKey(), owner = createLogIdentity();
  const genesis = await createLog(host, {
    creator: owner, creatorAccountId: h.account!, trustedIssuers: [info.issuerPublicKeyHex],
    domains: [{ domain: 'page', privacy: { content: { group } }, isDefaultDomain: true, topics: ['notes'] }],
    grants: signedIn ? [{ subject: '@signed-in', role: signedIn, target: 'page' }] : [], initialGroups: [groupEpoch(group, key)],
    ...(windows ? { finality: notaryPolicy(info.anchorKeyHex, windows) } : {}),
  });
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const setup = new LogSession({ logId: genesis.logId, identity: owner, host, domains: genesis.domains, modules: { cas, sandbox: sandbox() } });
  await setup.bootFromHost();
  const module = `cas:sha256-${await cas.put(new TextEncoder().encode(NOTES), [], 'public')}`;
  expect((await setup.bindTopic({ domain: 'page', topic: 'notes', module, initialState: [] })).ok).toBe(true);
  const session = async (identity: LogPrincipalIdentity, at: typeof host) => {
    const app = await LogApplicationSession.open({ genesis, identity, host: at, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: sandbox() });
    open.push(app);
    return app;
  };
  const app = await session(owner, host);
  app.session.setGroupKey(group, key);
  await app.sync();
  for (const [rule, role] of Object.entries(rules)) await app.grant({ subject: `org:${rule}`, role, target: 'page' });

  /** Opens the page's plain URL (or a guest link) signed in to the service: the page's cookie, or what the service answers. */
  const visit = async (who: { service: string }, link: string = h.page_url) => {
    const pageKey = new URL(link).pathname.split('/')[2]!;
    const auth = await req(`/auth/page?tendril=${h.id}&key=${pageKey}`, { anonymous: true, headers: { Cookie: who.service }, redirect: 'manual' });
    if (auth.status !== 303) return { status: auth.status, text: await auth.text(), cookie: null };
    const redeem = await req(auth.headers.get('Location')!, { anonymous: true, redirect: 'manual' });
    return { status: redeem.status, text: '', cookie: redeem.headers.get('Set-Cookie')?.split(';')[0] ?? null };
  };
  type Attested = { identity: LogPrincipalIdentity; cookie: string; attestation: Parameters<LogApplicationSession['join']>[0] };
  /** Signs in to the page (by its URL or a guest link) and has the host attest a device of theirs. */
  const attest = async (who: Awaited<ReturnType<typeof member>>, identity = createLogIdentity(), link: string = h.page_url): Promise<Attested> => {
    const { cookie } = await visit(who, link);
    if (!cookie) throw Error('the page did not open');
    const headers = { 'Content-Type': 'application/json', Cookie: cookie, Origin: new URL(h.page_url).origin };
    const attestation = await (await req(`${logBase({ ...h, page_url: link })}/attest`, { method: 'POST', headers, body: JSON.stringify({ deviceHex: identity.publicKeyHex }) })).json() as { error?: { code: string } };
    if (attestation.error) throw Error(attestation.error.code);
    return { identity, cookie, attestation: { accountId: who.accountId, attestation: attestation as never } };
  };
  /** The page's log service for whoever asks: no page session. */
  const service = connectLogService(logBase(h), { fetch: (i, init) => req(String(i), { ...init, anonymous: true }) });
  /** The device alone, as a program that keeps its key and no page session. */
  const device = (identity: LogPrincipalIdentity, through: LogServiceApi = service) => session(identity, through);
  const join = async (who: Awaited<ReturnType<typeof member>>, identity?: LogPrincipalIdentity, link?: string) => {
    const attested = await attest(who, identity, link), own = await device(attested.identity);
    await own.sync();
    await own.join(attested.attestation);
    await app.sync(); await app.sync(); await own.sync();
    return { app: own, identity: attested.identity, cookie: attested.cookie };
  };
  const role = (principalHex: string) => inDO(h.id, async t => {
    const service = logServiceHost(t).service;
    return pageRoleOf(await service.heldGenesis(genesis.logId), await service.authorityRegisters(genesis.logId), principalHex);
  });
  const departures = async () => {
    const res = await req(`${logBase(h)}/departures`);
    expect(res.status).toBe(200);
    return (await res.json() as { departures: Record<string, unknown>[] }).departures;
  };
  return { h, app, owner, genesis, group, key, service, session, attest, device, join, role, visit, departures };
}

let written = 0;
/** What `can` last had a device write. */
export const lastNote = () => `note ${written}`;
/** What a device can do now: whether the host takes its write, and whether a note `from` writes reaches it. */
export async function can(device: LogApplicationSession, from: LogApplicationSession): Promise<{ write: boolean; read: boolean }> {
  const notes = async (app: LogApplicationSession) => await app.query('notes', null) as string[];
  const note = `note ${++written}`, mine = `note ${++written}`;
  await from.write('notes', 'add', note); await from.sync();
  // A device that has just joined computes the topic beside its first sync, and has an empty one for some 100 ms
  let read = false;
  for (const end = Date.now() + 2000; !read && Date.now() < end; await new Promise(next => setTimeout(next, 20))) {
    const synced = await device.sync().then(() => true, () => false);
    read = await notes(device).then(list => list.includes(note), () => false);
    if (!synced || !device.can('read')) break;
  }
  await device.write('notes', 'add', mine).catch(() => {});
  await device.sync().catch(() => {});
  await from.sync();
  return { read, write: (await notes(from)).includes(mine) };
}
export const BOTH = { read: true, write: true }, NEITHER = { read: false, write: false };

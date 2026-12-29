// People and devices that reach a private page as a browser does: the sign-in at the page's gate,
// the invite route, the page's log service, and Home. Nothing hands keys over by hand: what a
// device gets here it gets from the service or from what its person holds.
import { afterEach, expect } from 'vitest';
import { env } from 'cloudflare:workers';
import { MemoryBytesStore, type LogApplicationSession } from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import quickJsWasm from '@chronolog/peer-session/quickjs.wasm';
import * as homeDomain from '../../../docs/tutorial/templates/home/domain.ts';
import { admissionExtensions } from '../../../session/log-admission.ts';
import { centralAccessRoute, setCentralAccess } from '../../../session/log-central-access.ts';
import { homeFollowing } from '../../../session/log-home-delegation.ts';
import { assistantsRoute, HOME_INBOX_ENTRY, homeExtensions, homeInboxRoute, homePageRoutes, homeRecoveryBackup, hostKeysRoute } from '../../../session/log-home.ts';
import { accountRoleOf, registersOf } from '../../../session/log-grants.ts';
import { openLogPage } from '../../../session/log-page.ts';
import { sha256Hex } from '../../src/ids';
import { hostedReducerSandbox } from '../../src/mcp-log-session';
import { BASE, create, createPage, req, sleep, type Handle } from '../helpers';

const NOTES = {
  imports: { 'app/notes': `export default {
    reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), { text: String(tx.payload.arguments.text) }] }; },
    query(state) { return state; },
  };` },
  topics: { notes: { module: 'app/notes', initialState: [] } },
};
/** How long a person waits for the page's content before it counts as not coming. */
export const PATIENCE_MS = 20_000;

export interface Person { readonly account: string; readonly subject: string; readonly email: string; readonly cookie: string }
/** A page as one browser reaches it after the gate let it in: its address and its page session. */
export interface Entry { readonly base: string; readonly cookie: string }
export interface Device { readonly app: LogApplicationSession; readonly store: MemoryBytesStore; readonly at: Entry; readonly fetch: typeof fetch;
  readonly admission: Record<string, (...args: any[]) => Promise<any>>; readonly background: Promise<{ failures: readonly unknown[] }>; readonly invite: string | null }
export type HomeDevice = Device & { readonly home: Record<string, (...args: any[]) => Promise<any>> };

export const running = new Set<Device>();
export const close = async (device: Device) => { running.delete(device); await device.app.close(); };
afterEach(async () => { for (const device of [...running]) await close(device).catch(() => {}); });

/** Somebody who signs in with an account of their own. */
export async function person(email = `person-${crypto.randomUUID()}@example.com`): Promise<Person> {
  const account = crypto.randomUUID(), subject = crypto.randomUUID(), raw = `test-${crypto.randomUUID()}`, now = Date.now();
  await env.ACCOUNTS!.batch([
    env.ACCOUNTS!.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(account, now, email),
    env.ACCOUNTS!.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('google', ?, ?, ?, ?, ?)").bind(subject, account, email.split('@')[0]!, email, now),
    env.ACCOUNTS!.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES ('google', ?, ?)").bind(subject, email),
    env.ACCOUNTS!.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(raw), account, now, now + 86_400_000),
  ]);
  return { account, subject, email, cookie: `__Host-tendriller=${raw}` };
}
export const ownerOf = (h: Handle): Person => ({ account: h.account!, subject: h.account!, email: '', cookie: h.session! });

/** Follow the gate's answer to the page, as a browser does. */
export async function arrive(location: string | null, who: Person): Promise<Entry> {
  if (!location || !/\/_tendril\/auth\/session\?code=/u.test(location)) throw new Error(`the gate sent the browser elsewhere: ${location}`);
  const session = await req(location, { redirect: 'manual', headers: { Cookie: who.cookie } });
  const cookie = session.headers.get('Set-Cookie')?.split(';')[0];
  if (!cookie) throw new Error(`no page session: ${session.status}`);
  return { base: location.slice(0, location.indexOf('_tendril/auth/session')), cookie };
}
/** Open the page's address signed in as `who`; `key` is a sharing link's, else the page's own address. */
export async function enter(h: Handle, who: Person, key = new URL(h.page_url).pathname.split('/')[2]!): Promise<Entry> {
  const gate = await req(`/auth/page?tendril=${h.id}&key=${key}`, { headers: { Cookie: who.cookie }, redirect: 'manual' });
  if (gate.status !== 303 && gate.status !== 302) throw new Error(`the page's gate refused: ${gate.status} ${(await gate.text()).replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').slice(0, 300)}`);
  return arrive(gate.headers.get('Location'), who);
}
/** Open an invitation signed in as `who`, as the page behind `/invite/…` does. */
export async function enterByInvite(h: Handle, who: Person, invite: { inviteId: string; fragment: string }): Promise<Entry> {
  const res = await req('/api/invites/redeem', { method: 'POST', headers: { Cookie: who.cookie, Origin: BASE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ tendril: h.id, invite: invite.inviteId, fragment: invite.fragment }) });
  if (!res.ok) throw new Error(`the invitation was refused: ${res.status} ${await res.text()}`);
  return arrive(((await res.json()) as { url: string }).url, who);
}

/** Open the page on a device: a new one, or with `store` one that was here before. */
export async function open(at: Entry, { store = new MemoryBytesStore(), identity, program = NOTES as Record<string, unknown>, sandbox = new QuickJsSandbox({ wasmModule: quickJsWasm }), privateLog = true }: { store?: MemoryBytesStore; identity?: LogApplicationSession['identity']; program?: Record<string, unknown>; sandbox?: QuickJsSandbox; privateLog?: boolean } = {}): Promise<Device> {
  const origin = new URL(at.base).origin;
  const fetcher = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Cookie', at.cookie);
    headers.set('Origin', origin);
    return req(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, { ...init, headers });
  }) as typeof fetch;
  const opened = await openLogPage({ base: at.base, store, ...(identity ? { identity } : {}), privateLog, syncIntervalMs: 0, peers: false, sandbox, fetch: fetcher, ...program } as Parameters<typeof openLogPage>[0]);
  const device: Device = { app: opened.app as unknown as LogApplicationSession, store, at, fetch: fetcher, background: opened.background as Device['background'],
    invite: (opened.page as { invite?: string }).invite ?? null,
    admission: admissionExtensions(opened.app, { inviteEmail: opened.inviteEmail, invitesAt: opened.page.invitesAt, inviteSignIn: opened.inviteSignIn, refresh: opened.refreshRoles }).methods as unknown as Device['admission'] };
  running.add(device);
  return device;
}
export const texts = (device: Device) => ((device.app.topic('notes') ?? []) as { text: string }[]).map(note => note.text);
const situation = (device: Device) => JSON.stringify({ member: device.app.isMember(), phase: device.app.status.phase, awaitingKeys: device.app.status.awaitingKeys,
  pending: device.app.status.pendingOperations, error: device.app.status.syncError, notes: texts(device) });
export async function until(device: Device, what: string, ok: () => boolean | Promise<boolean>, patience = PATIENCE_MS): Promise<void> {
  const end = Date.now() + patience;
  while (!await ok()) {
    if (Date.now() > end) {
      const kept = await Promise.race([device.background.then(b => JSON.stringify(b.failures)), sleep(100).then(() => 'still at it')]);
      throw new Error(`${what}: not within ${patience / 1000} s; ${situation(device)}; keeping in step: ${kept}`);
    }
    await sleep(100);
    await device.app.sync();
  }
}
export async function write(device: Device, text: string): Promise<void> {
  await device.app.write('notes', 'add', { command: 'add', arguments: { text } });
  await until(device, `"${text}" is sent`, () => device.app.status.pendingOperations === 0 && !device.app.status.awaitingKeys);
}
/** The page's first device: makes its log, keeps it in step with the service and writes the first note. */
export async function first(at: Entry): Promise<Device> {
  const device = await open(at);
  expect((await device.background).failures).toEqual([]);
  await write(device, 'from the first device');
  return device;
}
export const centralOff = async (device: Device) => {
  await setCentralAccess(device.app, centralAccessRoute(new URL('_tendril/log/central-access', device.at.base).href, device.fetch), false);
  await device.app.sync();
};

/**
 * What every case asks: with nobody else there, a new device sees `sees` and, unless it may only
 * read, what it writes is there for the next device that comes alone.
 */
export async function alone(at: Entry, { sees, writes, by = async () => {} }: { sees: readonly string[]; writes?: string; by?: (device: Device) => Promise<unknown> }): Promise<Device> {
  expect(running.size, 'nobody else is there').toBe(0);
  const device = await open(at);
  await by(device);
  await until(device, 'the page shows its content', () => sees.every(text => texts(device).includes(text)));
  if (writes !== undefined) await write(device, writes);
  await close(device);
  return device;
}
export const redeem = (fragment: string) => (device: Device) => device.admission['admission.redeem']!(fragment);

/** The account's Home, with its program and its owner methods, as the page Worker opens it. */
export async function openHome(at: Entry, store?: MemoryBytesStore): Promise<HomeDevice> {
  const device = await open(at, { ...(store ? { store } : {}), program: { imports: homeDomain.imports, topics: homeDomain.topics, groups: homeDomain.groups }, sandbox: hostedReducerSandbox() });
  const home = homeExtensions(device.app as unknown as Parameters<typeof homeExtensions>[0], {
    identity: device.app.identity as never, backup: homeRecoveryBackup(at.base, device.fetch), inbox: homeInboxRoute(at.base, device.fetch),
    pages: homePageRoutes(at.base, device.fetch), central: centralAccessRoute(new URL('_tendril/log/central-access', at.base).href, device.fetch),
    hostKeys: hostKeysRoute(at.base, device.fetch), assistants: assistantsRoute(at.base, device.fetch), sandbox: hostedReducerSandbox as never,
  });
  return Object.assign(device, { home: home.methods as unknown as HomeDevice['home'] });
}
/** Makes `h` the account's Home and opens it: it has published its list, which pages follow from their next opening. */
export async function homeOf(h: Handle, owner: Person): Promise<HomeDevice> {
  await env.ACCOUNTS!.prepare("INSERT INTO home_tendrils (scope_kind, scope_id, tendril_id, set_by_account, updated_at) VALUES ('account', ?, ?, ?, ?)")
    .bind(owner.account, h.id, owner.account, Date.now()).run();
  const home = await openHome(await enter(h, owner));
  expect((await home.background).failures).toEqual([]);
  expect((await home.home['homeInbox.ensure']!()).inbox).toMatch(/^[0-9a-f]+$/u);
  // Home does this by itself a moment after its list changed
  await home.home['homeDelegation.publish']!();
  return home;
}
/** An account with a Home (`h`) and a private page (`p`) linked to it, both opened once by the owner. */
export async function homeAndPage(): Promise<{ h: Handle; p: Handle; owner: Person; home: HomeDevice; page: Device }> {
  const h = await create();
  const owner = ownerOf(h);
  const p = await createPage({ token: h.token, agent: h.agent });
  const home = await homeOf(h, owner);
  const page = await first(await enter(p, owner));
  expect(page.app.keyrings({ scope: 'home' })).toHaveLength(1);
  expect(homeFollowing(page.app).following).toBe(true);
  return { h, p, owner, home, page };
}
/** As most pages are: private, of an owner with a Home, whose list it follows. Home is closed again. */
export async function pageOfAHome() {
  const { p, owner, home, page } = await homeAndPage();
  await close(home);
  return { p, owner, page };
}
/** A device of somebody who may let others in opens the page and leaves again: it reads `sees`, and gives an invited account the role its invitation gave by name. */
export async function comesBy(p: Handle, who: Person, device: Device, sees: readonly string[], guest: Person, role = 'writer') {
  const back = await open(await enter(p, who), { store: device.store });
  expect((await back.background).failures).toEqual([]);
  await until(back, 'the device reads the page', () => sees.every(text => texts(back).includes(text)));
  expect(accountRoleOf(registersOf(back.app as never), guest.account)).toBe(role);
  await close(back);
}
/** Home, opened on this new device, opens the page here: it gives the page's secret, sealed for Home by the page's owner. */
export const throughHome = (home: HomeDevice, p: Handle) => async (device: Device) => {
  await until(home, 'Home has its links', () => Boolean((home.app.topic('access') as { links?: Record<string, unknown> } | undefined)?.links?.[HOME_INBOX_ENTRY]));
  const { seal } = await (await device.fetch(new URL('_tendril/log/home-seal', device.at.base).href)).json() as { seal: unknown };
  const { secret } = await home.home['homeLink.secret']!({ logId: device.app.logId, origin: new URL(device.at.base).origin, pageId: p.id, seal });
  await close(home);
  await device.admission['admission.keyring.unlock']!(secret);
};

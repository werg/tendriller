// Getting in alone. On a private page that does not ask for approval of each device, a new device
// opens the page, reads what is there and writes, with every other device and every agent closed.
// Each case is one way in, through the service's own routes as a browser takes them: the sign-in at
// the page's gate, the invite route, the page's log service, and Home. No case hands keys over by
// hand: what a device gets here it gets from the service or from what its person holds.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { MemoryBytesStore, QuickJsSandbox, type LogApplicationSession } from '@chronolog/peer-session/log-service';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import * as homeDomain from '../../docs/tutorial/templates/home/domain.mjs';
import { admissionExtensions } from '../../session/log-admission.mjs';
import { centralAccessRoute, setCentralAccess } from '../../session/log-central-access.mjs';
import { homeFollowing } from '../../session/log-home-delegation.mjs';
import { HOME_INBOX_ENTRY, homeExtensions, homeInboxRoute, homePageRoutes, homeRecoveryBackup } from '../../session/log-home.mjs';
import { accountRoleOf, registersOf } from '../../session/log-grants.mjs';
import { openLogPage } from '../../session/log-page.mjs';
import { applyPlanToAccount } from '../src/billing/entitlements';
import { recordGoogleWorkspaceDomain } from '../src/groups/org-groups';
import { sha256Hex } from '../src/ids';
import { hostedReducerSandbox } from '../src/mcp-log-session';
import { BASE, create, createPage, inDO, req, sleep, type Handle } from './helpers';

const NOTES = {
  imports: { 'app/notes': `export default {
    reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), { text: String(tx.payload.arguments.text) }] }; },
    query(state) { return state; },
  };` },
  topics: { notes: { module: 'app/notes', initialState: [] } },
};
/** How long a person waits for the page's content before it counts as not coming. */
const PATIENCE_MS = 20_000;

interface Person { readonly account: string; readonly subject: string; readonly email: string; readonly cookie: string }
/** A page as one browser reaches it after the gate let it in: its address and its page session. */
interface Entry { readonly base: string; readonly cookie: string }
interface Device { readonly app: LogApplicationSession; readonly store: MemoryBytesStore; readonly at: Entry; readonly fetch: typeof fetch;
  readonly admission: Record<string, (...args: any[]) => Promise<any>>; readonly background: Promise<{ failures: readonly unknown[] }>; readonly invite: string | null }
type HomeDevice = Device & { readonly home: Record<string, (...args: any[]) => Promise<any>> };

const running = new Set<Device>();
const close = async (device: Device) => { running.delete(device); await device.app.close(); };
afterEach(async () => { for (const device of [...running]) await close(device).catch(() => {}); });

/** Somebody who signs in with an account of their own. */
async function person(email = `person-${crypto.randomUUID()}@example.com`): Promise<Person> {
  const account = crypto.randomUUID(), subject = crypto.randomUUID(), raw = `test-${crypto.randomUUID()}`, now = Date.now();
  await env.ACCOUNTS!.batch([
    env.ACCOUNTS!.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(account, now, email),
    env.ACCOUNTS!.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('google', ?, ?, ?, ?, ?)").bind(subject, account, email.split('@')[0]!, email, now),
    env.ACCOUNTS!.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES ('google', ?, ?)").bind(subject, email),
    env.ACCOUNTS!.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(raw), account, now, now + 86_400_000),
  ]);
  return { account, subject, email, cookie: `__Host-tendriller=${raw}` };
}
const ownerOf = (h: Handle): Person => ({ account: h.account!, subject: h.account!, email: '', cookie: h.session! });

/** Follow the gate's answer to the page, as a browser does. */
async function arrive(location: string | null, who: Person): Promise<Entry> {
  if (!location || !/\/_tendril\/auth\/session\?code=/u.test(location)) throw new Error(`the gate sent the browser elsewhere: ${location}`);
  const session = await req(location, { redirect: 'manual', headers: { Cookie: who.cookie } });
  const cookie = session.headers.get('Set-Cookie')?.split(';')[0];
  if (!cookie) throw new Error(`no page session: ${session.status}`);
  return { base: location.slice(0, location.indexOf('_tendril/auth/session')), cookie };
}
/** Open the page's address signed in as `who`; `key` is a sharing link's, else the page's own address. */
async function enter(h: Handle, who: Person, key = new URL(h.page_url).pathname.split('/')[2]!): Promise<Entry> {
  const gate = await req(`/auth/page?tendril=${h.id}&key=${key}`, { headers: { Cookie: who.cookie }, redirect: 'manual' });
  if (gate.status !== 303 && gate.status !== 302) throw new Error(`the page's gate refused: ${gate.status} ${(await gate.text()).replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').slice(0, 300)}`);
  return arrive(gate.headers.get('Location'), who);
}
/** Open an invitation signed in as `who`, as the page behind `/invite/…` does. */
async function enterByInvite(h: Handle, who: Person, invite: { inviteId: string; fragment: string }): Promise<Entry> {
  const res = await req('/api/invites/redeem', { method: 'POST', headers: { Cookie: who.cookie, Origin: BASE, 'Content-Type': 'application/json' },
    body: JSON.stringify({ tendril: h.id, invite: invite.inviteId, fragment: invite.fragment }) });
  if (!res.ok) throw new Error(`the invitation was refused: ${res.status} ${await res.text()}`);
  return arrive(((await res.json()) as { url: string }).url, who);
}

/** Open the page on a device: a new one, or with `store` one that was here before. */
async function open(at: Entry, { store = new MemoryBytesStore(), program = NOTES as Record<string, unknown>, sandbox = new QuickJsSandbox({ wasmModule: quickJsWasm }) } = {}): Promise<Device> {
  const origin = new URL(at.base).origin;
  const fetcher = ((input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('Cookie', at.cookie);
    headers.set('Origin', origin);
    return req(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, { ...init, headers });
  }) as typeof fetch;
  const opened = await openLogPage({ base: at.base, store, privateLog: true, syncIntervalMs: 0, peers: false, sandbox, fetch: fetcher, ...program } as Parameters<typeof openLogPage>[0]);
  const device: Device = { app: opened.app as unknown as LogApplicationSession, store, at, fetch: fetcher, background: opened.background as Device['background'],
    invite: (opened.page as { invite?: string }).invite ?? null,
    admission: admissionExtensions(opened.app, { inviteEmail: opened.inviteEmail, inviteSignIn: opened.inviteSignIn }).methods as unknown as Device['admission'] };
  running.add(device);
  return device;
}
const texts = (device: Device) => ((device.app.topic('notes') ?? []) as { text: string }[]).map(note => note.text);
const situation = (device: Device) => JSON.stringify({ member: device.app.isMember(), phase: device.app.status.phase, awaitingKeys: device.app.status.awaitingKeys,
  pending: device.app.status.pendingOperations, error: device.app.status.syncError, notes: texts(device) });
async function until(device: Device, what: string, ok: () => boolean | Promise<boolean>, patience = PATIENCE_MS): Promise<void> {
  const end = Date.now() + patience;
  while (!await ok()) {
    if (Date.now() > end) throw new Error(`${what}: not within ${patience / 1000} s; ${situation(device)}`);
    await sleep(100);
    await device.app.sync();
  }
}
async function write(device: Device, text: string): Promise<void> {
  await device.app.write('notes', 'add', { command: 'add', arguments: { text } });
  await until(device, `"${text}" is sent`, () => device.app.status.pendingOperations === 0 && !device.app.status.awaitingKeys);
}
/** The page's first device: makes its log, keeps it in step with the service and writes the first note. */
async function first(at: Entry): Promise<Device> {
  const device = await open(at);
  expect((await device.background).failures).toEqual([]);
  await write(device, 'from the first device');
  return device;
}
const centralOff = async (device: Device) => {
  await setCentralAccess(device.app, centralAccessRoute(new URL('_tendril/log/central-access', device.at.base).href, device.fetch), false);
  await device.app.sync();
};

/**
 * What every case asks: with nobody else there, a new device sees `sees` and, unless it may only
 * read, what it writes is there for the next device that comes alone.
 */
async function alone(at: Entry, { sees, writes, by = async () => {} }: { sees: readonly string[]; writes?: string; by?: (device: Device) => Promise<unknown> }): Promise<Device> {
  expect(running.size, 'nobody else is there').toBe(0);
  const device = await open(at);
  await by(device);
  await until(device, 'the page shows its content', () => sees.every(text => texts(device).includes(text)));
  if (writes !== undefined) await write(device, writes);
  await close(device);
  return device;
}
const redeem = (fragment: string) => (device: Device) => device.admission['admission.redeem']!(fragment);

/** The account's Home, with its program and its owner methods, as the page Worker opens it. */
async function openHome(at: Entry, store?: MemoryBytesStore): Promise<HomeDevice> {
  const device = await open(at, { ...(store ? { store } : {}), program: { imports: homeDomain.imports, topics: homeDomain.topics, groups: homeDomain.groups }, sandbox: hostedReducerSandbox() });
  const home = homeExtensions(device.app as unknown as Parameters<typeof homeExtensions>[0], {
    identity: device.app.identity as never, backup: homeRecoveryBackup(at.base, device.fetch), inbox: homeInboxRoute(at.base, device.fetch),
    pages: homePageRoutes(at.base, device.fetch), central: centralAccessRoute(new URL('_tendril/log/central-access', at.base).href, device.fetch),
  });
  return Object.assign(device, { home: home.methods as unknown as HomeDevice['home'] });
}
/** Makes `h` the account's Home and opens it: it has published its list, which pages follow from their next opening. */
async function homeOf(h: Handle, owner: Person): Promise<HomeDevice> {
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
async function homeAndPage(): Promise<{ h: Handle; p: Handle; owner: Person; home: HomeDevice; page: Device }> {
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
async function pageOfAHome() {
  const { p, owner, home, page } = await homeAndPage();
  await close(home);
  return { p, owner, page };
}
/** A device of somebody who may let others in opens the page and leaves again: it reads `sees`, and gives an invited account the role its invitation gave by name. */
async function comesBy(p: Handle, who: Person, device: Device, sees: readonly string[], guest: Person, role = 'writer') {
  const back = await open(await enter(p, who), { store: device.store });
  expect((await back.background).failures).toEqual([]);
  await until(back, 'the device reads the page', () => sees.every(text => texts(back).includes(text)));
  expect(accountRoleOf(registersOf(back.app as never), guest.account)).toBe(role);
  await close(back);
}
/** Home, opened on this new device, opens the page here: it gives the page's secret, sealed for Home by the page's owner. */
const throughHome = (home: HomeDevice, p: Handle) => async (device: Device) => {
  await until(home, 'Home has its links', () => Boolean((home.app.topic('homeAccess') as Record<string, unknown> | undefined)?.[HOME_INBOX_ENTRY]));
  const { seal } = await (await device.fetch(new URL('_tendril/log/home-seal', device.at.base).href)).json() as { seal: unknown };
  const { secret } = await home.home['homeLink.secret']!({ logId: device.app.logId, origin: new URL(device.at.base).origin, pageId: p.id, seal });
  await close(home);
  await device.admission['admission.keyring.unlock']!(secret);
};

describe('getting into a private page alone, the host keeping a key (the default)', () => {
  it('own account on a new device', async () => {
    const h = await create(), owner = ownerOf(h);
    await close(await first(await enter(h, owner)));
    await alone(await enter(h, owner), { sees: ['from the first device'], writes: 'from the second' });
    await alone(await enter(h, owner), { sees: ['from the first device', 'from the second'] });
  });

  it('own account on a new device, the page closed the moment it was made', async () => {
    const h = await create(), owner = ownerOf(h);
    // The page's log exists; whatever the first device still wanted to do after that, it does not do
    await close(await open(await enter(h, owner)));
    await alone(await enter(h, owner), { sees: [], writes: 'from the second' });
    await alone(await enter(h, owner), { sees: ['from the second'] });
  });

  it('own account on a new device, on a page whose own devices settle its log', async () => {
    const h = await create(), owner = ownerOf(h), at = await enter(h, owner);
    const chosen = await req(new URL('_tendril/log/finality', at.base).href, { method: 'PUT', headers: { Cookie: at.cookie, Origin: new URL(at.base).origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ finality: 'owners' }) });
    expect(chosen.status).toBe(200);
    await close(await first(at));
    await alone(await enter(h, owner), { sees: ['from the first device'], writes: 'from the second' });
    await alone(await enter(h, owner), { sees: ['from the first device', 'from the second'] });
  });

  it('somebody signed in, with the role everyone gets', async () => {
    const h = await create(), owner = ownerOf(h);
    await close(await first(await enter(h, owner)));
    const { key } = await inDO(h.id, t => t.createLink('guest', 'Friends', 86_400));
    await alone(await enter(h, await person(), key), { sees: ['from the first device'], writes: 'from a friend' });
    await alone(await enter(h, owner), { sees: ['from the first device', 'from a friend'] });
  });

  it('somebody of an organization the page names', async () => {
    const h = await create(), owner = ownerOf(h);
    await applyPlanToAccount(env, owner.account, 'team');
    const device = await first(await enter(h, owner));
    await device.app.grant({ subject: 'org:google-domain:alone.example', role: 'writer', target: 'page' });
    await close(device);
    const colleague = await person('colleague@alone.example');
    await recordGoogleWorkspaceDomain(env, colleague.subject, colleague.account, 'alone.example');
    await alone(await enter(h, colleague), { sees: ['from the first device'], writes: 'from a colleague' });
    await alone(await enter(h, owner), { sees: ['from the first device', 'from a colleague'] });
  });

  it('somebody of the team the page belongs to', async () => {
    const h = await create(), owner = ownerOf(h), p = await createPage({ token: h.token, agent: h.agent });
    await enter(p, owner);
    const teamId = `team${crypto.randomUUID().replace(/-/gu, '').slice(0, 12)}`, now = Date.now(), member = await person();
    await env.ACCOUNTS!.batch([
      env.ACCOUNTS!.prepare("INSERT INTO teams (id, slug, name, home_tendril_id, created_by_account, created_at, updated_at) VALUES (?, ?, 'Team', ?, ?, ?, ?)").bind(teamId, `a-${teamId.slice(4, 12)}`, h.id, owner.account, now, now),
      env.ACCOUNTS!.prepare('UPDATE tendrils SET owner_team_id = ? WHERE id = ?').bind(teamId, p.id),
      ...([[owner.account, 'owner'], [member.account, 'member']] as const).map(([id, role]) =>
        env.ACCOUNTS!.prepare('INSERT INTO team_members (team_id, account_id, role, joined_at, expires_at) VALUES (?, ?, ?, ?, NULL)').bind(teamId, id, role, now)),
    ]);
    await close(await first(await enter(p, owner)));
    await alone(await enter(p, member), { sees: ['from the first device'], writes: 'from the team' });
    await alone(await enter(p, owner), { sees: ['from the first device', 'from the team'] });
  });

  it('somebody who holds a role through Home\'s list, on a page they never opened', async () => {
    const { h, p, owner, home, page } = await homeAndPage();
    const invite = await home.admission['admission.invite']!({ role: 'writer' });
    const friend = await person();
    const friendsHome = await openHome(await enterByInvite(h, friend, invite));
    await redeem(invite.fragment)(friendsHome);
    await close(friendsHome);
    await until(home, 'Home knows the friend', () => home.app.members().some(m => m.accountId === friend.account));
    await home.home['homeDelegation.publish']!();
    // The page takes Home's list over while its owner has it open
    await until(page, 'the page follows Home', () => inDO(p.id, t => t.db.get<string[]>('member_account_ids', []).includes(friend.account)));
    await close(page);
    await close(home);
    await alone(await enter(p, friend), { sees: ['from the first device'], writes: 'from a friend' });
    await alone(await enter(p, friend), { sees: ['from the first device', 'from a friend'] });
    await alone(await enter(p, owner), { sees: ['from the first device', 'from a friend'] });
    // Home itself opens on their next device too, with no invitation
    const again = await openHome(await enter(h, friend));
    await until(again, 'Home opens', () => again.app.isMember() && !again.app.status.awaitingKeys);
  });

  for (const [who, before] of [['an account that exists', true], ['nobody who was here before', false]] as const) {
    it(`invited by e-mail, ${who}`, async () => {
      const { p, owner, page } = await pageOfAHome(), email = `guest-${crypto.randomUUID()}@example.com`;
      const existing = before ? await person(email) : null;
      const invite = await page.admission['admission.invite']!({ role: 'writer', binding: { kind: 'email', email } });
      expect(invite.link).toBe(`${BASE}/invite/${p.id}/${invite.inviteId}#${invite.fragment}`);
      await close(page);
      await expect(enterByInvite(p, await person(), invite)).rejects.toThrow(/refused/u);
      const guest = existing ?? await person(email);
      await alone(await enterByInvite(p, guest, invite), { sees: ['from the first device'], writes: 'from a guest', by: redeem(invite.fragment) });
      await comesBy(p, owner, page, ['from a guest'], guest);
      // The guest's next device needs no new invitation, and may open the one they got again
      await alone(await enter(p, guest), { sees: ['from the first device', 'from a guest'], writes: 'from the guest\'s second' });
      await alone(await enterByInvite(p, guest, invite), { sees: ['from the guest\'s second'], by: redeem(invite.fragment) });
      await expect(enter(p, await person())).rejects.toThrow(/refused: 403/u);
    });
  }

  it('a link for one person to write', async () => {
    const { p, owner, page } = await pageOfAHome(), guest = await person();
    const invite = await page.admission['admission.invite']!({ role: 'writer' });
    await close(page);
    const theirs = await alone(await enterByInvite(p, guest, invite), { sees: ['from the first device'], writes: 'from a guest', by: redeem(invite.fragment) });
    // The same device again, at the page's own address
    const again = await open(await enter(p, guest), { store: theirs.store });
    await until(again, 'their device is in', () => again.app.isMember() && texts(again).includes('from a guest'));
    await close(again);
    await comesBy(p, owner, page, ['from a guest'], guest);
    await alone(await enter(p, guest), { sees: ['from the first device', 'from a guest'], writes: 'from the guest\'s second' });
    await alone(await enterByInvite(p, guest, invite), { sees: ['from the guest\'s second'], by: redeem(invite.fragment) });
    // Nobody else comes in: not with the used link, not at the page's address
    await expect(enterByInvite(p, await person(), invite)).rejects.toThrow(/refused/u);
    await expect(enter(p, await person())).rejects.toThrow(/refused: 403/u);
  });

  it('a link for one person to write, on a page made before its owner had a Home: it follows Home from the owner\'s next visit', async () => {
    const h = await create(), owner = ownerOf(h), guest = await person(), p = await createPage({ token: h.token, agent: h.agent });
    const page = await first(await enter(p, owner));
    const invite = await page.admission['admission.invite']!({ role: 'writer' });
    await close(page);
    await alone(await enterByInvite(p, guest, invite), { sees: ['from the first device'], writes: 'from a guest', by: redeem(invite.fragment) });
    // Until then signing in lets a person's devices write; from then on only what names them does
    const home = await homeOf(h, owner);
    await close(home);
    await comesBy(p, owner, page, ['from a guest'], guest);
    await alone(await enter(p, guest), { sees: ['from the first device', 'from a guest'], writes: 'from the guest\'s second' });
  });

  it('a link for one person to administer: nobody else needs to come by, and their device does it for others', async () => {
    const { p, page } = await pageOfAHome(), [admin, guest] = [await person(), await person()];
    const [toAdminister, toWrite] = [await page.admission['admission.invite']!({ role: 'admin' }), await page.admission['admission.invite']!({ role: 'writer' })];
    await close(page);
    const accepted = await alone(await enterByInvite(p, admin, toAdminister), { sees: ['from the first device'], writes: 'from an administrator', by: redeem(toAdminister.fragment) });
    const next = await alone(await enter(p, admin), { sees: ['from an administrator'], writes: 'from the administrator\'s second' });
    expect([accepted, next].map(d => d.app.can('admit') && d.app.can('bind'))).toEqual([true, true]);
    await alone(await enterByInvite(p, guest, toWrite), { sees: ['from the administrator\'s second'], writes: 'from a guest', by: redeem(toWrite.fragment) });
    await comesBy(p, admin, next, ['from a guest'], guest);
    await alone(await enter(p, guest), { sees: ['from a guest'], writes: 'from the guest\'s second' });
  });

  it('a link for one person to write, on a page whose owner has no Home: nobody else needs to come by', async () => {
    const h = await create(), owner = ownerOf(h), device = await first(await enter(h, owner)), guest = await person();
    const invite = await device.admission['admission.invite']!({ role: 'writer' });
    await close(device);
    await alone(await enterByInvite(h, guest, invite), { sees: ['from the first device'], writes: 'from a guest', by: redeem(invite.fragment) });
    await alone(await enter(h, guest), { sees: ['from the first device', 'from a guest'], writes: 'from the guest\'s second' });
    await alone(await enter(h, owner), { sees: ['from a guest', 'from the guest\'s second'] });
  });

  it('a link for several people to write; somebody removed stays out, on every device and with the same link', async () => {
    const { p, owner, page } = await pageOfAHome(), guest = await person();
    const invite = await page.admission['admission.invite']!({ role: 'writer', binding: { kind: 'public', max: 5 } });
    await close(page);
    await alone(await enterByInvite(p, guest, invite), { sees: ['from the first device'], writes: 'from a guest', by: redeem(invite.fragment) });
    await comesBy(p, owner, page, ['from a guest'], guest);
    const second = await alone(await enter(p, guest), { sees: ['from a guest'], writes: 'from the guest\'s second' });
    const back = await open(await enter(p, owner), { store: page.store });
    await until(back, 'the owner reads the guest', () => texts(back).includes('from the guest\'s second'));
    await back.admission['admission.removeAccount']!(guest.account);
    await close(back);
    await expect(enter(p, guest)).rejects.toThrow(/refused: 403/u);
    await expect(enterByInvite(p, guest, invite)).rejects.toThrow(/refused: 403/u);
    // Nor does an owner's next visit bring them back
    const later = await open(await enter(p, owner), { store: page.store });
    expect((await later.background).failures).toEqual([]);
    expect([accountRoleOf(registersOf(later.app as never), guest.account), later.app.isMember(second.app.publicKeyHex)]).toEqual([null, false]);
    await close(later);
    // The link still works for somebody else
    await alone(await enterByInvite(p, await person(), invite), { sees: ['from the first device'], by: redeem(invite.fragment) });
  });

  it('a link for several people to read', async () => {
    const { p: h, page } = await pageOfAHome();
    const invite = await page.admission['admission.invite']!({ role: 'reader', binding: { kind: 'public', max: 5 } });
    await close(page);
    const [one, other] = [await person(), await person()];
    for (const who of [one, other, one]) {
      const reader = await alone(await enterByInvite(h, who, invite), { sees: ['from the first device'], by: redeem(invite.fragment) });
      expect(reader.app.isWriter()).toBe(false);
    }
    // Signing in alone would let them write, as it does everybody who gets in without an invitation
    const at = await enterByInvite(h, await person(), invite), reader = await open(at);
    expect(reader.app.isMember()).toBe(false);
    const asked = await reader.fetch(new URL('_tendril/log/attest', at.base).href, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceHex: reader.app.publicKeyHex }) });
    expect(asked.status).toBe(403);
  });
});

// What an invitation gives belongs to the person, on each of their devices. The log gives it to the
// device that accepted, until an accepted invitation gives its role to the account (Chronolog 0.4.0):
// `it.fails` then fails here and goes. What leads up to it runs in the hook, where a failure counts.
// (Until then a device of an administrator that comes by in between gives a writer's account the
// role, session/log-grants.mjs `nameInvitedAccounts`; an administrator's own device gives it to itself.)
describe.each([['read', 'reader'], ['write', 'writer']] as const)('getting into a private page alone, a link for one person to %s, nobody by since', (_, role) => {
  let h: Handle, guest: Person;
  beforeEach(async () => {
    const { p, page } = await pageOfAHome();
    h = p;
    const invite = await page.admission['admission.invite']!({ role });
    await close(page);
    guest = await person();
    const accepted = await alone(await enterByInvite(h, guest, invite), { sees: ['from the first device'], by: redeem(invite.fragment) });
    expect(accepted.app.isWriter()).toBe(role !== 'reader');
  }, 60_000);

  it.fails('the person\'s next device holds the same role', async () => {
    const next = await alone(await enter(h, guest), { sees: ['from the first device'] });
    expect(next.app.isWriter()).toBe(role !== 'reader');
  });
});

describe('getting into a private page alone, the host keeping no key', () => {
  const recoveries = [
    ['its code', {}, (home: HomeDevice, seed: string) => home.home['homeRecovery.open']!(seed)],
    ['a passkey', { passkey: 'c3'.repeat(32) }, (home: HomeDevice) => home.home['homeRecovery.openPasskey']!('c3'.repeat(32))],
    ['the account', { hosted: true }, (home: HomeDevice) => home.home['homeRecovery.openHosted']!()],
  ] as const;
  for (const [name, copies, openWith] of recoveries) {
    it(`own account through Home, opened with ${name}`, async () => {
      const { h, p, owner, home, page } = await homeAndPage();
      const seed = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
      await home.home['homeRecovery.enable']!(seed, copies);
      await home.home['homeCentral.set']!(false);
      await centralOff(page);
      await write(page, 'after the host forgot its key');
      await close(page);
      await close(home);
      const opened = async () => { const again = await openHome(await enter(h, owner)); await openWith(again, seed); return again; };
      for (const [sees, writes] of [[['from the first device', 'after the host forgot its key'], 'from the second'], [['from the second'], undefined]] as const) {
        const again = await opened();
        running.delete(again); // Home and the page are open side by side on the one new device
        await alone(await enter(p, owner), { sees, ...(writes ? { writes } : {}), by: throughHome(again, p) });
      }
    });
  }

  it('own account through a Home that opens by signing in', async () => {
    const { h, p, owner, home, page } = await homeAndPage();
    await centralOff(page);
    await write(page, 'after the host forgot its key');
    await close(page);
    await close(home);
    const again = await openHome(await enter(h, owner));
    running.delete(again);
    await alone(await enter(p, owner), { sees: ['after the host forgot its key'], writes: 'from the second', by: throughHome(again, p) });
  });

  for (const kind of ['a link', 'e-mail'] as const) {
    it(`invited by ${kind}`, async () => {
      const { p: h, owner, page: device } = await pageOfAHome(), guest = await person();
      await centralOff(device);
      await write(device, 'after the host forgot its key');
      const invite = await device.admission['admission.invite']!({ role: 'writer', ...(kind === 'e-mail' ? { binding: { kind: 'email', email: guest.email } } : {}) });
      expect(invite.carriesKeys).toBe(true);
      await close(device);
      await alone(await enterByInvite(h, guest, invite), { sees: ['from the first device', 'after the host forgot its key'], writes: 'from a guest', by: redeem(invite.fragment) });
      const back = await open(await enter(h, owner), { store: device.store });
      await until(back, 'the owner reads the guest', () => texts(back).includes('from a guest'));
    });
  }

  it('somebody signed in, with the role everyone gets: is told what they wait for, and what they write is kept', async () => {
    const h = await create(), owner = ownerOf(h), device = await first(await enter(h, owner));
    await centralOff(device);
    await write(device, 'after the host forgot its key');
    await close(device);
    const { key } = await inDO(h.id, t => t.createLink('guest', 'Friends', 86_400));
    const at = await enter(h, await person(), key), friend = await open(at);
    // Within seconds the page knows that this person is in, and that only a member's device can go on
    await until(friend, 'the page says what it waits for', async () => (await friend.admission['admission.state']!()).keysNeedMember === true, 5_000);
    expect(await friend.admission['admission.state']!()).toMatchObject({ phase: 'admitted', waitingForKeys: true, keysNeedMember: true, savedWrites: 0 });
    await friend.app.write('notes', 'add', { command: 'add', arguments: { text: 'from a friend' } });
    await friend.app.sync();
    expect(await friend.admission['admission.state']!()).toMatchObject({ savedWrites: 1 });
    await close(friend);
    // Kept across a reload
    const reloaded = await open(at, { store: friend.store });
    expect(await reloaded.admission['admission.state']!()).toMatchObject({ savedWrites: 1 });
    await close(reloaded);
    // A member's device comes and goes; then the friend is alone again and gets in
    const member = await open(await enter(h, owner), { store: device.store });
    await member.background;
    const [group, { currentEpoch }] = [...member.app.session.authority!.latest().registers.groups][0]!;
    await until(member, 'the member shared the keys', async () =>
      (await member.app.session.listLockboxes(friend.app.publicKeyHex, friend.app.identity)).some(box => box.group === group && box.epoch === currentEpoch));
    await close(member);
    const back = await open(at, { store: friend.store });
    await until(back, 'the friend reads the page and their own note went out', () =>
      ['from the first device', 'after the host forgot its key', 'from a friend'].every(text => texts(back).includes(text)) && back.app.status.pendingOperations === 0);
    await close(back);
    const last = await open(await enter(h, owner), { store: device.store });
    await until(last, 'the owner reads the friend', () => texts(last).includes('from a friend'));
  });
});

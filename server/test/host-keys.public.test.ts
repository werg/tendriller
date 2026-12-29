// "Only I hold the key" (server/src/host-keys.ts) against the service's real stored data: once Home
// has gone through it, nothing the service stores, and nothing it could have read while it held
// Home's key, opens Home or a private page of the account. And every way in still works with
// everybody else gone: the owner's new device, their other device that was off meanwhile, and the
// other members of a page.
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { HOME_INBOX_ENTRY } from '../../session/log-home.ts';
import { keyringPublicKeys, pageAccessSummary, pageLogId } from '../src/log-service';
import { centralAccessOffer } from '../src/central-access';
import { createTeam, deleteTeam, transferPageToTeam } from '../src/teams';
import { centralAccessRoute, setCentralAccess } from '../../session/log-central-access.ts';
import { api, create, createPage, inDO, req, type Handle } from './helpers';
import { alone, centralOff, close, enter, enterByInvite, first, homeAndPage, homeOf, open, openHome, ownerOf, person, redeem, running, texts, throughHome, until, write, type Device, type HomeDevice } from './helpers/alone';

const PASSKEY = 'c3'.repeat(32);
const code = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
const epochs = (device: Device) => new Map([...device.app.session.authority!.latest().registers.groups].map(([group, g]) => [group, g.currentEpoch]));
const linksOf = (home: HomeDevice) => (home.app.topic('access') as { links?: Record<string, { secret: string }> } | undefined)?.links ?? {};

/** What the service derives its own keyrings under beside a secret (central-access.ts), of every page looked at. */
const salts = new Set<string>();
/** Every 32-byte value in hex that a page's object stores anywhere: whatever could be a keyring's secret. */
const storedSecrets = (h: Handle): Promise<string[]> => inDO(h.id, t => {
  const found = new Set<string>(), sql = t.ctx.storage.sql;
  const salt = t.db.get<{ logId?: string } | null>('central_access', null)?.logId;
  if (salt) salts.add(salt);
  const tables = sql.exec<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'").toArray();
  for (const { name } of tables) for (const row of sql.exec(`SELECT * FROM "${name}"`)) for (const value of Object.values(row)) {
    const text = typeof value === 'string' ? value : value instanceof ArrayBuffer ? new TextDecoder('latin1').decode(value) : '';
    for (const [hex] of text.matchAll(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gu)) found.add(hex);
  }
  return [...found];
});
/** Which of `secrets` is the secret of a keyring that is a member of this page's log now. */
async function opens(h: Handle, secrets: Iterable<string>): Promise<string[]> {
  const { logId, members } = await inDO(h.id, async t => {
    return { logId: pageLogId(t)!, members: new Set(((await pageAccessSummary(t)).members ?? []).map(m => m.publicKey)) };
  });
  const found = [];
  for (const secretHex of new Set(secrets)) for (const saltHex of new Set([logId, ...salts])) {
    if (members.has(principalOfSubject(deviceSubjectOf((await keyringPublicKeys({ secretHex, saltHex })).publicKeyHex)))) { found.push(secretHex); break; }
  }
  return found;
}
/** Choose it as the dialog does: a recovery method of the person's own, then the service's keys go. */
async function choose(home: HomeDevice, seed: string, copies: { passkey?: string } = {}) {
  await home.home['homeRecovery.enable']!(seed, copies);
  return home.home['hostKeys.leave']!({ wait: true });
}
/** The key the service holds to a page, if any. */
const heldFor = (h: Handle) => inDO(h.id, t => t.db.get<{ secret?: string } | null>('central_access', null)?.secret ?? null);
/** The owner turns the service's key on for this very page, as its switch does. */
const turnOn = (device: Device) => setCentralAccess(device.app, centralAccessRoute(new URL('_tendril/log/central-access', device.at.base).href, device.fetch), true);
/** The owner's device opens the page again; the page has, or has no, key at the service once it is through. */
async function visit(p: Handle, owner: Parameters<typeof enter>[1], store: Device['store'], keyAtService: boolean) {
  const device = await open(await enter(p, owner), { store });
  await device.background;
  await until(device, keyAtService ? 'the service has a key' : 'the service has none', async () =>
    device.app.keyrings({ scope: 'central' }).length === (keyAtService ? 1 : 0) && (await heldFor(p) !== null) === keyAtService);
  await close(device);
  expect(await opens(p, await storedSecrets(p))).toHaveLength(keyAtService ? 1 : 0);
}
/** The owner's new device, with nobody else there: Home by its code or passkey, then the page by Home. */
async function newDevice(h: Handle, p: Handle, owner: Parameters<typeof enter>[1], unlock: (home: HomeDevice) => Promise<unknown>, expected: { sees: string[]; writes?: string }) {
  expect(running.size, 'nobody else is there').toBe(0);
  const home = await openHome(await enter(h, owner));
  await unlock(home);
  running.delete(home); // Home and the page are open side by side on the one new device
  return alone(await enter(p, owner), { ...expected, by: throughHome(home, p) });
}

describe('"Only I hold the key"', () => {
  it('the service stores nothing, and could have kept nothing, that opens Home or a page', { timeout: 180_000 }, async () => {
    const { h, p, owner, home, page } = await homeAndPage();
    // Home keeps this page's secret too, as for a page opened through it
    const { seal } = await (await page.fetch(new URL('_tendril/log/home-seal', page.at.base).href)).json() as { seal: unknown };
    await home.home['homeLink.secret']!({ logId: page.app.logId, origin: new URL(page.at.base).origin, pageId: p.id, seal });
    // What the service holds today, and what it could read in Home with it
    const readInHome = Object.values(linksOf(home)).map(entry => entry.secret);
    expect(readInHome.length).toBe(2);
    const before = { home: await storedSecrets(h), page: await storedSecrets(p) };
    expect(await opens(h, before.home), 'the check finds the key to Home').toHaveLength(1);
    expect(await opens(p, [...before.page, ...readInHome]), 'and both ways into the page').toHaveLength(2);
    const homeEpochs = epochs(home), pageEpochs = epochs(page);
    // The page links to Home; Home itself does not: what opened such a link lies in Home
    const inbox = async (d: Device) => (await (await d.fetch(new URL('_tendril/log/page', d.at.base).href)).json() as { homeInbox?: string | null }).homeInbox;
    expect([await inbox(page), await inbox(home)]).toEqual([expect.stringMatching(/^[0-9a-f]+$/u), null]);

    expect(await choose(home, code())).toMatchObject({ state: 'none', changed: true, later: [] });
    await page.app.sync();
    const known = [...before.home, ...before.page, ...readInHome];
    expect(await opens(h, [...known, ...await storedSecrets(h), ...await storedSecrets(p)])).toEqual([]);
    expect(await opens(p, [...known, ...await storedSecrets(h), ...await storedSecrets(p)])).toEqual([]);
    expect((await home.home['homeRecovery.methods']!())).toMatchObject({ hosted: false });
    // Every area of both has a new key: what is written from now on, the earlier keys do not open
    for (const [now, then] of [[epochs(home), homeEpochs], [epochs(page), pageEpochs]] as const) for (const [group, epoch] of then) expect(now.get(group)).not.toBe(epoch);
    expect(await home.home['hostKeys.status']!()).toEqual({ state: 'none', pages: [] });

    // A page made afterwards gets no key at the service either, and the owner's new device opens it alone
    const later = await createPage({ token: h.token, agent: h.agent });
    const made = await first(await enter(later, owner));
    expect(made.app.keyrings({ scope: 'central' })).toEqual([]);
    expect(made.app.keyrings({ scope: 'home' })).toHaveLength(1);
    expect(await opens(later, [...known, ...await storedSecrets(later)])).toEqual([]);
    await close(made); await close(page); await close(home);
  });

  for (const [name, copies, unlock] of [
    ['recovery code', {}, (seed: string) => (home: HomeDevice) => home.home['homeRecovery.open']!(seed)],
    ['passkey', { passkey: PASSKEY }, () => (home: HomeDevice) => home.home['homeRecovery.openPasskey']!(PASSKEY)],
  ] as const) {
    it(`a new device with the owner's ${name} opens Home and every private page alone`, { timeout: 240_000 }, async () => {
      const { h, p, owner, home, page } = await homeAndPage();
      const seed = code();
      // One page the owner's devices linked, one Home has opened before, one made afterwards
      const opened = await createPage({ token: h.token, agent: h.agent }), other = await first(await enter(opened, owner));
      const { seal } = await (await other.fetch(new URL('_tendril/log/home-seal', other.at.base).href)).json() as { seal: unknown };
      await home.home['homeLink.secret']!({ logId: other.app.logId, origin: new URL(other.at.base).origin, pageId: opened.id, seal });
      await close(other); await close(page);
      expect(await choose(home, seed, copies)).toMatchObject({ state: 'none', later: [] });
      await close(home);
      const afterwards = await createPage({ token: h.token, agent: h.agent });
      await close(await first(await enter(afterwards, owner)));
      // And one whose first device was gone the moment the page existed
      const rushed = await createPage({ token: h.token, agent: h.agent });
      await close(await open(await enter(rushed, owner)));
      await newDevice(h, rushed, owner, unlock(seed), { sees: [], writes: 'from the first device' });
      for (const each of [p, opened, afterwards, rushed]) {
        await newDevice(h, each, owner, unlock(seed), { sees: ['from the first device'], writes: 'from the new device' });
        await newDevice(h, each, owner, unlock(seed), { sees: ['from the first device', 'from the new device'] });
      }
    });
  }

  it('a page Home cannot open yet keeps its key until it can: a new device always gets in alone', { timeout: 180_000 }, async () => {
    const { h, p, owner, home, page } = await homeAndPage();
    await close(page);
    // A page that lost its link to Home: its Home keyring was removed on the page
    const loose = await createPage({ token: h.token, agent: h.agent }), device = await first(await enter(loose, owner));
    for (const m of device.app.keyrings({ scope: 'home' })) await device.app.removeDevice(m.principalHex);
    await write(device, 'without a link to Home');
    await close(device);
    expect(await choose(home, code())).toMatchObject({ state: 'none' });
    expect(await home.home['hostKeys.status']!(), 'Home names it').toEqual({ state: 'none', pages: [loose.id] });
    await close(home);
    expect(running.size, 'nobody else is there').toBe(0);
    const came = await open(await enter(loose, owner));
    await until(came, 'a new device reads the page', () => texts(came).includes('without a link to Home'));
    await write(came, 'from a new device');
    await close(came);
    // Under Chronolog 0.4.0 Line 15 an unconfirmed sign-in device cannot enroll keyrings: once a confirmed
    // device visits, it links the page to Home again and drops the service's key
    const back = await open(await enter(loose, owner), { store: device.store });
    await until(back, 'and links it to Home again', () => back.app.keyrings({ scope: 'home' }).length === 1);
    // From then on the service keeps no key to it, like to every other page
    await until(back, 'the key at the service goes', () => back.app.keyrings({ scope: 'central' }).length === 0);
    await close(back);
    expect(await opens(loose, await storedSecrets(loose))).toEqual([]);
    expect(await opens(p, await storedSecrets(p))).toEqual([]);
  });

  it('a page an agent made before the choice, claimed after it: the service gives up its key in the owner\'s first visit', { timeout: 180_000 }, async () => {
    const h = await create(), owner = ownerOf(h), home = await homeOf(h, owner);
    const p = await create({ owner: `owner-${owner.account}@example.com`, claim: false });
    // The agent makes the log, so the service has a key before the page has an owner
    expect(await inDO(p.id, t => centralAccessOffer(t))).not.toBeNull();
    expect(await choose(home, code())).toMatchObject({ state: 'none', later: [] });
    await close(home);
    await env.ACCOUNTS!.prepare('INSERT INTO identity_emails (provider, subject, email) SELECT provider, subject, ? FROM identities WHERE account_id = ?').bind(`owner-${owner.account}@example.com`, owner.account).run();
    const device = await first(await enter(p, owner));
    await until(device, 'the key at the service goes', async () => device.app.keyrings({ scope: 'central' }).length === 0
      && await inDO(p.id, t => t.db.get<{ secret?: string } | null>('central_access', null)?.secret ?? null) === null);
    expect(device.app.keyrings({ scope: 'home' })).toHaveLength(1);
    await close(device);
    expect(await opens(p, await storedSecrets(p))).toEqual([]);
  });

  it('a team\'s page has a key at the service; back with its owner it follows their choice again', { timeout: 240_000 }, async () => {
    const { h, p, owner, home, page } = await homeAndPage();
    const seed = code();
    expect(await choose(home, seed)).toMatchObject({ state: 'none', later: [] });
    await close(home); await close(page);
    await visit(p, owner, page.store, false);
    const team = await createTeam(env as never, owner.account, { slug: `keys-${crypto.randomUUID().slice(0, 8)}` });
    await transferPageToTeam(env as never, owner.account, p.id, team.slug);
    await visit(p, owner, page.store, true);
    await deleteTeam(env as never, owner.account, team.slug);
    await visit(p, owner, page.store, false);
    // And nobody is locked out by it
    await newDevice(h, p, owner, device => device.home['homeRecovery.open']!(seed), { sees: ['from the first device'], writes: 'from a new device' });
  });

  it('a key the owner turns on for one page after choosing stays, also through a team; one from before goes with the choice', { timeout: 240_000 }, async () => {
    const { h, p, owner, home, page } = await homeAndPage();
    const other = await createPage({ token: h.token, agent: h.agent }), before = await first(await enter(other, owner));
    await turnOn(before);
    await close(before);
    expect(await choose(home, code())).toMatchObject({ state: 'none', later: [] });
    await visit(other, owner, before.store, false);
    await turnOn(page);
    // Home counts it among the pages the service keeps a key to
    expect(await home.home['hostKeys.status']!()).toEqual({ state: 'none', pages: [p.id] });
    await close(home); await close(page);
    await visit(p, owner, page.store, true);
    const team = await createTeam(env as never, owner.account, { slug: `keys-${crypto.randomUUID().slice(0, 8)}` });
    await transferPageToTeam(env as never, owner.account, p.id, team.slug);
    await visit(p, owner, page.store, true);
    await deleteTeam(env as never, owner.account, team.slug);
    await visit(p, owner, page.store, true);
  });

  it('an opening asks the accounts once about all of it; while they do not answer it gives the service nothing, and the next one follows the choice', { timeout: 240_000 }, async () => {
    const { p, owner, home, page } = await homeAndPage();
    await close(page);
    const opening = async () => {
      const at = await enter(p, owner), res = await req(`${at.base}_tendril/log/page`, { headers: { Cookie: at.cookie } });
      expect(res.status).toBe(200);
      return await res.json() as { role: string; homeInbox: string | null; centralAccess?: { keyring: string } | null };
    };
    /** While `run` runs: what the page's object asks the accounts about keys; `down`: it gets no answer. */
    const asking = async (down: boolean, run: () => Promise<unknown>) => {
      const asked: string[] = [];
      const real = await inDO(p.id, t => {
        const accounts = t.env.ACCOUNTS;
        t.env.ACCOUNTS = new Proxy(accounts, { get(target, key) {
          if (key === 'prepare') return (sql: string) => {
            // Which assistants may use the page is a question of its own (assistant-access.ts)
            const keys = /host_keys|inbox_key/u.test(sql) && !sql.includes('integration_oauth_grants');
            if (keys) asked.push(sql);
            if (keys && down) throw new Error('D1_ERROR: the accounts are not there now');
            return target.prepare(sql);
          };
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        } });
        return accounts;
      });
      try { await run(); } finally { await inDO(p.id, t => { t.env.ACCOUNTS = real; }); }
      return asked;
    };
    const kept = await heldFor(p);
    expect(kept).not.toBeNull();
    expect(await asking(false, async () => {
      expect(await opening()).toMatchObject({ role: 'owner', homeInbox: expect.stringMatching(/^[0-9a-f]{2368}$/u), centralAccess: { keyring: expect.any(String) } });
    })).toHaveLength(1);

    // While the Home has no inbox key, an open page is told whether one is on its way, to ask again
    const at = await enter(p, owner);
    const told = async () => (await req(`${at.base}_tendril/log/page`, { headers: { Cookie: at.cookie } })).json();
    const inboxOf = "FROM home_tendrils WHERE scope_kind = 'account' AND scope_id = ?";
    const published = await env.ACCOUNTS!.prepare(`SELECT inbox_key ${inboxOf}`).bind(owner.account).first<string>('inbox_key');
    const chose = await env.ACCOUNTS!.prepare('SELECT access_mode FROM accounts WHERE id = ?').bind(owner.account).first<string | null>('access_mode');
    const inbox = (key: string | null) => env.ACCOUNTS!.prepare("UPDATE home_tendrils SET inbox_key = ? WHERE scope_kind = 'account' AND scope_id = ?").bind(key, owner.account).run();
    const mode = (value: string | null) => env.ACCOUNTS!.prepare('UPDATE accounts SET access_mode = ? WHERE id = ?').bind(value, owner.account).run();
    await inbox(null);
    await mode('setting-up');
    expect(await told()).toMatchObject({ homeInbox: null, homeComing: true });
    await mode('separate');
    expect(await told()).not.toHaveProperty('homeComing');
    await inbox(published);
    await mode('setting-up');
    expect(await told()).not.toHaveProperty('homeComing');
    await mode(chose);

    // Chosen, and this page has not heard of it yet
    await env.ACCOUNTS!.prepare("UPDATE accounts SET host_keys = 'none' WHERE id = ?").bind(owner.account).run();
    const unanswered = async () => {
      const info = await opening();
      // It can't say whether Home is on its way either, so an open page asks again
      expect(info).toMatchObject({ role: 'owner', homeInbox: null, homeComing: true });
      expect(info, 'the device hears nothing about a key, so it leaves the page as it is').not.toHaveProperty('centralAccess');
    };
    await asking(true, async () => {
      await unanswered();
      const device = await open(await enter(p, owner), { store: page.store });
      expect((await device.background).failures).toEqual([]);
      expect(device.app.keyrings({ scope: 'central' })).toHaveLength(1);
      await close(device);
      expect(await heldFor(p)).toBe(kept);
      await expect(home.home['hostKeys.status']!(), 'Home cannot say that the service has none').rejects.toThrow();
    });
    await visit(p, owner, page.store, false);
    expect(await home.home['hostKeys.status']!()).toEqual({ state: 'none', pages: [] });
    // Nor does the service get a new one that way
    await asking(true, async () => { await unanswered(); expect(await heldFor(p)).toBeNull(); });
    await close(home);
  });

  it('a page whose own switch is off gets no key by moving into a team', { timeout: 180_000 }, async () => {
    const { p, owner, home, page } = await homeAndPage();
    await close(home);
    await centralOff(page);
    await close(page);
    const team = await createTeam(env as never, owner.account, { slug: `keys-${crypto.randomUUID().slice(0, 8)}` });
    await transferPageToTeam(env as never, owner.account, p.id, team.slug);
    await visit(p, owner, page.store, false);
  });

  it('devices that were off meanwhile come back alone: the owner\'s second one, and another member\'s', { timeout: 240_000 }, async () => {
    const { h, p, owner, home, page } = await homeAndPage();
    const secondHome = await openHome(await enter(h, owner));
    await until(secondHome, 'the second device opens Home', () => Boolean(linksOf(secondHome)[HOME_INBOX_ENTRY]));
    await close(secondHome);
    const second = await open(await enter(p, owner));
    await until(second, 'the second device reads the page', () => texts(second).includes('from the first device'));
    await write(second, 'from the second');
    await close(second);
    const invite = await page.admission['admission.invite']!({ role: 'writer' });
    const friend = await person(), friendsEntry = await enterByInvite(p, friend, invite);
    // The owner's first device was there for the invitation; the friend comes when it is gone
    await close(page);
    running.delete(home);
    const friends = await alone(friendsEntry, { sees: ['from the first device'], writes: 'from a friend', by: redeem(invite.fragment) });
    running.add(home);

    expect(await choose(home, code())).toMatchObject({ state: 'none', later: [] });
    await close(home);
    const back = await open(await enter(p, owner), { store: page.store });
    await write(back, 'after the change');
    await close(back);

    const homeAgain = await openHome(await enter(h, owner), secondHome.store);
    await until(homeAgain, 'the second device reads Home', () => !homeAgain.app.status.awaitingKeys && Boolean(linksOf(homeAgain)[HOME_INBOX_ENTRY]));
    expect((await homeAgain.home['homeInbox.ensure']!()).inbox).toMatch(/^[0-9a-f]+$/u);
    await close(homeAgain);
    for (const [who, before, entry] of [['second', second, await enter(p, owner)], ['friend', friends, await enter(p, friend)]] as const) {
      expect(running.size, 'nobody else is there').toBe(0);
      const again = await open(entry, { store: before.store });
      await until(again, `the ${who} device reads what was written meanwhile`, () => texts(again).includes('after the change'));
      await write(again, `${who}, back again`);
      await close(again);
    }
    const last = await open(await enter(p, owner), { store: page.store });
    await until(last, 'all of it is there', () => ['second, back again', 'friend, back again'].every(text => texts(last).includes(text)));
    await close(last);
  });

  it('recovery by signing in lets the service keep keys again, for Home, the pages and new ones', { timeout: 180_000 }, async () => {
    const { h, p, owner, home, page } = await homeAndPage();
    await choose(home, code());
    await home.home['homeRecovery.enable']!(code(), { hosted: true });
    await close(page); await close(home);
    expect(await env.ACCOUNTS!.prepare('SELECT host_keys FROM accounts WHERE id = ?').bind(owner.account).first('host_keys')).toBe('kept');
    for (const [handle, store] of [[h, home.store], [p, page.store]] as const) {
      const again = handle === h ? await openHome(await enter(h, owner), store) : await open(await enter(p, owner), { store });
      await again.background;
      await until(again, 'the service has a key again', () => again.app.keyrings({ scope: 'central' }).length === 1);
      await close(again);
    }
    await alone(await enter(p, owner), { sees: ['from the first device'], writes: 'from a new device' });
  });

  it('a link people sign in through asks first; the owner can let the service keep a key while one is open', { timeout: 180_000 }, async () => {
    const { p, owner, home, page } = await homeAndPage();
    await choose(home, code());
    const links = (method: string, path: string, body?: unknown) => page.fetch(new URL(`_tendril/links${path}`, page.at.base).href,
      { method, ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const made = async (response: Response) => { expect(response.status).toBe(201); return await response.json() as { id: string; url: string }; };
    // While the page follows Home's list, signing in gives nobody a role: they ask to be let in, and a key at the service would not help them
    const plain = await made(await links('POST', '', { role: 'guest' }));
    expect((await links('DELETE', `/${plain.id}`)).status).toBe(204);
    await home.home['homePages.follow']!(p.id, false);
    await close(home);
    await page.app.sync();
    const central = () => page.app.keyrings({ scope: 'central' }).length;
    const held = () => inDO(p.id, t => t.db.get<{ secret?: string } | null>('central_access', null)?.secret ?? null);
    expect([central(), await held()]).toEqual([0, null]);

    // Nobody opens such a role without an answer, and an agent cannot answer for the owner
    const asked = await links('POST', '', { role: 'guest' });
    expect([asked.status, (await asked.json() as { error: { code: string } }).error.code]).toEqual([409, 'link_keys_choice']);
    expect((await api(p, 'POST', 'links', { role: 'guest' })).status).toBe(409);
    expect((await api(p, 'POST', 'links', { role: 'guest', keys: 'host' })).status).toBe(403);
    expect(await held()).toBeNull();
    const waiting = await made(await api(p, 'POST', 'links', { role: 'guest', keys: 'wait' }));
    expect(await held()).toBeNull();
    // A link for page files alone lets nobody read the log
    await made(await links('POST', '', { role: 'display' }));

    // The owner lets the service keep a key: this device admits it now, and somebody who signs in reads alone
    const open_ = await made(await links('POST', '', { role: 'guest', keys: 'host' }));
    await page.admission['admission.hostKey']!();
    expect(central()).toBe(1);
    await close(page);
    const key = new URL(open_.url).pathname.split('/')[2]!;
    await alone(await enter(p, await person(), key), { sees: ['from the first device'] });

    // With the last such link the key goes, and the page's keys are new
    const again = await open(await enter(p, owner), { store: page.store });
    const before = epochs(again);
    const drop = async (id: string) => expect((await again.fetch(new URL(`_tendril/links/${id}`, again.at.base).href, { method: 'DELETE' })).status).toBe(204);
    await drop(open_.id);
    expect(await held(), 'another link is still open').not.toBeNull();
    await drop(waiting.id);
    expect(await held()).toBeNull();
    await again.admission['admission.hostKey']!();
    expect(again.app.keyrings({ scope: 'central' })).toHaveLength(0);
    for (const [group, epoch] of epochs(again)) expect(epoch, group).not.toBe(before.get(group));
    expect(await inDO(p.id, async t => (await centralAccessOffer(t)))).toBeNull();
  });
});

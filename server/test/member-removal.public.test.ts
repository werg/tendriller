import { afterEach, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { req } from './helpers';
import { BOTH, NEITHER, can, closePages, member, page } from './helpers/member-page';
import { deviceSubjectOf } from '@chronolog/peer-session/log-service';
import { admissionExtensions } from '../../session/log-admission.ts';

afterEach(closePages);

type Page = Awaited<ReturnType<typeof page>>;
type Person = Awaited<ReturnType<typeof member>>;
const OUT = 'the page did not open';
/** Opens the page with a new browser: what it can do there, or why it did not open. */
const newBrowser = (p: Page, who: Person, link?: string) => p.join(who, undefined, link).then(d => can(d.app, p.app), error => String(error.message));

async function guestLink(p: Page) {
  const made = await req(`${p.h.page_url}_tendril/links`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'guest' }) });
  return (await made.json() as { url: string }).url;
}

async function putOnTeam(p: Page, who: Person) {
  const team = crypto.randomUUID(), now = Date.now();
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare('INSERT INTO teams (id,slug,name,created_by_account,created_at,updated_at) VALUES (?,?,?,?,?,?)').bind(team, `team-${team.slice(0, 8)}`, 'Team', p.h.account!, now, now),
    env.ACCOUNTS.prepare("INSERT INTO team_members (team_id, account_id, role, joined_at) VALUES (?, ?, 'member', ?)").bind(team, who.accountId, now),
    env.ACCOUNTS.prepare('UPDATE tendrils SET owner_team_id=? WHERE id=?').bind(team, p.h.id),
  ]);
}

it('someone removed stays out with every browser, whatever let them in, until an administrator lets them back in', { timeout: 180_000 }, async () => {
  const p = await page({ 'github-org:acme': 'writer' });
  // An administrator who is not the page's owner removes people too
  const boss = await member(72000, ['github-org:acme']);
  await p.app.grant({ subject: `acct:${boss.accountId}`, role: 'admin', target: 'page' });
  const admin = await p.join(boss);
  await p.app.confirmDevice(admin.identity.id);
  await admin.app.sync();
  const { methods } = admissionExtensions(admin.app);
  const removed = async () => (await methods['admission.refresh']()).removed.map(r => r.accountId);
  const check = async (who: Person, link?: string) => {
    const first = await p.join(who, undefined, link);
    expect(await can(first.app, p.app)).toEqual(BOTH);
    await admin.app.sync();
    await methods['admission.remove'](first.identity.publicKeyHex);
    expect(await can(first.app, p.app)).toEqual(NEITHER);
    expect(await newBrowser(p, who, link)).toBe(OUT);
    expect(await removed()).toEqual([who.accountId]);
    await methods['admission.letBackIn'](who.accountId, 'writer');
    expect(await removed()).toEqual([]);
    expect(await newBrowser(p, who)).toEqual(BOTH);
  };
  const named = await member(72001, ['github-org:acme']);
  await p.app.grant({ subject: `acct:${named.accountId}`, role: 'writer', target: 'page' });
  await check(named);
  await check(await member(72002, []), await guestLink(p));
  await check(await member(72003, ['github-org:acme']));
  const onTeam = await member(72004, []);
  await putOnTeam(p, onTeam);
  await check(onTeam);
});

it('one of several browsers goes alone; all of them, or the last one, is the person', { timeout: 120_000 }, async () => {
  const p = await page({ 'github-org:acme': 'writer' });
  const { methods } = admissionExtensions(p.app);
  const ann = await member(72011, ['github-org:acme']);
  const laptop = await p.join(ann), phone = await p.join(ann);
  await methods['admission.remove'](laptop.identity.publicKeyHex);
  expect(await can(laptop.app, p.app)).toEqual(NEITHER);
  expect(await can(phone.app, p.app)).toEqual(BOTH);
  expect(await newBrowser(p, ann)).toEqual(BOTH);
  // Once, however many browsers they have, and never the page's creator
  expect((methods['admission.people'] as () => { who: string }[])().map(r => r.who)).toEqual([ann.accountId]);
  await methods['admission.removePerson'](ann.accountId);
  expect(await can(phone.app, p.app)).toEqual(NEITHER);
  expect((methods['admission.people'] as () => unknown[])()).toEqual([]);
  expect(await newBrowser(p, ann)).toBe(OUT);
  await expect(methods['admission.letBackIn'](p.h.account!)).rejects.toMatchObject({ code: 'ACCOUNT_NOT_REMOVED' });
});

it('an owner says what somebody may do, on all of their devices, and nobody says it of themselves', { timeout: 180_000 }, async () => {
  const p = await page({ 'github-org:acme': 'writer' });
  const { methods } = admissionExtensions(p.app), people = methods['admission.people'] as () => { who: string, role: string }[];
  const set = methods['admission.setRole'] as (who: string, role: string) => Promise<unknown>, roleOf = (who: Person) => people().find(x => x.who === who.accountId)?.role;
  const ann = await member(72040, []);
  await p.app.grant({ subject: `acct:${ann.accountId}`, role: 'writer', target: 'page' });
  const [laptop, phone] = [await p.join(ann), await p.join(ann)];
  // As the invitation left it that she came with
  await p.app.grant({ subject: laptop.identity.publicKeyHex, role: 'writer', target: 'page' });
  await p.app.sync();
  expect(roleOf(ann)).toBe('writer');
  await set(ann.accountId, 'reader');
  expect(roleOf(ann)).toBe('reader');
  for (const d of [laptop, phone]) { await d.app.sync(); expect([d.app.can('read'), d.app.can('write')]).toEqual([true, false]); }
  // A device that came by signing in alone only writes until somebody confirms it, and whoever gives the role hears of that
  expect(await set(ann.accountId, 'administrator')).toMatchObject({ unconfirmed: 2 });
  expect(roleOf(ann)).toBe('administrator');
  await phone.app.sync();
  expect([phone.app.can('write'), phone.app.can('admit')]).toEqual([true, false]);
  await p.app.confirmDevice(phone.identity.id);
  await phone.app.sync();
  expect(phone.app.can('admit')).toBe(true);
  const hers = admissionExtensions(phone.app).methods['admission.setRole'] as typeof set;
  for (const who of [ann.accountId, phone.identity.publicKeyHex, p.h.account!]) await expect(hers(who, 'reader'), who).rejects.toMatchObject({ code: 'PERSON_NOT_HERE' });
  await expect(set('nobody', 'reader')).rejects.toMatchObject({ code: 'PERSON_NOT_HERE' });
  // Somebody whose organization gives them more has to hear of it, since the role alone would not hold them to it
  const bob = await member(72041, ['github-org:acme']), his = await p.join(bob);
  await p.app.sync();
  const answer = await set(bob.accountId, 'reader').then(() => null, error => error.code);
  await his.app.sync();
  expect(his.app.can('write')).toBe(answer === 'ROLE_ELSEWHERE');
});

it('a removal holds for every sign-in and device, at once and later', { timeout: 180_000 }, async () => {
  const p = await page({ 'github-org:acme': 'writer' });
  const boss = await member(72020, ['github-org:acme']);
  await p.app.grant({ subject: `acct:${boss.accountId}`, role: 'admin', target: 'page' });
  const admin = await p.join(boss);
  await p.app.confirmDevice(admin.identity.id);
  await admin.app.sync();
  const { methods } = admissionExtensions(admin.app);
  const ann = await member(72021, ['github-org:acme']);
  const laptop = await p.join(ann);
  const [now, later, asGuest] = [await p.attest(ann), await p.attest(ann), await p.attest(ann)];
  // A device the administrator has not seen yet when they remove the person
  await admin.app.sync();
  const unseen = await p.join(ann);
  expect(await can(unseen.app, p.app)).toEqual(BOTH);
  await methods['admission.removeAccount'](ann.accountId);

  const tryJoin = async (attested: typeof now) => {
    const d = await p.device(attested.identity);
    await d.sync().catch(() => {});
    const joined = await d.join(attested.attestation).then(() => true, () => false);
    return { joined, member: await p.role(attested.identity.publicKeyHex) !== null, ...await can(d, p.app) };
  };
  const out = { joined: false, member: false, ...NEITHER };
  expect(await can(laptop.app, p.app)).toEqual(NEITHER);
  expect(laptop.app.isMember()).toBe(false); // It learned of the removal
  expect(await can(unseen.app, p.app)).toEqual(NEITHER);
  expect(await tryJoin(now)).toEqual(out);
  const guest = await p.device(asGuest.identity);
  guest.writeAsGuest(asGuest.attestation as never);
  expect((await can(guest, p.app)).write).toBe(false);

  // The sign-ins are valid for 10 minutes
  const clock = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => clock() + 11 * 60_000);
  try {
    expect(await tryJoin(later)).toEqual(out);
    expect(await can(unseen.app, p.app)).toEqual(NEITHER);
  } finally { vi.restoreAllMocks(); }
});

it('an administrator lets back in whom an owner removed, but no owner, and only an owner removes an owner', { timeout: 180_000 }, async () => {
  const p = await page({ 'github-org:acme': 'writer' });
  const owner = admissionExtensions(p.app).methods;
  const boss = await member(72030, ['github-org:acme']);
  await p.app.grant({ subject: `acct:${boss.accountId}`, role: 'admin', target: 'page' });
  const admin = await p.join(boss);
  await p.app.confirmDevice(admin.identity.id);
  await admin.app.sync();
  const { methods } = admissionExtensions(admin.app);
  const ann = await member(72031, ['github-org:acme']);
  await p.join(ann);
  await owner['admission.removeAccount'](ann.accountId);
  expect(p.app.banned()).toContain(`acct:${ann.accountId}`);
  await admin.app.sync();
  expect((await methods['admission.refresh']()).removed).toMatchObject([{ accountId: ann.accountId, needsOwner: false }]);
  await methods['admission.letBackIn'](ann.accountId, 'writer');
  expect(await newBrowser(p, ann)).toEqual(BOTH);
  // Lifting a ban gives back what the account holds: an owner's is an owner's to lift
  const partner = await member(72034, ['github-org:acme']);
  await p.app.grant({ subject: `acct:${partner.accountId}`, role: 'owner', target: 'page' });
  await owner['admission.ban'](`account:${partner.accountId}`);
  await admin.app.sync();
  expect((await methods['admission.refresh']()).removed).toMatchObject([{ accountId: partner.accountId, needsOwner: true }]);
  await expect(methods['admission.letBackIn'](partner.accountId, 'writer')).rejects.toMatchObject({ code: 'LET_BACK_IN_NEEDS_OWNER' });

  // Whoever may moderate, but is no owner, against somebody whose device alone is an owner
  await p.app.session.submitAuthority([{ relation: 'role', name: 'moderator', label: 'Moderator', caps: ['read', 'write', 'admit', 'moderate'] }]);
  const mod = await member(72032, ['github-org:acme']), co = await member(72033, ['github-org:acme']);
  await p.app.grant({ subject: `acct:${mod.accountId}`, role: 'moderator', target: 'page' });
  const moderator = await p.join(mod), coOwner = await p.join(co);
  await p.app.confirmDevice(moderator.identity.id);
  await p.app.confirmDevice(coOwner.identity.id);
  await p.app.grant({ subject: deviceSubjectOf(coOwner.identity.publicKeyHex), role: 'owner', target: 'page' });
  await moderator.app.sync();
  const mods = admissionExtensions(moderator.app).methods;
  for (const attempt of [() => mods['admission.ban'](`acct:${co.accountId}`), () => mods['admission.ban'](coOwner.identity.publicKeyHex), () => mods['admission.removeAccount'](co.accountId)])
    await expect(attempt()).rejects.toMatchObject({ code: 'OUTRANKED', message: 'Only an owner can remove an owner.' });
  expect(await can(coOwner.app, p.app)).toEqual(BOTH);
});

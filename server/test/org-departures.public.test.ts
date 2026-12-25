import { afterEach, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { inDO, req } from './helpers';
import { BOTH, NEITHER, can, closePages, lastNote, member, page, webhook } from './helpers/member-page';
import { admissionExtensions, type Departure } from '../../session/log-admission.mjs';
import { invitedAccounts, syncGitHubOrgGroups } from '../src/groups/org-groups';
import { noteInvited } from '../src/groups/org-members';

afterEach(async () => { vi.restoreAllMocks(); await closePages(); });

/** Time passes: every membership of this account was confirmed longer ago than one sign-in confirms. */
const ranOut = (accountId: string) => env.ACCOUNTS.batch([
  env.ACCOUNTS.prepare('UPDATE identity_groups SET expires_at = ? WHERE account_id = ?').bind(Date.now() - 1000, accountId),
  env.ACCOUNTS.prepare('UPDATE page_org_members SET ends_at = ? WHERE account_id = ?').bind(Date.now() - 1000, accountId),
]);

/** GitHub as a sign-in with `read:org` finds it. */
function github(answers: Record<string, unknown>) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const path = new URL(String(input)).pathname.slice(1), answer = answers[path];
    return typeof answer === 'number' ? Response.json({ message: 'no' }, { status: answer }) : answer === undefined ? Response.json([]) : Response.json(answer);
  });
}
const left = (who: { ghUserId: number }) => webhook('organization', { action: 'member_removed', organization: { id: 1, login: 'Acme' }, membership: { user: { id: who.ghUserId } } });

it('a member who leaves the organization reads and writes nothing more, another member goes on, and coming back is enough', { timeout: 60_000 }, async () => {
  const p = await page();
  const ann = await member(71001, ['github-org:acme']), ben = await member(71002, ['github-org:acme']);
  const a = await p.join(ann), b = await p.join(ben);
  expect([await can(a.app, p.app), await can(b.app, p.app)]).toEqual([BOTH, BOTH]);
  expect(await p.departures()).toEqual([]);

  expect(await (await left(ann)).json()).toMatchObject({ handled: true, departed: ['github-org:acme'], pages_notified: 1 });
  expect(await can(a.app, b.app)).toEqual(NEITHER);
  expect(await can(b.app, p.app)).toEqual(BOTH);
  // Her sign-in on the page ended too, and the page says why
  expect((await req(p.h.page_url, { anonymous: true, headers: { Cookie: a.cookie }, redirect: 'manual' })).status).not.toBe(200);
  const again = await p.visit(ann);
  expect(again.status).toBe(403);
  expect(again.text).toContain('You are no longer in acme');
  // The log itself still has her, which is what an administrator is told
  expect(await p.role(a.identity.publicKeyHex)).toBe('writer');
  expect(await p.departures()).toMatchObject([{ accountId: ann.accountId, group: 'github-org:acme', groupName: 'acme', reason: 'left', held: 2, holds: 0 }]);

  await webhook('organization', { action: 'member_added', organization: { id: 1, login: 'Acme' }, membership: { user: { id: ann.ghUserId } } });
  expect(await can(a.app, p.app)).toEqual(BOTH);
  expect(await p.departures()).toEqual([]);
  expect((await p.visit(ann)).status).toBe(303);
});

it('a membership nobody confirmed in time ends the same way, and a sign-in with GitHub brings it back', { timeout: 60_000 }, async () => {
  const p = await page();
  const ann = await member(71011, ['github-org:acme']);
  const a = await p.join(ann);
  await ranOut(ann.accountId);
  expect(await can(a.app, p.app)).toEqual(NEITHER);
  expect(await p.departures()).toMatchObject([{ accountId: ann.accountId, reason: 'ran-out', holds: 0 }]);
  const waiting = lastNote();
  expect(a.app.status.syncError).toMatch(/PRINCIPAL_SUSPENDED/u);
  const visit = await p.visit(ann);
  expect(visit.status).toBe(403);
  expect(visit.text).toContain('Confirm your membership');
  expect(visit.text).toContain('/auth/link/github?org_sync=1');

  github({ 'user/orgs': [{ id: 1, login: 'Acme' }] });
  await syncGitHubOrgGroups(env, String(ann.ghUserId), ann.accountId, 'ann', 'token');
  vi.restoreAllMocks();
  // What was written meanwhile waited on the device
  await a.app.sync(); await p.app.sync();
  expect(await p.app.query('notes', null)).toContain(waiting);
  expect(await can(a.app, p.app)).toEqual(BOTH);
  expect(await p.departures()).toEqual([]);
});

it('at a sign-in only a plain "not a member" from GitHub ends a membership', { timeout: 60_000 }, async () => {
  const p = await page();
  const ann = await member(71021, ['github-org:acme']);
  const a = await p.join(ann);
  const signIn = async (answers: Record<string, unknown>) => {
    github(answers);
    const { departed } = await syncGitHubOrgGroups(env, String(ann.ghUserId), ann.accountId, 'ann', 'token');
    vi.restoreAllMocks();
    return departed;
  };
  const mine = 'user/memberships/orgs/acme';
  // GitHub fails, the organization keeps the app out, its name is gone or another organization's now, or an invitation waits
  for (const answers of [{ 'user/orgs': 500, [mine]: 500 }, { [mine]: 403 }, { [mine]: 404, 'orgs/acme': 404 }, { [mine]: 404, 'orgs/acme': { id: 9 } }, { [mine]: { state: 'pending' } }]) {
    expect(await signIn(answers)).toEqual([]);
  }
  // Renamed: the same organization under another name goes on renewing the membership the page's rule names
  await ranOut(ann.accountId);
  expect(await signIn({ 'user/orgs': [{ id: 1, login: 'acme-inc' }] })).toEqual([]);
  expect(await can(a.app, p.app)).toEqual(BOTH);

  expect(await signIn({ [mine]: 404, 'orgs/acme': { id: 1 } })).toEqual(['github-org:acme']);
  expect(await can(a.app, p.app)).toEqual(NEITHER);
  expect(await p.departures()).toMatchObject([{ accountId: ann.accountId, reason: 'left' }]);
});

it('what someone has by name, by another group or by an invitation of their own stays', { timeout: 90_000 }, async () => {
  const p = await page({ 'github-org:acme': 'writer', 'github-team:acme/eng': 'reader' });
  // By name: a reader of the page in their own right, a writer through the organization
  const named = await member(71031, ['github-org:acme']);
  await p.app.grant({ subject: `acct:${named.accountId}`, role: 'reader', target: 'page' });
  const n = await p.join(named);
  await left(named);
  expect(await can(n.app, p.app)).toEqual({ read: true, write: false });
  expect(await p.departures()).toMatchObject([{ accountId: named.accountId, held: 2, holds: 1 }]);
  expect((await p.visit(named)).status).toBe(303);

  // By a team they are still in: leaving that too leaves nothing
  const both = await member(71032, ['github-team:acme/eng', 'github-org:acme']);
  const t = await p.join(both);
  await env.ACCOUNTS.prepare("UPDATE page_org_members SET ends_at = ? WHERE account_id = ? AND group_id = 'github-org:acme'").bind(Date.now() - 1000, both.accountId).run();
  expect((await can(t.app, p.app)).read).toBe(true);
  await left(both);
  expect(await can(t.app, p.app)).toEqual(NEITHER);

  // Invited in person: the page lets them in without the organization
  const guest = await member(71033, ['github-org:acme']);
  const g = await p.join(guest);
  await inDO(p.h.id, async t2 => {
    t2.db.run("INSERT INTO guest_accounts (account_id, link_id, approved, created_at) VALUES (?, 'link', 1, ?)", guest.accountId, t2.now());
    await noteInvited(env.ACCOUNTS, t2.tid, invitedAccounts(t2, guest.accountId));
  });
  await left(guest);
  expect(await can(g.app, p.app)).toEqual(BOTH);
});

it('who administers the page through the organization does so while a member of it', { timeout: 60_000 }, async () => {
  const p = await page({});
  await p.app.defineRole('host', { label: 'Lets people in', caps: ['read', 'write', 'admit'] });
  await p.app.grant({ subject: 'org:github-org:acme', role: 'host', target: 'page' });
  const ann = await member(71041, ['github-org:acme']);
  const a = await p.join(ann);
  await p.app.confirmDevice(a.identity.id);
  await a.app.sync();
  const keep = () => a.app.grant({ subject: `acct:${ann.accountId}`, role: 'writer', target: 'page' });
  await left(ann);
  await expect(keep()).rejects.toThrow(/PRINCIPAL_SUSPENDED/u);
  expect(await can(a.app, p.app)).toEqual(NEITHER);
  // It could while it was a member
  await webhook('organization', { action: 'member_added', organization: { id: 1, login: 'Acme' }, membership: { user: { id: ann.ghUserId } } });
  await keep();
});

it('an administrator is told who left and removes them, after the host was asked once more', { timeout: 90_000 }, async () => {
  const p = await page();
  const ann = await member(71051, ['github-org:acme']), ben = await member(71052, ['github-org:acme']);
  const a = await p.join(ann), b = await p.join(ben);
  // Ben has a role of their own here too: removing them ends it as well
  await p.app.grant({ subject: `acct:${ben.accountId}`, role: 'reader', target: 'page' });
  let online = true;
  const { methods } = admissionExtensions(p.app, { departures: async () => {
    if (!online) throw Error('offline');
    return { departures: await p.departures() as unknown as Departure[] };
  } });
  const told = async () => (await methods['admission.refresh']()).departures.map(d => [d.accountId, d.groupName, d.reason, d.can]);
  const back = (who: typeof ann) => webhook('organization', { action: 'member_added', organization: { id: 1, login: 'Acme' }, membership: { user: { id: who.ghUserId } } });
  expect(await told()).toEqual([]);
  await left(ann); await left(ben);
  expect((await told()).sort()).toEqual([[ann.accountId, 'acme', 'left', null], [ben.accountId, 'acme', 'left', 'reader']].sort());

  // No answer from the host, or a membership that is back: nobody is removed
  online = false;
  await expect(methods['admission.removeDeparted'](ann.accountId)).rejects.toMatchObject({ code: 'DEPARTURE_UNCONFIRMED' });
  online = true;
  await back(ann);
  await expect(methods['admission.removeDeparted'](ann.accountId)).rejects.toMatchObject({ code: 'DEPARTURE_OVER' });
  expect(await can(a.app, p.app)).toEqual(BOTH);

  await left(ann);
  const epoch = () => [...p.app.session.authority!.latest().registers.groups.values()][0]!.currentEpoch;
  const before = epoch();
  await methods['admission.removeDeparted'](ann.accountId);
  expect(epoch()).not.toBe(before);
  expect(await p.role(a.identity.publicKeyHex)).toBeNull();
  await methods['admission.removeDeparted'](ben.accountId);
  expect(await p.role(b.identity.publicKeyHex)).toBeNull();
  expect(await told()).toEqual([]);
  // The host forgets the memberships with them
  expect((await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM page_org_members WHERE account_id IN (?, ?)').bind(ann.accountId, ben.accountId).first<{ n: number }>())?.n).toBe(0);

  // Back in the organization, they still need an administrator: the rule alone lets no removed person in
  await back(ann); await back(ben);
  await expect(p.join(ann)).rejects.toThrow('the page did not open');
  await expect(p.join(ben)).rejects.toThrow('the page did not open');
  await methods['admission.letBackIn'](ann.accountId);
  expect(await can((await p.join(ann)).app, p.app)).toEqual(BOTH);
});

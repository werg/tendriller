// Getting in alone. On a private page that does not ask for approval of each device, a new device
// opens the page, reads what is there and writes, with every other device and every agent closed.
// Each case is one way in, through the service's own routes as a browser takes them (helpers/alone.ts).
import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { accountRoleOf, registersOf } from '../../session/log-grants.ts';
import { applyPlanToAccount } from '../src/billing/entitlements';
import { recordGoogleWorkspaceDomain } from '../src/groups/org-groups';
import { BASE, create, createPage, inDO, req, type Handle } from './helpers';
import { alone, centralOff, close, enter, enterByInvite, first, open, openHome, comesBy, ownerOf, homeAndPage, homeOf, pageOfAHome, person, redeem, running, texts, throughHome, until, write, type HomeDevice, type Person } from './helpers/alone';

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
    await until(home, 'Home knows the friend', () => home.app.members().some(m => m.accountId === friend.account));
    await home.home['homeDelegation.publish']!();
    // Under Chronolog 0.4.0 (docs/SHOWN.md §1), Home signs its authority root and the friend's
    // device shows its seat from Home when joining a linked page it never opened before.
    await until(friendsHome, 'Home signs the friend seat', async () => {
      await home.app.sync();
      return (await friendsHome.app.session.seatFor('home', ['writer'])) !== null;
    });
    await close(page);
    await close(home);
    // Friend opens the linked page using their Home seat (with Home's owner closed)
    const friendsPage = await open(await enter(p, friend), { identity: friendsHome.app.identity });
    await friendsPage.app.join({ seatOf: friendsHome.app.session, source: 'home', audiences: ['writer'] });
    await until(friendsPage, 'the page shows its content', () => texts(friendsPage).includes('from the first device'));
    await write(friendsPage, 'from a friend');
    await close(friendsPage);
    await close(friendsHome);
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
    // Chronolog 0.4.0 Line 15: the redeemed admin device is confirmed; the second device signed in by attestation alone waits for confirmation before admitting or binding.
    expect([accepted.app.can('admit') && accepted.app.can('bind'), next.app.can('admit')]).toEqual([true, false]);
    const confirmer = await open(await enter(p, admin), { store: accepted.store });
    await confirmer.app.sync();
    await confirmer.app.confirmDevice(next.app.id);
    await close(confirmer);
    const confirmed = await open(await enter(p, admin), { store: next.store });
    await until(confirmed, 'confirmed admin device can admit and bind', () => confirmed.app.can('admit') && confirmed.app.can('bind'));
    await close(confirmed);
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
    // Through the service, where they sign in: the page shows itself to nobody that it doesn't know
    expect(invite.link).toBe(`${BASE}/invite/${p.id}/${invite.inviteId}#${invite.fragment}`);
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
      expect(reader.app.can('write')).toBe(false);
    }
    // Signing in alone would let them write, as it does everybody who gets in without an invitation
    const at = await enterByInvite(h, await person(), invite), reader = await open(at);
    expect(reader.app.isMember()).toBe(false);
    const asked = await reader.fetch(new URL('_tendril/log/attest', at.base).href, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceHex: reader.app.publicKeyHex }) });
    expect(asked.status).toBe(403);
  });
});

// Chronolog 0.4.0 gives an accepted writer invitation its role on the account so a next device
// holds the same role immediately; a reader invitation on a page whose genesis grants `@signed-in`
// writer still redeems without an account (`inviteSignsIn`).
describe.each([['read', 'reader', true], ['write', 'writer', false]] as const)('getting into a private page alone, a link for one person to %s, nobody by since', (_, role, expectsFail) => {
  let h: Handle, guest: Person;
  beforeEach(async () => {
    const { p, page } = await pageOfAHome();
    h = p;
    const invite = await page.admission['admission.invite']!({ role });
    await close(page);
    guest = await person();
    const accepted = await alone(await enterByInvite(h, guest, invite), { sees: ['from the first device'], by: redeem(invite.fragment) });
    expect(accepted.app.can('write')).toBe(role !== 'reader');
  }, 60_000);

  (expectsFail ? it.fails : it)('the person\'s next device holds the same role', async () => {
    const next = await alone(await enter(h, guest), { sees: ['from the first device'] });
    expect(next.app.can('write')).toBe(role !== 'reader');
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
      (await member.app.session.listLockboxes(friend.app.id, friend.app.identity)).some(box => box.group === group && box.epoch === currentEpoch));
    await close(member);
    const back = await open(at, { store: friend.store });
    await until(back, 'the friend reads the page and their own note went out', () =>
      ['from the first device', 'after the host forgot its key', 'from a friend'].every(text => texts(back).includes(text)) && back.app.status.pendingOperations === 0);
    await close(back);
    const last = await open(await enter(h, owner), { store: device.store });
    await until(last, 'the owner reads the friend', () => texts(last).includes('from a friend'));
  });
});

describe('getting back into a page that asks for approval of each device, with every device gone', () => {
  const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
  it('the recovery code lets the owner in alone, a wrong or a replaced one does not', { timeout: 180_000 }, async () => {
    const h = await create(), owner = ownerOf(h), device = await first(await enter(h, owner)), code = newCode();
    const switched = await device.admission['admission.paranoid']!(true, { recoveryCode: code });
    expect(switched.state).toMatchObject({ paranoid: true, recoveryCode: 'set' });
    expect(device.app.keyrings().map(k => k.keyringScope), 'the host’s key and Home’s are gone').toEqual(['recovery']);
    // A member approved after the switch writes too
    const { key } = await inDO(h.id, t => t.createLink('guest', 'Friends', 86_400));
    const friend = await open(await enter(h, await person(), key));
    await until(device, 'the friend asks', () => device.app.joinRequests().length === 1);
    await device.admission['admission.approve']!(friend.app.publicKeyHex, 'writer');
    await until(friend, 'the friend reads', () => texts(friend).includes('from the first device'));
    await write(friend, 'after the switch, by a friend');
    await close(friend); await close(device);

    // Without the code a new device of the owner waits, whatever the service holds
    expect(running.size, 'nobody else is there').toBe(0);
    const waiting = await open(await enter(h, owner));
    await waiting.background;
    expect(await waiting.admission['admission.state']!()).toMatchObject({ phase: 'waiting-approval', homeRecoveryEnabled: true });
    await expect(waiting.admission['admission.recoveryCode.open']!(newCode())).rejects.toMatchObject({ code: 'RECOVERY_CODE_UNKNOWN' });
    expect(texts(waiting)).toEqual([]);
    await waiting.admission['admission.recoveryCode.open']!(code);
    await until(waiting, 'the content opens', () => ['from the first device', 'after the switch, by a friend'].every(text => texts(waiting).includes(text)));
    await write(waiting, 'back with the code');
    // Used: the next code takes its place
    expect(await waiting.admission['admission.state']!()).toMatchObject({ administrator: true, recoveryCode: 'used' });
    const next = newCode();
    expect(await waiting.admission['admission.recoveryCode.set']!(next)).toMatchObject({ recoveryCode: 'set' });
    await close(waiting);

    await alone(await enter(h, owner), { sees: ['from the first device', 'after the switch, by a friend', 'back with the code'], writes: 'with the next code', by: async device_ => {
      await expect(device_.admission['admission.recoveryCode.open']!(code)).rejects.toMatchObject({ code: 'RECOVERY_CODE_UNKNOWN' });
      await device_.admission['admission.recoveryCode.open']!(next);
    } });
  });
});

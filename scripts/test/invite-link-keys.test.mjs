// Share links of a private page carry its read key (session/log-invite-keyring.mjs): the key lives
// in the link's fragment (`#invite=<token>`), is never sent to the host, and opens the page for
// anyone who has the link with nobody else online, a multi-use link for each who opens it.
// Revoking the link makes the host refuse it to new devices, and the revocation's key rotation
// (the existing removal of the invite's keyring) keeps it from what the page writes next.
// The in-process page host (helpers/log-page-host.mjs) runs no key courier: the link is the only
// way keys reach a visitor here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBytesStore, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { admissionExtensions as logAdmissionExtensions } from '../../session/log-admission.mjs';
import { privateReleaseExtensions as logPrivateReleaseExtensions, resolveEncryptedBranch } from '../../session/private-publication.mjs';
import { inviteLinkHint } from '../../docs/tutorial/shared/helpers/access-feedback.mjs';
import { BASE, imports, openLogPage, pageHost, topics } from './helpers/log-page-host.mjs';

// The extensions' methods answer `unknown`; these tests read their answers.
/** @typedef {{ methods: Record<string, (...args: any[]) => any> }} Extensions */
const admissionExtensions = /** @type {(...args: Parameters<typeof logAdmissionExtensions>) => Extensions} */ (logAdmissionExtensions);
const privateReleaseExtensions = /** @type {(...args: Parameters<typeof logPrivateReleaseExtensions>) => Extensions} */ (logPrivateReleaseExtensions);

/** Everything a device sends the host: each request's URL, headers and body, as text. */
function recorded(fetch, sent) {
  return async (input, init = {}) => {
    const request = new Request(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url, init);
    const body = request.body ? new TextDecoder().decode(await request.clone().arrayBuffer()) : '';
    sent.push(`${request.url} ${JSON.stringify([...request.headers])} ${body}`);
    return fetch(input, init);
  };
}

test('a multi-use share link of a private page opens it for two fresh devices with everyone offline, and its key never reaches the host; revoked, the host refuses it', { timeout: 180_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const sent = [];
  const open = (account, store = new MemoryBytesStore()) => openLogPage({ base: BASE, store, imports, topics, fetch: recorded(host.fetchAs(account), sent), builtins, syncIntervalMs: 0 });
  const ownerStore = new MemoryBytesStore();
  let owner = await open('acct:owner', ownerStore);
  await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'for readers' } })).finalized();
  const link = await admissionExtensions(owner.app).methods['admission.invite']({ role: 'reader', binding: { kind: 'public', max: 10 } });
  assert.equal(link.carriesKeys, true, 'a private page\'s share link carries its read key');
  assert.match(link.fragment, /^invite=[0-9a-f]{64}$/u);
  // The share control says so plainly
  assert.match(inviteLinkHint(link, link.binding), /^Anyone with this link can read this page, even when nobody else is online/u);
  const token = link.fragment.slice('invite='.length);
  await owner.app.close();

  // Two fresh devices, nobody else online: each opens the link and reads at once
  for (let i = 0; i < 2; i++) {
    const visitor = await open(null);
    const joined = await admissionExtensions(visitor.app, { onJoined: visitor.bindTopics }).methods['admission.redeem'](link.fragment);
    assert.equal(joined.phase, 'admitted');
    assert.equal(joined.waitingForKeys, false, 'the link opened the page key');
    assert.deepEqual(visitor.app.topic('notes').map(n => n.text), ['for readers']);
    assert.deepEqual(joined.members.filter(m => m.self).map(m => m.role), ['reader'], 'a reader link only reads');
    await visitor.app.close();
  }
  // The key stays in the link: no request of any device carried the token
  assert.ok(sent.length > 0);
  assert.equal(sent.filter(line => line.includes(token)).length, 0, 'the link\'s token never reaches the host');

  // The owner revokes it: the link's keyring leaves the log (a key rotation), and the host refuses the link
  owner = await open('acct:owner', ownerStore);
  const revoked = await admissionExtensions(owner.app).methods['admission.revokeInvite'](link.inviteId);
  assert.equal(revoked.members.some(m => m.accountId === `keyring:invite:${link.inviteId}`), false);
  assert.equal(revoked.invites.find(i => i.inviteId === link.inviteId)?.carriesKeys, false);
  await (await owner.app.write('notes', 'add', { command: 'add', arguments: { text: 'after the revocation' } })).finalized();
  await owner.app.close();
  const late = await open(null);
  await assert.rejects(admissionExtensions(late.app, { onJoined: late.bindTopics }).methods['admission.redeem'](link.fragment), /JOIN_REJECTED|INVITE/u);
  assert.equal(late.app.isMember(), false);
  await late.app.close();
});

test('the share control\'s copy says who can read with each kind of link', () => {
  assert.match(inviteLinkHint({ carriesKeys: true }, { kind: 'public', max: 10 }), /^Anyone with this link can read this page/u);
  assert.match(inviteLinkHint({ carriesKeys: true }, { kind: 'open' }), /^Whoever opens this link first can read this page/u);
  assert.match(inviteLinkHint({ carriesKeys: true }, { kind: 'email', email: 'a@b.test' }), /^Only a@b\.test, signed in, can use it/u);
  // A link without the key (a paranoid page, or made by a device without it) promises no reading alone
  assert.doesNotMatch(inviteLinkHint({ carriesKeys: false }, { kind: 'public', max: 10 }), /read|nobody else/u);
});

test('background invite cleanup and explicit withdrawal share a single key rotation', async () => {
  const { retireInviteKeyrings, retireRevokedInvite } = await import('../../session/log-invite-keyring.mjs');
  const inviteId = 'a'.repeat(64);
  let rotations = 0;
  let members = [{ keyringScope: 'invite:' + inviteId, principalHex: 'b'.repeat(64) }];
  const app = {
    session: {}, can: () => true, members: async () => members, invites: () => [{ inviteId, revoked: true }],
    async removeMember() { rotations++; await Promise.resolve(); members = []; },
  };
  await Promise.all([retireInviteKeyrings(app), retireRevokedInvite(app, inviteId)]);
  assert.equal(rotations, 1);
});

test('encrypted private invite branch routing: invitee auto-lands on prepared UI branch with zero host leak and offline owner', { timeout: 180_000 }, async () => {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  const open = (account, store = new MemoryBytesStore()) => openLogPage({ base: BASE, store, imports, topics, fetch: host.fetchAs(account), builtins, syncIntervalMs: 0 });
  const text = value => new TextEncoder().encode(value);
  const ownerStore = new MemoryBytesStore();
  let owner = await open('acct:owner', ownerStore);
  const ownerExt = privateReleaseExtensions(owner.app).methods;

  await ownerExt['privatePub.publish']({
    files: [{ path: 'app.html', bytes: text('<main>MAIN_DASHBOARD_UI</main>') }, { path: 'app.mjs', bytes: text('export const ui = "main";') }],
    entry: 'app.mjs',
    branch: 'main',
  });
  await ownerExt['privatePub.publish']({
    files: [{ path: 'app.html', bytes: text('<main>SUPERVISOR_BRIEFING_UI</main>') }, { path: 'app.mjs', bytes: text('export const ui = "supervisor";') }],
    entry: 'app.mjs',
    branch: 'supervisor',
  });

  const invite = await admissionExtensions(owner.app).methods['admission.invite']({ role: 'writer', binding: { kind: 'open' } });
  assert.equal(invite.carriesKeys, true);
  const routed = await ownerExt['privatePub.route']({ target: `invite:${invite.inviteId}`, branch: 'supervisor' });
  assert.equal(routed.target, `invite:${invite.inviteId}`);
  assert.equal(routed.branch, 'supervisor');
  assert.equal(routed.group, 'default');

  // Public authority routes stay completely empty and the host never sees the branch name or UI bytes.
  assert.deepEqual(owner.app.routes(), {});
  for (const secret of ['supervisor', 'SUPERVISOR_BRIEFING_UI', 'MAIN_DASHBOARD_UI']) {
    assert.equal(await host.serviceStore.holds(secret), false, `host must stay blind to ${secret}`);
  }
  // Owner themselves still lands on `main`.
  assert.equal(resolveEncryptedBranch(ownerExt['privatePub.list']())?.branch, 'main');
  await owner.app.close();

  // Invitee opens with only the invite link (no `#~supervisor` fragment, owner offline).
  const invitee = await open(null);
  const joined = await admissionExtensions(invitee.app, { onJoined: invitee.bindTopics }).methods['admission.redeem'](invite.fragment);
  assert.equal(joined.phase, 'admitted');
  assert.equal(joined.waitingForKeys, false);
  await invitee.app.sync();

  const inviteeExt = privateReleaseExtensions(invitee.app).methods;
  const inviteeListed = inviteeExt['privatePub.list']();
  assert.equal(inviteeListed.selfInviteId, invite.inviteId);
  assert.ok(inviteeListed.selfInviteIds.includes(invite.inviteId));

  const resolved = resolveEncryptedBranch(inviteeListed);
  assert.equal(resolved?.branch, 'supervisor');
  const opened = await inviteeExt['privatePub.open']({ release: resolved.record });
  const html = new TextDecoder().decode(opened.files.find(f => f.path === 'app.html').bytes);
  assert.equal(html, '<main>SUPERVISOR_BRIEFING_UI</main>');

  // A non-admin writer cannot mutate encrypted routes or default branch.
  await assert.rejects(inviteeExt['privatePub.route']({ target: `invite:${invite.inviteId}`, branch: 'main' }), { code: 'private_release_bind_required' });
  await assert.rejects(inviteeExt['privatePub.defaultBranch']({ branch: 'supervisor' }), { code: 'private_release_bind_required' });

  // Owner clears the invite route -> invitee falls back to `main`, then switches encrypted defaultBranch -> `supervisor`.
  owner = await open('acct:owner', ownerStore);
  const ownerExt2 = privateReleaseExtensions(owner.app).methods;
  await ownerExt2['privatePub.route']({ target: `invite:${invite.inviteId}`, branch: null });
  await invitee.app.sync();
  assert.equal(resolveEncryptedBranch(inviteeExt['privatePub.list']())?.branch, 'main');

  await ownerExt2['privatePub.defaultBranch']({ branch: 'supervisor' });
  assert.deepEqual(owner.app.routes(), {});
  assert.equal(await host.serviceStore.holds('supervisor'), false);
  await invitee.app.sync();
  assert.equal(resolveEncryptedBranch(inviteeExt['privatePub.list']())?.branch, 'supervisor');

  for (const s of [invitee, owner]) await s.app.close();
});

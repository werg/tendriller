// The page owner's `admission.*` methods over a log application session: who is in, invitations,
// redeeming an invite, letting a device in and removing one. The devices view
// (`@tendriller/kit/helpers/devices-view`) and `observeAdmission` call these through the owner
// port's extensions (`session.extensions.call('admission.state')`) and receive
// `{ topic: 'admission', state }` whenever membership changes.
import { keyringIdentity as deriveKeyring, KEYRING_LABEL, KEYRING_SUBJECT, keyringScope } from '../contract/keyring.mjs';
import { bindingExtensions } from './log-bindings.mjs';
import { groupLabelOfDomain, logGroupPolicy, normalizeGroupDeclaration } from './log-groups.mjs';
import { sourceExtensions } from './log-source.mjs';
import { attachInviteKeys, inviteKeyrings, inviteOfKeyring, openWithInvite } from './log-invite-keyring.mjs';
import { governanceExtensions, governed } from './log-governance.mjs';
import { approvalRole, homeListsAccount } from './log-home-delegation.mjs';
import { recoveryExtensions } from './log-recovery.mjs';

const INVITE_FRAGMENT = /^invite=([0-9a-f]{64})$/u;
// The devices view's words for roles, and the log's
const ROLES = new Map([['administrator', 'admin'], ['admin', 'admin'], ['writer', 'writer'], ['reader', 'reader']]);
const VIEW_ROLE = { owner: 'administrator', admin: 'administrator', writer: 'writer', reader: 'reader' };

const refused = (code, message) => Object.assign(Error(message), { code });

// The rights the owner account's signed-in devices get (`ownerGrant`), as the devices view words
// them and as the log's owner grant: Administrator is the log's default, the owner role.
const GRANT_OF_ROLE = {
  owner: { reader: true, writer: true, administrator: true, publisher: true },
  admin: { reader: true, writer: true, administrator: true, publisher: true },
  writer: { reader: true, writer: true, administrator: false, publisher: false },
  reader: { reader: true, writer: false, administrator: false, publisher: false },
};
function ownerGrantRole(input) {
  const grant = typeof input === 'string' ? GRANT_OF_ROLE[input === 'administrator' ? 'admin' : input] : input;
  if (!grant || typeof grant !== 'object') throw refused('ADMISSION_GRANT_INVALID', 'A grant is admin, writer or reader.');
  return grant.administrator ? 'owner' : grant.writer ? 'writer' : grant.reader !== false ? 'reader' : null;
}

// A passkey keyring is a reader member admitted under the account id `keyring:<scope>`
// (contract/keyring.mjs derives its keys from the passkey's per-page secret); an invite that carries
// keys has one under `keyring:invite:<inviteId>` (session/log-invite-keyring.mjs)
// and the host's central access keyring `keyring:central` (session/log-central-access.mjs)
const KEYRING_ACCOUNT = /^keyring:(account|page|recovery|home|central)$/u;
const keyringScopeOfAccount = accountId => KEYRING_ACCOUNT.exec(accountId ?? '')?.[1] ?? (inviteOfKeyring(accountId) ? 'invite' : null);
const KEYRING_LABELS = { recovery: 'Home recovery kit', home: 'Personal Home', invite: 'Invite link', central: 'Central access (host)' };
const HEX64 = /^[0-9a-f]{64}$/u;
const hexOf = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** A copy of a keyring secret given as bytes or 64-hex (CLI and Worker RPC); the caller zeroes it. */
function secretBytes(secret) {
  if (secret instanceof Uint8Array) return Uint8Array.from(secret);
  if (typeof secret === 'string' && HEX64.test(secret)) return Uint8Array.from(secret.match(/../gu), b => parseInt(b, 16));
  throw refused('KEYRING_SECRET_INVALID', 'The passkey returned no usable secret.');
}

/** The keyring's log identity, derived from its secret and this page's log id. */
async function keyringIdentity(app, secret) {
  const bytes = secretBytes(secret);
  try { return deriveKeyring(bytes, app.logId); } finally { bytes.fill(0); }
}

/** Whether this device lacks a key it needs to read the page: a group's current epoch, or a fact it stopped at. */
function needsKeys(app) {
  const groups = app.session.authority?.latest().registers.groups;
  if (!groups || groups.size === 0) return false;
  if (app.status.awaitingKeys) return true;
  for (const [group, g] of groups) if (app.session.getGroupKey(group, g.currentEpoch) === null) return true;
  return false;
}

function roleOf(value) {
  // The CLI's approve flags: { writer } or { writer, administrator }; none means a reader
  if (value && typeof value === 'object') return value.administrator ? 'admin' : value.writer ? 'writer' : 'reader';
  const role = ROLES.get(value);
  if (!role) throw refused('ADMISSION_ROLE_INVALID', `Unknown role ${value}`);
  return role;
}

const fingerprintOf = key => key.slice(0, 16).match(/.{4}/gu).join(' ');

/** The admission state the devices view renders, from the log's members and invites. */
export async function admissionState(app, { now = Date.now() } = {}) {
  const self = app.publicKeyHex;
  const member = app.isMember();
  const [members, invites] = await Promise.all([
    member ? app.members() : [],
    member && app.can('admit') ? app.invites() : [],
  ]);
  const administrator = app.can('admit');
  // Passkey unlock is for private pages (key groups) in trusting mode
  const privateLog = (app.session.authority?.latest().registers.groups.size ?? 0) > 0;
  // The trusted contacts' recovery keyring (session/log-recovery.mjs): a reader with no account
  const contactsKeyring = app.guardians?.keyringHex ?? null;
  const keyrings = members.filter(m => keyringScopeOfAccount(m.accountId) !== null)
    .map(m => ({ publicKey: m.principalHex, scope: keyringScopeOfAccount(m.accountId) }));
  const waitingForKeys = member && needsKeys(app);
  // Approval mode (paranoid): signed-in devices wait as requests until an admitter lets them in
  const paranoid = app.admissionMode === 'approval';
  const requests = app.joinRequests?.() ?? [];
  const accountRoles = app.session.authority?.latest().registers.accountRoles ?? new Map();
  // A removal is a settled revoke_device on the log's authority: the runtime wipes this
  // device's local data when it sees `removed` with `selfRemoved` (runtime/src/device.ts)
  const selfRemoved = !member && app.session.authority?.latest().registers.revoked?.has(self) === true;
  return {
    phase: member ? 'admitted' : selfRemoved ? 'removed' : requests.some(r => r.principalHex === self) ? 'waiting-approval' : 'waiting-admission',
    ...(selfRemoved ? { selfRemoved: true } : {}),
    logId: app.logId,
    publicKey: self,
    /** What an approver compares with this device: the first 16 hex digits of its key, in fours. */
    fingerprint: fingerprintOf(self),
    subject: members.find(m => m.principalHex === self)?.accountId?.startsWith('agent:') ? 'agent' : 'device',
    administrator,
    canAdmit: app.can('admit'),
    accountRole: VIEW_ROLE[members.find(m => m.principalHex === self)?.role] ?? null,
    ownerGrant: GRANT_OF_ROLE[app.ownerGrant ?? 'owner'],
    paranoid,
    members: members.map(m => ({
      publicKey: m.principalHex,
      self: m.principalHex === self,
      subject: keyringScopeOfAccount(m.accountId) || m.principalHex === contactsKeyring ? KEYRING_SUBJECT : m.accountId?.startsWith('agent:') ? 'agent' : 'device',
      label: m.principalHex === contactsKeyring ? 'Trusted contacts recovery' : KEYRING_LABELS[keyringScopeOfAccount(m.accountId)] ?? (keyringScopeOfAccount(m.accountId) ? KEYRING_LABEL : m.accountId ?? null),
      accountId: m.accountId ?? null,
      role: VIEW_ROLE[m.role] ?? null,
      // The devices view's administrators let devices in (the log's `admin` role); the owner also holds `admin`
      administrator: m.capabilities.includes('admit'),
      writer: m.capabilities.includes('write'),
      attested: m.accountId !== undefined && !keyringScopeOfAccount(m.accountId),
      via: m.accountId !== undefined && !keyringScopeOfAccount(m.accountId) ? 'account' : 'grant',
      // The device that created the page's log (its genesis names it)
      ...(m.principalHex === app.genesis?.creatorPublicKeyHex ? { creator: true } : {}),
      scopes: keyringScopeOfAccount(m.accountId) ? [m.accountId, ...m.capabilities] : m.capabilities,
      keyReady: m.wrapKey,
    })),
    invites: invites.map(i => ({
      inviteId: i.inviteId,
      role: VIEW_ROLE[i.role] ?? i.role,
      maxUses: i.maxUses,
      redemptions: i.uses,
      expiresAtMs: i.expiresAtMs,
      revoked: i.revoked,
      expired: i.expiresAtMs <= now,
      binding: { kind: i.maxUses === 1 ? 'open' : 'public', max: i.maxUses },
      /** The link opens the page keys with nobody else online (its keyring is a member). */
      carriesKeys: members.some(m => inviteOfKeyring(m.accountId) === i.inviteId),
    })),
    // Devices that signed in while the page requires approval, or that nothing on the page names
    pending: administrator ? requests.map(r => ({
      publicKey: r.principalHex,
      accountId: r.accountId,
      label: r.accountId,
      // Paranoid mode holds every device back; a page that follows Home, accounts its list does not name
      reason: paranoid ? 'paranoid_mode' : 'not_on_home_list',
      requestedAtMs: r.requestedAtMs,
      // A known account adding a device joins with its role; the view asks to compare the fingerprint
      ...(accountRoles.has(r.accountId) && r.role ? { accountRole: VIEW_ROLE[r.role] ?? r.role } : {}),
      // On a page that follows Home: an account Home lists joins with the role Home gives it
      ...(homeListsAccount(app, r.accountId) ? { throughHome: true } : {}),
      // The role it joins with when approved as is (null: nothing names its account; it needs one)
      role: VIEW_ROLE[r.role] ?? r.role ?? null,
      fingerprint: fingerprintOf(r.principalHex),
    })) : [],
    // Nothing waits on a stuck update or a declined request on the log: the view's banners stay hidden
    stuck: null,
    denied: false,
    notices: [],
    keyrings,
    /** A Home recovery code (a keyring `keyring:recovery`) can open this page on a device of the owner's account. */
    homeRecoveryEnabled: keyrings.some(k => k.scope === 'recovery'),
    /**
     * Trusted contacts (guardian recovery, session/log-recovery.mjs): how many must help, the wait,
     * and pending requests with their match codes, so any live device of the account can cancel one
     * (null: none set). A device that lost access sees it too, and its own request (`self`).
     */
    recovery: app.guardians ? {
      threshold: app.guardians.threshold, contacts: app.guardians.guardians.length, delayMs: app.guardians.delayMs,
      requests: app.recoveryRequests().map(r => ({ publicKey: r.principalHex, label: r.label ?? null, requestedAtMs: r.requestedAtMs,
        readyAtMs: r.readyAtMs, shares: r.shares, threshold: r.threshold, matchCode: r.matchCode, self: r.principalHex === self })),
    } : null,
    /** The page is linked to the owner's Personal Home: Home can open it on a device of the account. */
    homeSharing: keyrings.some(k => k.scope === 'home'),
    /** The host keeps a key for this page (central access): it seals the keys to new devices of signed-in accounts. */
    centralAccess: keyrings.some(k => k.scope === 'central'),
    /** An administrator may link this private page to the owner's Home (not in paranoid mode: no keyrings there). */
    canConnectHome: privateLog && administrator && !paranoid,
    /** This member holds no key for some of the page yet: a passkey this page knows opens it now. */
    waitingForKeys,
    /** Where reading stopped for want of a key: each domain and the group epoch it waits for. */
    awaitingKeys: [...(app.session.awaitingKeys ?? new Map())].map(([domain, k]) => ({ domain, group: k.group.slice(0, 12), epoch: k.epoch })),
    /** Each key group's current epoch and the epochs this device holds a key for. */
    keyEpochs: [...(app.session.authority?.latest().registers.groups ?? new Map())].map(([group, g]) => ({
      group: group.slice(0, 12), current: g.currentEpoch,
      held: Array.from({ length: g.currentEpoch }, (_, i) => i + 1).filter(e => app.session.getGroupKey(group, e) !== null),
    })),
    // Paranoid mode has no passkey keyrings: every key holder was approved by an administrator
    keyringEnroll: privateLog && administrator && !paranoid,
    keyringUnlock: privateLog && !paranoid && waitingForKeys && keyrings.some(k => k.scope !== 'recovery' && k.scope !== 'invite' && k.scope !== 'central'),
    passkeyUnlock: privateLog && !paranoid && waitingForKeys && keyrings.some(k => k.scope === 'account' || k.scope === 'page'),
    /** This member waits for keys and the page is linked to the owner's Home: Home opens it now (session/home-link.mjs). */
    homeUnlock: privateLog && !paranoid && waitingForKeys && keyrings.some(k => k.scope === 'home'),
    error: app.status.syncError,
  };
}

/**
 * The `LogOwnerExtensions` a page Worker serves beside its log application session.
 * `onJoined` runs after this device redeemed an invite (the Worker binds topics then, when it may).
 */
export function admissionExtensions(app, { onJoined = async () => {}, inviteEmail = null } = {}) {
  // Devices that join while this owner runs are announced ("New device signed in")
  let known = null;
  const notices = [];
  const state = async () => {
    const value = await admissionState(app);
    const keys = new Set(value.members.map(m => m.publicKey));
    // The first list this device reads as a member is the baseline: only later joins are news
    if (value.phase !== 'admitted') return { ...value, notices: [] };
    if (known === null) known = keys;
    else {
      for (const m of value.members) {
        // An invite's keyring comes with the invite the owner just made: no news
        if (known.has(m.publicKey) || m.self || inviteOfKeyring(m.accountId)) continue;
        // A passkey keyring is not a device: its notice says passkey unlock was set up
        notices.push(m.subject === KEYRING_SUBJECT
          ? { id: `passkey-added:${m.publicKey}`, kind: 'passkey-added', subject: m.subject, label: m.label, publicKey: m.publicKey }
          : { id: `new-device:${m.publicKey}`, kind: 'new-device', subject: m.subject, label: m.label, publicKey: m.publicKey });
        if (notices.length > 20) notices.shift();
      }
      known = keys;
    }
    return { ...value, notices: [...notices] };
  };
  const methods = {
    'admission.state': state,
    'admission.refresh': async () => { await app.sync().catch(() => {}); return state(); },
    'admission.invite': async ({ role, expiresInMs = 7 * 86_400_000, binding = { kind: 'open' } } = {}) => {
      const email = binding.kind === 'email' ? String(binding.email ?? '').trim().toLowerCase() : null;
      if (email !== null && !/^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{1,63}$/u.test(email)) throw refused('ADMISSION_EMAIL_INVALID', 'Enter the invitee\'s email address');
      if (email !== null && !inviteEmail) throw refused('ADMISSION_EMAIL_UNAVAILABLE', 'This page cannot bind invites to an email address');
      const maxUses = binding.kind === 'public' ? (Number.isSafeInteger(binding.max) && binding.max > 0 ? binding.max : 1000) : 1;
      const invite = await app.createInvite({ role: roleOf(role ?? 'writer'), maxUses, expiresAtMs: Date.now() + expiresInMs });
      const fragment = `invite=${invite.token}`;
      // An email invite opens through the service's invite route, which checks the signed-in address
      // (the host keeps the binding; the log keeps role, uses and expiry). Withdraw it if binding fails.
      let link = null;
      if (email !== null) {
        try { link = `${(await inviteEmail({ inviteId: invite.inviteId, email })).link}#${fragment}`; } catch (error) {
          await app.revokeInvite(invite.inviteId).catch(() => {});
          throw error;
        }
      }
      // On a private page the link carries the page keys when this device holds them
      const carriesKeys = await attachInviteKeys(app, invite).catch(() => false);
      return {
        inviteId: invite.inviteId, role: VIEW_ROLE[invite.role] ?? invite.role, maxUses: invite.maxUses, expiresAtMs: invite.expiresAtMs, fragment, carriesKeys,
        binding: email !== null ? { kind: 'email', email } : binding.kind === 'public' ? { kind: 'public', max: maxUses } : { kind: 'open' },
        ...(link ? { link } : {}),
      };
    },
    // Withdrawing an invite retires its keyring too (rotating the page keys)
    'admission.revokeInvite': async inviteId => {
      await app.revokeInvite(inviteId);
      for (const m of await inviteKeyrings(app, inviteId)) await app.removeMember(m.principalHex);
      return state();
    },
    'admission.redeem': async fragment => {
      const match = INVITE_FRAGMENT.exec(String(fragment ?? ''));
      if (!match) throw refused('ADMISSION_INVITE_MALFORMED', 'This invite link is not valid');
      if (!app.isMember()) {
        await app.join({ inviteToken: match[1] });
        await onJoined();
      }
      // A link that carries the page keys opens them now, with nobody else online
      if (needsKeys(app)) await openWithInvite(app, match[1]).catch(() => 0);
      return state();
    },
    // A device waiting for approval joins with `role`, or `'inherit'` (`{ inherit: true }`): it holds
    // what its account's sources give it, now and later. With no role chosen, a device of an account
    // Home's list names inherits on a page that follows Home (its role keeps following the list),
    // and any other request joins with the role it names (its invite's or account's), else writer.
    // A device that did not ask joins with `role` (writer by default).
    'admission.approve': async (publicKey, role) => {
      const flagless = role === undefined || role === null || (role && typeof role === 'object' && Object.keys(role).length === 0);
      const inherit = role === 'inherit' || (role && typeof role === 'object' && role.inherit === true);
      const request = (app.joinRequests?.() ?? []).find(r => r.principalHex === publicKey);
      if (request) await app.approveJoin(publicKey, inherit ? 'inherit' : flagless ? approvalRole(app, request) : roleOf(role));
      else if (inherit) throw refused('ADMISSION_INHERIT_REQUEST', 'Only a signed-in device that asked to join can inherit its account\'s role; choose a role.');
      else await app.admitMember({ principalHex: publicKey, role: flagless ? 'writer' : roleOf(role) });
      return state();
    },
    // Removing a device that only asked to join declines its request
    'admission.remove': async publicKey => {
      if (!app.isMember(publicKey) && (app.joinRequests?.() ?? []).some(r => r.principalHex === publicKey)) await app.declineJoin(publicKey);
      else await app.removeMember(publicKey);
      return { removed: true, state: await state() };
    },
    /**
     * Paranoid mode: every signed-in device waits for an administrator's approval. Turning it on
     * removes passkey keyrings (rotating the keys); turning it off needs an owner's device.
     */
    'admission.paranoid': async on => {
      if (on === undefined || on === null) return { paranoid: app.admissionMode === 'approval' };
      if (typeof on !== 'boolean') throw refused('PARANOID_INPUT_INVALID', 'Paranoid mode takes on or off.');
      if (on) {
        if (app.admissionMode !== 'approval') await app.setAdmissionMode('approval');
        // Hardened admission trusts no host: the owner's own account waits for approval too
        if (app.approvalScope !== 'every') await app.setApprovalScope('every');
        for (const m of await app.members()) if (keyringScopeOfAccount(m.accountId)) await app.removeMember(m.principalHex);
      } else {
        if (app.admissionMode !== 'attested') await app.setAdmissionMode('attested');
        if (app.approvalScope !== 'unnamed') await app.setApprovalScope('unnamed');
      }
      return { paranoid: on, state: await state() };
    },
    /** The rights the owner account's signed-in devices get: admin (default), writer or reader. */
    'admission.ownerGrant': async input => {
      if (input === undefined || input === null) return { ownerGrant: GRANT_OF_ROLE[app.ownerGrant] };
      const role = ownerGrantRole(input);
      if (!role) throw refused('ADMISSION_GRANT_INVALID', 'A grant is admin, writer or reader.');
      if (app.ownerGrant !== role) await app.setOwnerGrant(role);
      return { ownerGrant: GRANT_OF_ROLE[role], state: await state() };
    },
    'admission.removeAccount': async accountId => {
      for (const m of await app.members()) if (m.accountId === accountId) await app.removeMember(m.principalHex);
      return state();
    },
    'admission.keyring.status': async () => {
      const value = await state();
      return { keyrings: value.keyrings, enroll: value.keyringEnroll, unlock: value.keyringUnlock };
    },
    /**
     * Register a passkey keyring (administrators): derive its keys from the passkey's per-page secret,
     * admit it as a reader and seal it every epoch's key. Later rotations seal to it like to any member.
     */
    'admission.keyring.enroll': async (secret, { scope } = {}) => {
      const which = keyringScope(scope);
      const keyring = await keyringIdentity(app, secret);
      try {
        const existing = (await app.members()).find(m => m.principalHex === keyring.publicKeyHex);
        if (existing) {
          if (keyringScopeOfAccount(existing.accountId) !== which) throw refused('KEYRING_SCOPE_MISMATCH', 'This passkey is already set up for this page with another scope.');
          return { keyring: keyring.publicKeyHex, scope: which, created: false };
        }
        if (!(await state()).keyringEnroll) throw refused('KEYRING_ENROLL_UNAVAILABLE', 'Only an administrator of a private page sets up passkey unlock.');
        // Home's keyring is one of the page's owners: Home manages the page's access through it
        if (which === 'home') await app.admitMember({ principalHex: keyring.publicKeyHex, role: 'owner', accountId: 'keyring:home', wrapKeyHex: hexOf(keyring.wrapPublicKey) });
        else await app.enrollKeyring(keyring, `keyring:${which}`);
        return { keyring: keyring.publicKeyHex, scope: which, created: true };
      } finally { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); }
    },
    /**
     * Open the page on this device with a passkey: rebuild the keyring's keys, open the page keys
     * sealed to it (each checked against the log) and keep copies sealed to this device.
     */
    'admission.keyring.unlock': async secret => {
      const keyring = await keyringIdentity(app, secret);
      try {
        const scope = keyringScopeOfAccount((await app.members()).find(m => m.principalHex === keyring.publicKeyHex)?.accountId);
        if (!scope) throw refused('KEYRING_NO_MATCH', 'This passkey does not unlock this page. Use the passkey you set up for it, or wait for your agent or another device.');
        if (scope === 'recovery') throw refused('KEYRING_RECOVERY_FLOW_REQUIRED', 'Use Home recovery to restore this browser.');
        if (!app.isMember()) throw refused('KEYRING_NOT_MEMBER', 'Sign in on this device first: passkey unlock opens the page keys for a device of your account.');
        const gained = await app.unlockWith(keyring);
        if (gained === 0 && needsKeys(app)) throw refused('KEYRING_KEYS_MISSING', 'This passkey holds no page key yet; an administrator device will add it on its next visit.');
        return { unlocked: true, keys: gained, state: await state() };
      } finally { keyring.signingSeed.fill(0); keyring.wrapSecretKey.fill(0); }
    },
    /** Remove passkey keyrings (all, or one scope's, or one by key); each removal rotates the page keys. */
    'admission.keyring.remove': async ({ scope, publicKey = null } = {}) => {
      const which = scope === undefined || scope === null ? null : keyringScope(scope);
      const removed = [];
      for (const m of await app.members()) {
        const of = keyringScopeOfAccount(m.accountId);
        if (!of || (which !== null && of !== which) || (publicKey !== null && m.principalHex !== publicKey)) continue;
        await app.removeMember(m.principalHex);
        removed.push(m.principalHex);
      }
      return { removed, state: await state() };
    },
  };
  // A log with a quorum (session/log-governance.mjs) turns these into proposals its approvers endorse
  for (const name of ['admission.approve', 'admission.remove', 'admission.removeAccount', 'admission.paranoid', 'admission.ownerGrant']) {
    const direct = methods[name];
    methods[name] = async (...args) => {
      const outcome = await governed(app, () => direct(...args));
      return outcome.applied ? outcome.value : { proposed: outcome.proposed, state: await state() };
    };
  }
  const access = {
    'admission.state': 'read', 'admission.refresh': 'read', 'admission.redeem': 'read',
    'admission.invite': 'write', 'admission.revokeInvite': 'write', 'admission.approve': 'write', 'admission.remove': 'write', 'admission.removeAccount': 'write',
    'admission.paranoid': 'write', 'admission.ownerGrant': 'write',
    'admission.keyring.status': 'read', 'admission.keyring.unlock': 'read',
    'admission.keyring.enroll': 'write', 'admission.keyring.remove': 'write',
  };
  return {
    methods,
    access,
    subscribe(emit) {
      let last = '', queued = false;
      const push = () => {
        if (queued) return;
        queued = true;
        queueMicrotask(() => {
          queued = false;
          void state().then(next => {
            const key = JSON.stringify(next);
            if (key !== last) { last = key; emit({ topic: 'admission', state: next }); }
          }).catch(() => {});
        });
      };
      const stopChange = app.onChange(push);
      const stopStatus = app.onStatus(push);
      return () => { stopChange(); stopStatus(); };
    },
  };
}

/**
 * Everything a page Worker serves beside its session: the `admission.*`, `log.*`, `groups.*`, `source.*` and `recovery.*` methods and, when the
 * page has one, its application definition (`app.definition`), which the tab binds so
 * `session.command(name, input)` and `session.query(name, input)` follow its routes.
 */
export function pageOwnerExtensions(app, { definition = null, onJoined, inviteEmail, signIn } = {}) {
  const admission = admissionExtensions(app, { onJoined, inviteEmail });
  const governance = governanceExtensions(app);
  const bindings = bindingExtensions(app);
  const groups = groupExtensions(app);
  const source = sourceExtensions(app);
  const content = contentExtensions(app);
  const recovery = recoveryExtensions(app, { signIn });
  const plain = definition ? JSON.parse(JSON.stringify(definition)) : null;
  return {
    methods: { ...admission.methods, ...governance.methods, ...bindings.methods, ...groups.methods, ...source.methods, ...content.methods, ...recovery.methods, 'app.definition': () => plain },
    access: { ...admission.access, ...governance.access, ...bindings.access, ...groups.access, ...source.access, ...content.access, ...recovery.access, 'app.definition': 'read' },
    subscribe: admission.subscribe,
  };
}

/**
 * Where content this device put stands on the page log (`content.*`): a put stores it here and
 * on the log service, retried on every sync (`app.content.unpublished` counts what has not
 * arrived). `content.status(target)` answers `available` (held here, nothing waiting),
 * `saved-locally` (held here, uploads still waiting), `storage-full` or `access-required` (the
 * last sync was refused for that reason), or `unconfirmed` (this device does not hold it).
 * `content.retry()` syncs now; `content.release(target)` unpins it here. The log service keeps
 * the log's content for as long as the log keeps it; there is no per-item lease to give back.
 */
export function contentExtensions(app) {
  const status = async target => {
    if (!(await app.content.has(target).catch(() => false))) return 'unconfirmed';
    if (app.content.unpublished === 0) return 'available';
    const error = String(app.status?.syncError ?? '');
    if (/quota|storage[_ -]?full|insufficient_storage|\b507\b/iu.test(error)) return 'storage-full';
    if (!app.status?.canAuthor || /forbidden|not_member|\b403\b/iu.test(error)) return 'access-required';
    return 'saved-locally';
  };
  return {
    methods: {
      'content.status': status,
      'content.retry': async target => { await app.sync().catch(() => {}); return target === undefined ? null : status(target); },
      'content.release': async target => { await app.content.unpin(target); return true; },
    },
    access: { 'content.status': 'read', 'content.retry': 'write', 'content.release': 'write' },
  };
}

/**
 * The page's key groups (`groups.*`): the page's own (`default`) and each declared group
 * (`tendril.json` "groups", a domain `g-<label>` of the log's genesis), whether this device holds
 * it, who it is for, and reconciling a declaration's members with the log (`groups.declare`).
 */
export function groupExtensions(app) {
  const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const list = () => {
    const registers = app.session.authority?.latest().registers;
    return app.genesis.domains.filter(d => d.label !== 'public').map(d => {
      const label = groupLabelOfDomain(d.domain);
      return {
        id: label ? d.label : 'default',
        group: d.label,
        label: label ?? 'page',
        topics: [...d.topics],
        held: app.holdsGroup(d.label),
        exists: registers?.groups.has(d.label) ?? false,
        stale: registers?.staleGroups.has(d.label) ?? false,
        policy: app.groupPolicy(d.label),
      };
    });
  };
  const byLabel = label => {
    const found = list().find(g => g.label === label && g.id !== 'default');
    if (!found) throw refused('GROUP_UNKNOWN', `This page has no group ${label}; key groups are fixed when its log is created.`);
    return found;
  };
  return {
    methods: {
      'groups.status': () => list(),
      /** Who reads a topic: everyone on the page, or a declared group's members (and whether this device does). */
      'groups.visibility': target => {
        const group = target && typeof target === 'object' ? String(target.group ?? '') : app.groupOfTopic(String(target));
        if (group === null) return { target, everyone: true, public: true, canRead: true, label: null, members: [] };
        const g = list().find(x => x.group === group);
        if (!g) throw refused('GROUP_UNKNOWN', 'No key group of this page has that id.');
        if (g.id === 'default') return { target, everyone: true, group: 'default', label: g.label, canRead: g.held, members: [] };
        // Its holders, as far as a holder may know; a viewer outside the group learns nothing about them
        const owners = new Set([...(app.session.authority?.latest().registers.accountRoles ?? new Map())].filter(([, r]) => r === 'owner').map(([a]) => a));
        const members = g.held ? app.members().filter(m => m.capabilities.includes('read') && app.holdsGroup(group, m.principalHex) && !keyringScopeOfAccount(m.accountId)).map(m => ({
          publicKey: m.principalHex, accountId: m.accountId ?? null, self: m.principalHex === app.publicKeyHex,
          agent: /^(?:agent|mcp):/u.test(m.accountId ?? ''), owner: m.principalHex === app.genesis.creatorPublicKeyHex || owners.has(m.accountId),
          label: m.accountId ?? null,
        })) : [];
        return { target, everyone: false, group: g.group, label: g.label, canRead: g.held, policy: g.held ? g.policy : null, members };
      },
      /** Set who holds a declared group (an administrator); leaving it rotates its key. */
      'groups.setPolicy': async (group, policy) => {
        const g = list().find(x => x.group === group && x.id !== 'default');
        if (!g) throw refused('GROUP_UNKNOWN', 'No declared group of this page has that id.');
        if (!app.can('admin')) throw refused('GROUP_POLICY_ADMIN', 'Only an administrator changes who holds a group.');
        await app.setGroupPolicy(g.group, policy && Object.keys(policy).length ? policy : null);
        return { group: g.group, policy: app.groupPolicy(g.group) };
      },
      /** Bring a declared group's members on the log in line with its declaration (`apply`: write it). */
      'groups.declare': async (raw, { apply = false } = {}) => {
        const decl = normalizeGroupDeclaration(raw?.label, raw);
        const g = byLabel(decl.label);
        const policy = logGroupPolicy(decl);
        if (!sameJson(g.topics, decl.topics)) throw refused('GROUP_TOPICS_FIXED', `groups.${decl.label} keeps the topics its log was created with (${g.topics.join(', ')}).`);
        if (sameJson(g.policy, policy)) return { label: decl.label, status: 'current' };
        if (!apply) return { label: decl.label, status: 'planned', policy };
        if (!app.can('admin')) throw refused('GROUP_POLICY_ADMIN', 'Only an administrator changes who holds a group.');
        await app.setGroupPolicy(g.group, policy);
        return { label: decl.label, status: 'updated', policy };
      },
    },
    access: { 'groups.status': 'read', 'groups.visibility': 'read', 'groups.declare': 'write', 'groups.setPolicy': 'write' },
  };
}

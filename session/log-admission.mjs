// The page owner's `admission.*` methods over a log application session: who is in, invitations,
// redeeming an invite, letting a device in and removing one. The devices view
// (`@tendriller/kit/helpers/devices-view`) and `observeAdmission` call these through the owner
// port's extensions (`session.extensions.call('admission.state')`) and receive
// `{ topic: 'admission', state }` whenever membership changes.
import { createLogIdentity } from '@chronolog/peer-session/log-service';
import { deriveKeyringSeeds, KEYRING_LABEL, KEYRING_SUBJECT, keyringScope } from '../contract/keyring.mjs';
import { bindingExtensions } from './log-bindings.mjs';

const INVITE_FRAGMENT = /^invite=([0-9a-f]{64})$/u;
// The devices view's words for roles, and the log's
const ROLES = new Map([['administrator', 'admin'], ['admin', 'admin'], ['writer', 'writer'], ['reader', 'reader']]);
const VIEW_ROLE = { owner: 'administrator', admin: 'administrator', writer: 'writer', reader: 'reader' };

const refused = (code, message) => Object.assign(Error(message), { code });

// A passkey keyring is a reader member admitted under the account id `keyring:<scope>`
// (contract/keyring.mjs derives its keys from the passkey's per-page secret)
const KEYRING_ACCOUNT = /^keyring:(account|page|recovery)$/u;
const keyringScopeOfAccount = accountId => KEYRING_ACCOUNT.exec(accountId ?? '')?.[1] ?? null;
const HEX64 = /^[0-9a-f]{64}$/u;

/** A copy of a keyring secret given as bytes or 64-hex (CLI and Worker RPC); the caller zeroes it. */
function secretBytes(secret) {
  if (secret instanceof Uint8Array) return Uint8Array.from(secret);
  if (typeof secret === 'string' && HEX64.test(secret)) return Uint8Array.from(secret.match(/../gu), b => parseInt(b, 16));
  throw refused('KEYRING_SECRET_INVALID', 'The passkey returned no usable secret.');
}

/** The keyring's log identity, derived from its secret and this page's log id. */
async function keyringIdentity(app, secret) {
  const bytes = secretBytes(secret);
  try {
    const { signingSeed, wrapSeed } = await deriveKeyringSeeds(bytes, app.logId);
    try { return createLogIdentity({ signingSeed, wrapSeed }); } finally { signingSeed.fill(0); wrapSeed.fill(0); }
  } finally { bytes.fill(0); }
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
  const role = ROLES.get(value);
  if (!role) throw refused('ADMISSION_ROLE_INVALID', `Unknown role ${value}`);
  return role;
}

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
  const keyrings = members.filter(m => keyringScopeOfAccount(m.accountId) !== null)
    .map(m => ({ publicKey: m.principalHex, scope: keyringScopeOfAccount(m.accountId) }));
  const waitingForKeys = member && needsKeys(app);
  // A removal is a settled revoke_device on the log's authority: the runtime wipes this
  // device's local data when it sees `removed` with `selfRemoved` (runtime/src/device.ts)
  const selfRemoved = !member && app.session.authority?.latest().registers.revoked?.has(self) === true;
  return {
    phase: member ? 'admitted' : selfRemoved ? 'removed' : 'waiting-admission',
    ...(selfRemoved ? { selfRemoved: true } : {}),
    logId: app.logId,
    publicKey: self,
    subject: members.find(m => m.principalHex === self)?.accountId?.startsWith('agent:') ? 'agent' : 'device',
    administrator,
    canAdmit: app.can('admit'),
    accountRole: VIEW_ROLE[members.find(m => m.principalHex === self)?.role] ?? null,
    ownerGrant: 'administrator',
    paranoid: false,
    members: members.map(m => ({
      publicKey: m.principalHex,
      self: m.principalHex === self,
      subject: keyringScopeOfAccount(m.accountId) ? KEYRING_SUBJECT : m.accountId?.startsWith('agent:') ? 'agent' : 'device',
      label: keyringScopeOfAccount(m.accountId) === 'recovery' ? 'Home recovery kit' : keyringScopeOfAccount(m.accountId) ? KEYRING_LABEL : m.accountId ?? null,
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
    })),
    pending: [],
    // Nothing waits on a stuck update or a declined request on the log: the view's banners stay hidden
    stuck: null,
    denied: false,
    notices: [],
    keyrings,
    /** This member holds no key for some of the page yet: a passkey this page knows opens it now. */
    waitingForKeys,
    /** Where reading stopped for want of a key: each domain and the group epoch it waits for. */
    awaitingKeys: [...(app.session.awaitingKeys ?? new Map())].map(([domain, k]) => ({ domain, group: k.group.slice(0, 12), epoch: k.epoch })),
    /** Each key group's current epoch and the epochs this device holds a key for. */
    keyEpochs: [...(app.session.authority?.latest().registers.groups ?? new Map())].map(([group, g]) => ({
      group: group.slice(0, 12), current: g.currentEpoch,
      held: Array.from({ length: g.currentEpoch }, (_, i) => i + 1).filter(e => app.session.getGroupKey(group, e) !== null),
    })),
    keyringEnroll: privateLog && administrator,
    keyringUnlock: privateLog && waitingForKeys && keyrings.some(k => k.scope !== 'recovery'),
    passkeyUnlock: privateLog && waitingForKeys && keyrings.some(k => k.scope !== 'recovery'),
    error: app.status.syncError,
  };
}

/**
 * The `LogOwnerExtensions` a page Worker serves beside its log application session.
 * `onJoined` runs after this device redeemed an invite (the Worker binds topics then, when it may).
 */
export function admissionExtensions(app, { onJoined = async () => {} } = {}) {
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
        if (known.has(m.publicKey) || m.self) continue;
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
      if (binding.kind === 'email') throw refused('ADMISSION_EMAIL_INVITE_HOST', 'Email invites are sent by the page host: use `tendril page invite --email`');
      const maxUses = binding.kind === 'public' ? (Number.isSafeInteger(binding.max) && binding.max > 0 ? binding.max : 1000) : 1;
      const invite = await app.createInvite({ role: roleOf(role ?? 'writer'), maxUses, expiresAtMs: Date.now() + expiresInMs });
      return { inviteId: invite.inviteId, role: VIEW_ROLE[invite.role] ?? invite.role, maxUses: invite.maxUses, expiresAtMs: invite.expiresAtMs, fragment: `invite=${invite.token}` };
    },
    'admission.revokeInvite': async inviteId => { await app.revokeInvite(inviteId); return state(); },
    'admission.redeem': async fragment => {
      const match = INVITE_FRAGMENT.exec(String(fragment ?? ''));
      if (!match) throw refused('ADMISSION_INVITE_MALFORMED', 'This invite link is not valid');
      if (!app.isMember()) {
        await app.join({ inviteToken: match[1] });
        await onJoined();
      }
      return state();
    },
    'admission.approve': async (publicKey, role = 'writer') => { await app.admitMember({ principalHex: publicKey, role: roleOf(role) }); return state(); },
    'admission.remove': async publicKey => { await app.removeMember(publicKey); return { removed: true, state: await state() }; },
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
        await app.enrollKeyring(keyring, `keyring:${which}`);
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
  const access = {
    'admission.state': 'read', 'admission.refresh': 'read', 'admission.redeem': 'read',
    'admission.invite': 'write', 'admission.revokeInvite': 'write', 'admission.approve': 'write', 'admission.remove': 'write', 'admission.removeAccount': 'write',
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
 * Everything a page Worker serves beside its session: the `admission.*` and `log.*` methods and, when the
 * page has one, its application definition (`app.definition`), which the tab binds so
 * `session.command(name, input)` and `session.query(name, input)` follow its routes.
 */
export function pageOwnerExtensions(app, { definition = null, onJoined } = {}) {
  const admission = admissionExtensions(app, { onJoined });
  const bindings = bindingExtensions(app);
  const plain = definition ? JSON.parse(JSON.stringify(definition)) : null;
  return {
    methods: { ...admission.methods, ...bindings.methods, 'app.definition': () => plain },
    access: { ...admission.access, ...bindings.access, 'app.definition': 'read' },
    subscribe: admission.subscribe,
  };
}

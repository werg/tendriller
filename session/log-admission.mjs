// The page owner's `admission.*` methods over a log application session: who is in, invitations,
// redeeming an invite, letting a device in and removing one. The devices view
// (`@tendriller/kit/helpers/devices-view`) and `observeAdmission` call these through the owner
// port's extensions (`session.extensions.call('admission.state')`) and receive
// `{ topic: 'admission', state }` whenever membership changes.
import { bindingExtensions } from './log-bindings.mjs';

const INVITE_FRAGMENT = /^invite=([0-9a-f]{64})$/u;
// The devices view's words for roles, and the log's
const ROLES = new Map([['administrator', 'admin'], ['admin', 'admin'], ['writer', 'writer'], ['reader', 'reader']]);
const VIEW_ROLE = { owner: 'administrator', admin: 'administrator', writer: 'writer', reader: 'reader' };

const refused = (code, message) => Object.assign(Error(message), { code });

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
      subject: m.accountId?.startsWith('agent:') ? 'agent' : 'device',
      label: m.accountId ?? null,
      accountId: m.accountId ?? null,
      role: VIEW_ROLE[m.role] ?? null,
      // The devices view's administrators let devices in (the log's `admin` role); the owner also holds `admin`
      administrator: m.capabilities.includes('admit'),
      writer: m.capabilities.includes('write'),
      attested: m.accountId !== undefined,
      via: m.accountId !== undefined ? 'account' : 'grant',
      // The device that created the page's log (its genesis names it)
      ...(m.principalHex === app.genesis?.creatorPublicKeyHex ? { creator: true } : {}),
      scopes: m.capabilities,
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
    keyrings: [],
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
        notices.push({ id: `new-device:${m.publicKey}`, kind: 'new-device', subject: m.subject, label: m.label, publicKey: m.publicKey });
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
  };
  const access = {
    'admission.state': 'read', 'admission.refresh': 'read', 'admission.redeem': 'read',
    'admission.invite': 'write', 'admission.revokeInvite': 'write', 'admission.approve': 'write', 'admission.remove': 'write', 'admission.removeAccount': 'write',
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

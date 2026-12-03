/**
 * Host admission evidence: signed Ed25519 host attestations (`signHostAttestationV2`,
 * verified inside the `chronolog/admission` standard reducer) and invite
 * redemption bookkeeping. The host never signs `$admission` operations or sees
 * epoch keys; key lockboxes live directly in the `$keys` public-control topic.
 */
import { bytesToHex, encodeRecord, hexToBytes, signHostAttestationV2, type HostAttestationPayload } from '@chronolog/authority';
import { authorityRecord, type AuthorityRecord } from '../../contract/authority.mjs';
import { localAgentGrant } from './access';
import { selectedApplication } from './application';
import { requireHostAttestationIdentity } from './host-attestation';
import { HttpError } from './http';
import { notifyDiscoveryWatchers } from './discovery';
import { withAuthorityMutation } from './authority';
import { activeLogId, admissionPolicy, isParanoid, memberAccountIds, publicationsBranches, recordMemberAccount, rosterMembers, type ControlInvite, type ControlState } from './control-state';
import { sendPushNotification, vapidConfig } from './push';
import { readControlState } from './control-replay';
import type { Tendril } from './tendril';

/** Attestations are short-lived evidence; online members admit within minutes. */
export const ATTESTATION_TTL_MS = 10 * 60_000;
/** Pending host attestations kept per page (newest first): enough for a class or an event joining at once. */
const PENDING_LIMIT = 1024;

export type HostAttestationV2Payload = HostAttestationPayload & {
  readonly subject: 'device' | 'agent';
  readonly pageId: string;
  readonly accountId: string;
  /**
   * Never a plaintext address: `h1:<hex>` (host-salted digest of the account's attested email,
   * matched against `email:h1:<hex>` in the admission accounts) or, for an email-bound invite
   * redemption, the invite's `i1:<hex>` binding.
   */
  readonly email: string | null;
  readonly wrapKey: string;
  readonly label: string;
  readonly inviteId: string | null;
  readonly issuedAt: number;
  readonly nonce: string;
  /**
   * The account's verified org groups that this page's on-log policies name (`$admission`
   * group rules, `$publications` `read.groups`): canonical (lowercase, ascending, distinct, at
   * most `MAX_ATTESTED_GROUPS`). Absent for agents. Branch reads by group use only these.
   */
  readonly groups?: readonly string[];
};

export interface SignedHostAttestationV2 {
  readonly payload: HostAttestationV2Payload;
  readonly signature: string;
}

/** Host agent keys are base64url; Chronolog and attestations use lowercase hex. */
export function agentKeyHex(publicKey: string): string {
  const binary = atob(publicKey.replace(/-/g, '+').replace(/_/g, '/'));
  if (binary.length !== 32) throw new HttpError(400, 'invalid_public_key');
  return bytesToHex(Uint8Array.from(binary, char => char.charCodeAt(0)));
}

const intendedOwner = (t: Tendril): string | null => t.db.get<string | null>('intended_owner', null)?.toLowerCase() ?? null;

const hmacHex = async (key: Uint8Array, text: string): Promise<string> => {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return bytesToHex(new Uint8Array(await crypto.subtle.sign('HMAC', imported, new TextEncoder().encode(text))));
};

/**
 * Public `$admission` names an email only by this page's salted digest. The salt is page
 * storage the host never publishes, so the digest cannot be reversed by guessing addresses.
 */
export async function admissionEmailDigest(t: Tendril, email: string | null): Promise<string | null> {
  if (!email) return null;
  let salt = t.db.get<string | null>('admission_email_salt', null);
  if (!salt) {
    const fresh = randomHex(32);
    t.transaction(() => { if (!t.db.get<string | null>('admission_email_salt', null)) t.db.set('admission_email_salt', fresh); });
    salt = t.db.get<string>('admission_email_salt', fresh);
  }
  return `h1:${await hmacHex(hexToBytes(salt), `tendriller/admission-email/v1:${email.toLowerCase()}`)}`;
}

/** An email-bound invite's on-log binding: HMAC under the invite secret (see session `inviteEmailDigest`). */
export async function inviteEmailDigest(secretHex: string, email: string): Promise<string> {
  return `i1:${await hmacHex(hexToBytes(secretHex), `tendriller/invite-email/v1:${email.trim().toLowerCase()}`)}`;
}

/** Account principals the host requires in a genesis admission policy. */
export async function admissionAccounts(t: Tendril): Promise<string[]> {
  const owner = t.db.get<string | null>('owner_account', null), intended = intendedOwner(t);
  if (!owner) return intended ? [`email:${await admissionEmailDigest(t, intended)}`] : [];
  const email = await admissionEmailDigest(t, await ownerAdmissionEmail(t, owner));
  return email ? [owner, `email:${email}`] : [owner];
}

export async function ownerAdmissionEmail(t: Tendril, owner: string): Promise<string | null> {
  const cached = t.db.get<{ account: string; email: string | null } | null>('owner_admission_email', null);
  if (cached?.account === owner) return cached.email;
  const email = attestedEmail(t, await accountEmails(t, owner));
  t.transaction(() => { if (t.db.get<string | null>('owner_account', null) === owner) t.db.set('owner_admission_email', { account: owner, email }); });
  return email;
}

export async function accountEmails(t: Tendril, accountId: string): Promise<{ primary: string | null; all: string[] }> {
  const rows = await t.env.ACCOUNTS.prepare(`SELECT lower(email) AS email, 1 AS primary_email FROM accounts WHERE id=? AND email IS NOT NULL
    UNION SELECT lower(e.email) AS email, 0 AS primary_email FROM identity_emails e JOIN identities i ON i.provider=e.provider AND i.subject=e.subject WHERE i.account_id=?`)
    .bind(accountId, accountId).all<{ email: string; primary_email: number }>();
  const all = [...new Set(rows.results.map(row => row.email))];
  return { primary: rows.results.find(row => row.primary_email === 1)?.email ?? null, all };
}

function attestedEmail(t: Tendril, emails: { primary: string | null; all: string[] }): string | null {
  const intended = intendedOwner(t);
  return intended && emails.all.includes(intended) ? intended : emails.primary;
}

const randomHex = (bytes: number) => bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));

async function signAttestation(
  t: Tendril,
  fields: Pick<HostAttestationV2Payload, 'subject' | 'accountId' | 'email' | 'publicKey' | 'wrapKey' | 'label' | 'inviteId'> & { readonly pqWrapKey?: string; readonly groups?: readonly string[] },
): Promise<SignedHostAttestationV2> {
  const host = await requireHostAttestationIdentity(t.env);
  const now = t.now();
  const logId = activeLogId(t);
  // One host-attestation primitive: a member record (`grant: 'member'`) here; a host pass is the
  // same record with `grant: 'pass'` (`issueHostPass`, authority.ts).
  const payload: HostAttestationV2Payload = {
    grant: 'member',
    subject: fields.subject,
    pageId: t.tid,
    logId,
    accountId: fields.accountId,
    email: fields.email,
    publicKey: fields.publicKey,
    wrapKey: fields.wrapKey,
    ...(fields.pqWrapKey ? { pqWrapKey: fields.pqWrapKey } : {}),
    label: fields.label,
    inviteId: fields.inviteId,
    ...(fields.groups ? { groups: [...fields.groups] } : {}),
    issuedAt: now,
    expiresAtMs: now + ATTESTATION_TTL_MS,
    nonce: randomHex(32),
  };
  return signHostAttestationV2(payload, host);
}

const membersOf = (state: ControlState | null): Set<string> =>
  new Set(state ? rosterMembers(state).map(m => m.publicKey) : []);

/** Drop expired entries and keys already admitted in `$admission`. Synchronous; call inside a transaction. */
export function prunePendingAdmissions(t: Tendril, state: ControlState | null): void {
  t.db.run('DELETE FROM admission_attestations WHERE expires_at<=?', t.now());
  for (const key of membersOf(state)) t.db.run('DELETE FROM admission_attestations WHERE public_key=?', key);
  t.db.run(`DELETE FROM admission_attestations WHERE public_key NOT IN
    (SELECT public_key FROM admission_attestations ORDER BY issued_at DESC, public_key LIMIT ?)`, PENDING_LIMIT);
}

function retainAttestation(t: Tendril, signed: SignedHostAttestationV2, state: ControlState | null): void {
  const bytes = encodeRecord(signed);
  t.db.run(`INSERT INTO admission_attestations(public_key,record,issued_at,expires_at) VALUES(?,?,?,?)
    ON CONFLICT(public_key) DO UPDATE SET record=excluded.record,issued_at=excluded.issued_at,expires_at=excluded.expires_at`,
    signed.payload.publicKey, bytes.slice().buffer, signed.payload.issuedAt, signed.payload.expiresAtMs);
  prunePendingAdmissions(t, state);
  notifyDiscoveryWatchers(t, 'a');
}

export function dropPendingAdmission(t: Tendril, publicKey: string): void {
  t.db.run('DELETE FROM admission_attestations WHERE public_key=?', publicKey);
}

export function pendingAdmissions(t: Tendril, state: ControlState | null): AuthorityRecord[] {
  const admitted = membersOf(state);
  return t.db.all<{ public_key: string; record: ArrayBuffer }>('SELECT public_key,record FROM admission_attestations WHERE expires_at>? ORDER BY issued_at, public_key', t.now())
    .filter(row => !admitted.has(row.public_key))
    .map(row => authorityRecord(new Uint8Array(row.record)));
}

export interface InviteRedemption { readonly inviteId: string; readonly secret: string }

/** Verify an invite against the signed policy and this account. Throws the user-facing refusal. */
export async function checkInvite(
  t: Tendril,
  state: ControlState | null,
  input: InviteRedemption,
  accountId: string,
  emails: string[],
): Promise<{ invite: ControlInvite; email?: string }> {
  const invite = (state ? admissionPolicy(state) : null)?.invites?.find(row => row.inviteId === input.inviteId);
  if (!invite) throw new HttpError(404, 'invite_unknown', 'This invitation is not part of the page’s current signed admission policy.');
  const digest = bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', hexToBytes(input.secret))));
  if (digest !== invite.secretDigest) throw new HttpError(403, 'invite_secret_invalid', 'The invitation link is incomplete or altered.');
  if (invite.revoked) throw new HttpError(410, 'invite_revoked', 'An administrator revoked this invitation.');
  if (invite.expiresAtMs <= t.now()) throw new HttpError(410, 'invite_expired', 'This invitation has expired.');
  if (invite.binding.kind === 'email') {
    const bound = invite.binding.email;
    const digests = await Promise.all(emails.map(email => inviteEmailDigest(input.secret, email)));
    if (!digests.includes(bound)) {
      throw new HttpError(403, 'invite_email_mismatch', 'This invitation is for another email address. Sign in with that address.');
    }
  }
  redemptionAllowed(t, invite, accountId);
  return { invite, ...(invite.binding.kind === 'email' ? { email: invite.binding.email } : {}) };
}

/** Record one account's use of an invite, atomically re-checking its cap. Call inside a transaction. */
export function recordInviteRedemption(t: Tendril, invite: ControlInvite, accountId: string, publicKey: string | null): void {
  redemptionAllowed(t, invite, accountId);
  t.db.run(`INSERT INTO invite_redemptions(invite_id,account_id,public_key,redeemed_at) VALUES(?,?,?,?)
    ON CONFLICT(invite_id,account_id) DO UPDATE SET public_key=CASE WHEN excluded.public_key='' THEN invite_redemptions.public_key ELSE excluded.public_key END`,
    invite.inviteId, accountId, publicKey ?? '', t.now());
}

/**
 * An early refusal only: the `$admission` kernel enforces the invite's `maxUses` when a member
 * admits the newcomer (`invite_exhausted`). Refusing here spares another account an attestation
 * no member could use. An account that already redeemed the invite may sign in again.
 */
function redemptionAllowed(t: Tendril, invite: ControlInvite, accountId: string): void {
  const accounts = t.db.all<{ account_id: string }>('SELECT account_id FROM invite_redemptions WHERE invite_id=?', invite.inviteId).map(row => row.account_id);
  if (accounts.includes(accountId) || !Number.isSafeInteger(invite.maxUses)) return;
  if (Math.max(accounts.length, invite.uses ?? 0) < invite.maxUses!) return;
  if (invite.binding.kind !== 'public') throw new HttpError(409, 'invite_redeemed', 'This invitation was already used by another account.');
  throw new HttpError(409, 'invite_exhausted', 'This invitation has reached its member limit.');
}

export async function attestDevice(
  t: Tendril,
  input: { accountId: string; publicKey: string; wrapKey: string; pqWrapKey?: string; invite?: InviteRedemption; commit(): void },
): Promise<SignedHostAttestationV2> {
  const state = await readControlState(t);
  const emails = await accountEmails(t, input.accountId);
  const checked = input.invite ? await checkInvite(t, state, input.invite, input.accountId, emails.all) : null;
  const signed = await signAttestation(t, {
    subject: 'device',
    accountId: input.accountId,
    email: checked?.email ?? await admissionEmailDigest(t, attestedEmail(t, emails)),
    publicKey: input.publicKey,
    wrapKey: input.wrapKey,
    ...(input.pqWrapKey ? { pqWrapKey: input.pqWrapKey } : {}),
    label: 'Browser device',
    inviteId: checked?.invite.inviteId ?? null,
    groups: await attestedGroups(t, state, input.accountId),
  });
  t.transaction(() => {
    input.commit();
    if (checked) recordInviteRedemption(t, checked.invite, input.accountId, input.publicKey);
    recordMemberAccount(t, input.publicKey, input.accountId);
    retainAttestation(t, signed, state);
  });
  // A paranoid page holds another device of a member account for one administrator approval: tell
  // the owner's subscribed devices (Web Push, when the page has subscriptions) with the fingerprint.
  if (state && isParanoid(state) && memberAccountIds(state).includes(input.accountId) && vapidConfig(t.env)) {
    const fingerprint = (input.publicKey.slice(0, 16).match(/.{4}/g) ?? []).join(' ');
    t.ctx.waitUntil(sendPushNotification(t, { title: 'A new device wants to join', tag: 'admission',
      body: `A member's account is adding a new device (fingerprint ${fingerprint}). Approve or deny it in Devices and access.` },
      fetch, { roles: ['owner'] }).then(() => undefined, () => undefined));
  }
  return signed;
}

/**
 * Attest a granted agent's key for admission. Members admit it with exactly the page's on-log
 * `agentGrant`; the agent that created the page is already its genesis administrator.
 */
export async function issueAgentAttestation(t: Tendril, agentId: string): Promise<SignedHostAttestationV2> {
  const grant = localAgentGrant(t, agentId);
  if (!grant) throw new HttpError(403, 'agent_grant_required');
  const owner = t.db.get<string | null>('owner_account', null);
  const email = await admissionEmailDigest(t, owner ? await ownerAdmissionEmail(t, owner) : intendedOwner(t));
  const signed = await signAttestation(t, {
    subject: 'agent',
    accountId: owner ?? `pending:${t.tid}`,
    email,
    publicKey: agentKeyHex(grant.public_key),
    wrapKey: grant.wrap_key,
    ...(grant.pq_wrap_key ? { pqWrapKey: grant.pq_wrap_key } : {}),
    label: `@${grant.handle}`,
    inviteId: null,
  });
  const state = await readControlState(t);
  t.transaction(() => {
    const current = localAgentGrant(t, agentId);
    if (!current || current.revision !== grant.revision) throw new HttpError(409, 'agent_grant_changed');
    retainAttestation(t, signed, state);
  });
  return signed;
}

export async function attestGrantedAgent(t: Tendril, agentId: string): Promise<void> {
  try { await withAuthorityMutation(t, () => issueAgentAttestation(t, agentId)); }
  catch (error) {
    if (error instanceof HttpError && ['attestation_unconfigured', 'agent_grant_changed', 'agent_grant_required'].includes(error.code)) return;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Attested org groups

/** Groups one attestation names at most (the `chronolog/admission` bound). */
export const MAX_ATTESTED_GROUPS = 256;

/** Org groups this page's signed policies name: `$admission` group rules and `$publications` `read.groups`. */
export function pageReferencedGroups(state: ControlState | null): Set<string> {
  const out = new Set<string>();
  if (!state) return out;
  for (const rule of admissionPolicy(state)?.groupPolicy?.rules ?? []) if (typeof rule?.group === 'string') out.add(rule.group.toLowerCase());
  for (const entry of Object.values(publicationsBranches(state).branches)) {
    const groups = (entry.policy as { read?: { groups?: unknown } } | undefined)?.read?.groups;
    if (Array.isArray(groups)) for (const g of groups) if (typeof g === 'string') out.add(g.toLowerCase());
  }
  return out;
}

/**
 * The groups a fresh attestation for `accountId` carries: its verified org groups (the
 * `identity_groups` rows the sign-in sync and org webhooks keep, the one source of group
 * membership) that this page's policies name. Only those: `$admission` is public control data,
 * so an account's other memberships never reach the log. A group stays until the host observes
 * the departure (the sync or webhook deletes the row), not merely until its sync TTL lapses.
 */
export async function attestedGroups(t: Tendril, state: ControlState | null, accountId: string): Promise<string[]> {
  return (await attestedGroupsByAccount(t, state, [accountId])).get(accountId) ?? [];
}

async function attestedGroupsByAccount(t: Tendril, state: ControlState | null, accountIds: readonly string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>(accountIds.map(id => [id, []]));
  const named = pageReferencedGroups(state);
  if (named.size === 0 || accountIds.length === 0 || !t.env.ACCOUNTS) return out;
  const held = new Map<string, Set<string>>();
  for (let i = 0; i < accountIds.length; i += 90) {
    const chunk = accountIds.slice(i, i + 90);
    const rows = await t.env.ACCOUNTS.prepare(`SELECT DISTINCT account_id, group_id FROM identity_groups WHERE account_id IN (${chunk.map(() => '?').join(',')})`)
      .bind(...chunk).all<{ account_id: string; group_id: string }>();
    for (const row of rows.results) {
      const group = row.group_id.toLowerCase();
      if (!named.has(group)) continue;
      const set = held.get(row.account_id) ?? new Set<string>();
      set.add(group);
      held.set(row.account_id, set);
    }
  }
  for (const [account, set] of held) out.set(account, [...set].sort().slice(0, MAX_ATTESTED_GROUPS));
  return out;
}

const sameGroups = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((g, i) => g === b[i]);

interface AttestedMemberLike {
  readonly publicKey: string;
  readonly wrapKey?: string;
  readonly pqWrapKey?: string;
  readonly attested?: { readonly accountId?: string; readonly subject?: string; readonly attestation?: { readonly payload?: Partial<HostAttestationV2Payload> } };
}

/**
 * Newer attestations for members whose verified groups no longer match their recorded ones
 * (joined or left a group, or a policy started or stopped naming one). An online administrator
 * submits each as `$admission` `refreshAttestation`; the reducer verifies it like an admission and
 * changes only the member's `attested` record. Reused while unexpired, so polling signs nothing new.
 */
export async function groupAttestationRefreshes(t: Tendril, state: ControlState | null): Promise<SignedHostAttestationV2[]> {
  if (!state) return [];
  // The full `$admission` member records (`rosterMembers` keeps only roles).
  const members = (state.control.roster.members as unknown as AttestedMemberLike[]).filter(m => {
    const att = m.attested;
    return typeof m.wrapKey === 'string' && att?.subject === 'device' && typeof att.accountId === 'string' && att.attestation?.payload?.publicKey === m.publicKey;
  });
  if (!members.length) return [];
  const desired = await attestedGroupsByAccount(t, state, [...new Set(members.map(m => m.attested!.accountId!))]);
  const cached = t.db.get<Record<string, SignedHostAttestationV2>>('attestation_refreshes', {});
  const next: Record<string, SignedHostAttestationV2> = {};
  const out: SignedHostAttestationV2[] = [];
  const fresh = (rec: SignedHostAttestationV2) => rec.payload.expiresAtMs - t.now() > ATTESTATION_TTL_MS / 2;
  for (const m of members) {
    const recorded = m.attested!.attestation!.payload!;
    const want = desired.get(m.attested!.accountId!) ?? [];
    if (sameGroups(Array.isArray(recorded.groups) ? recorded.groups : [], want)) continue;
    const prior = cached[m.publicKey];
    const reuse = prior && fresh(prior) && sameGroups(prior.payload.groups ?? [], want) && prior.payload.wrapKey === m.wrapKey;
    const signed = reuse ? prior : await signAttestation(t, {
      subject: 'device',
      accountId: m.attested!.accountId!,
      email: typeof recorded.email === 'string' ? recorded.email : null,
      publicKey: m.publicKey,
      wrapKey: m.wrapKey!,
      ...(m.pqWrapKey ? { pqWrapKey: m.pqWrapKey } : {}),
      label: typeof recorded.label === 'string' ? recorded.label : 'Browser device',
      inviteId: null,
      groups: want,
    });
    next[m.publicKey] = signed;
    out.push(signed);
  }
  if (JSON.stringify(next) !== JSON.stringify(cached)) t.db.set('attestation_refreshes', next);
  return out;
}

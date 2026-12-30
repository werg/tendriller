// What a key let in or handed out on a page: the invitations it made that still work, the keyrings it
// set up, and the roles it gave to other accounts. Removing a device, or taking a recovery code back,
// leaves these standing (the log's registers do not say who made them), so they are read from the
// log's own entries, each signed by its author. So too which account was banned along with a key.
import {
  AUTHORITY_DOMAIN,
  assertionOf,
  cameInThrough,
  decodeEntry,
  deviceSubjectOf,
  inviteIdOf,
  principalOfSubject,
  readEntry,
  type LogEntry,
} from '@chronolog/peer-session';
import { governed } from './log-governance.ts';
import { PAGE, accountSubject, liveGrants, registersOf, submitAssertions } from './log-grants.ts';
import { inviteOfKeyring, retireRevokedInvite } from './log-invite-keyring.ts';
import type { LogApplicationSession as App } from './log-primitives.ts';

export type { App, LogEntry };

export interface MadeInvite {
  readonly inviteId: string;
  readonly role: string;
  readonly expiresAtMs: number;
}

export interface MadeGrant {
  readonly accountId: string;
  readonly role: string;
  readonly atMs: number;
}

export interface MadeKeyring {
  readonly publicKey: string;
  readonly scope: string;
}

export interface MadeBy {
  readonly invites: MadeInvite[];
  readonly grants: MadeGrant[];
  readonly keyrings: MadeKeyring[];
}

/** The page's authority entries, those behind the checkpoint this device started from included. */
async function authorityEntries(app: App): Promise<Iterable<LogEntry>> {
  const view = app.session.authority;
  const host = app.session.host;
  if (!view) return [];
  if (view.base === null || !host) return view.entries().values();
  const entries: LogEntry[] = [];
  for (let cursor = '', more = true; more;) {
    const page = await host.pullAfter(app.logId, AUTHORITY_DOMAIN, cursor, app.session.reader(AUTHORITY_DOMAIN));
    for (const raw of page.entries) {
      if (raw.entry instanceof Uint8Array) {
        try {
          entries.push(readEntry(decodeEntry(raw.entry)));
        } catch {
          /* ignore unreadable */
        }
      }
    }
    ({ more, next: cursor } = page);
  }
  return entries;
}

/**
 * The accounts banned in one fact with the key `device` (`pid:<id>`) that are still banned: lifting
 * the key's ban lifts them too. The registers list bans one by one, so the fact says which go together.
 */
export async function bannedWith(app: App, device: string): Promise<string[]> {
  const banned = app.banned();
  const out = new Set<string>();
  for (const entry of await authorityEntries(app)) {
    const together = entry.says.flatMap((statement) => {
      const a = assertionOf(statement);
      return a?.relation === 'ban' && a.banned ? [a.subject] : [];
    });
    if (!together.includes(device)) continue;
    for (const subject of together) if (subject.startsWith('acct:') && banned.has(subject)) out.add(subject.slice('acct:'.length));
  }
  return [...out].sort();
}

/** What `keys` made on the page that still counts. */
export async function madeBy(app: App, keys: readonly string[]): Promise<MadeBy> {
  const regs = registersOf(app);
  const now = app.session.nowMs?.() ?? Date.now();
  const made: MadeBy = { invites: [], grants: [], keyrings: [] };
  if (!regs || keys.length === 0) return made;
  const keyIds = keys.map((k) => principalOfSubject(deviceSubjectOf(k)));
  const live = new Map([...regs.invites].filter(([, i]) => !i.revoked && i.expiresAtMs > now && i.uses < i.maxUses));
  const own = new Set(keyIds.map((key) => regs.accounts.get(key) ?? regs.keyringOwners.get(key)?.accountId));
  const grants = new Map(
    liveGrants(regs)
      .filter((g) => g.target === PAGE && g.subject.startsWith('acct:') && !own.has(g.subject.slice('acct:'.length)))
      .map((g) => [`${g.subject} ${g.role}`, g]),
  );
  for (const m of app.keyrings()) {
    const ownerHex = m.keyringOwner?.principalHex;
    if (ownerHex !== undefined && keyIds.includes(ownerHex) && inviteOfKeyring(m.keyringScope) === null) {
      made.keyrings.push({ publicKey: m.principalHex, scope: m.keyringScope ?? '' });
    }
  }
  if (live.size === 0 && grants.size === 0) return made;
  /** The last entry that gave each role: a later one by somebody else stands on its own. */
  const given = new Map<string, { by: LogEntry['by']; atMs: number }>();
  for (const entry of [...(await authorityEntries(app))].sort((a, b) => (a.head.at ?? 0) - (b.head.at ?? 0))) {
    const by = entry.by;
    for (const statement of entry.says) {
      const a = assertionOf(statement);
      if (a?.relation === 'grant') given.set(`${a.subject} ${a.role}`, { by, atMs: entry.head.at ?? 0 });
      const invite = a?.relation === 'invite' && keyIds.includes(by) ? live.get(inviteIdOf(a.publicKeyHex)) : undefined;
      if (a?.relation === 'invite' && invite) {
        made.invites.push({ inviteId: inviteIdOf(a.publicKeyHex), role: invite.role, expiresAtMs: invite.expiresAtMs });
      }
    }
  }
  for (const [key, grant] of grants) {
    const from = given.get(key);
    if (from && keyIds.includes(from.by)) {
      made.grants.push({ accountId: grant.subject.slice('acct:'.length), role: grant.role, atMs: from.atMs });
    }
  }
  return made;
}

/**
 * Withdraw invitations, with the page keys their links carry; answers how many went (under a quorum the
 * others are asked and none has gone yet).
 */
export async function takeBackInvites(app: App, invites: readonly MadeInvite[]): Promise<number> {
  let gone = 0;
  for (const { inviteId } of invites) {
    if (!(await governed(app, () => app.revokeInvite(inviteId))).applied) continue;
    await retireRevokedInvite(app, inviteId);
    gone += 1;
  }
  return gone;
}

/**
 * What a recovery code let in, itself included, and what it and they gave to others: taking the code
 * back removes the devices, not the invitations and roles.
 */
export async function throughKeyring(
  app: App,
  keyring: string,
): Promise<{ readonly devices: string[]; readonly invites: MadeInvite[]; readonly grants: MadeGrant[] }> {
  // `returned` names the keyring each device came back with
  const returned = registersOf(app)?.returned ?? new Map();
  const keyringId = principalOfSubject(deviceSubjectOf(keyring));
  const keys = new Set<string>([keyringId]);
  for (let size = 0; size !== keys.size;) {
    size = keys.size;
    for (const [device, via] of returned) {
      if (keys.has(via.keyringHex)) keys.add(device);
    }
  }
  const { invites, grants } = await madeBy(app, [...keys]);
  return {
    devices: [...keys].filter((key) => key !== keyringId && app.members().some((m) => m.principalHex === key)),
    invites,
    grants,
  };
}

/** This person's devices that came in through one of these recovery codes, this device aside. */
export function cameThroughCodes(app: App, codes: readonly string[]) {
  const returned = registersOf(app)?.returned ?? new Map();
  const account = registersOf(app)?.accounts.get(app.id);
  const through = new Set(codes.flatMap((code) => [...cameInThrough(returned, principalOfSubject(deviceSubjectOf(code)))]));
  return app
    .members()
    .filter(
      (m) =>
        through.has(m.principalHex) &&
        m.keyringScope === undefined &&
        m.principalHex !== app.id &&
        m.accountId !== undefined &&
        m.accountId === account,
    )
    .map((m) => ({
      publicKey: m.principalHex,
      label: m.displayName ?? '',
      atMs: returned.get(m.principalHex)?.atMs ?? null,
    }));
}

/**
 * Take a recovery code back. What came in through it stays but for `without`: only this moment can
 * remove a device that came back with a code, no device from before it can later.
 */
export function takeBackCode(app: App, code: string, without: readonly string[]) {
  if (without.length === 0) return governed(app, () => app.revokeKeyring(code));
  const keeps = [...cameInThrough(registersOf(app)?.returned ?? new Map(), principalOfSubject(deviceSubjectOf(code)))]
    .filter((key) => !without.includes(key))
    .map((key) => deviceSubjectOf(key).slice('pid:'.length))
    .sort();
  return governed(app, () => submitAssertions(app, [{ relation: 'revoke_keyring', principalHex: code, keeps }]));
}

/** Take back roles given to other accounts, all in one entry. */
export const takeBackGrants = (app: App, grants: readonly Pick<MadeGrant, 'accountId' | 'role'>[]) =>
  governed(app, () =>
    submitAssertions(
      app,
      grants.map(({ accountId, role }) => ({
        relation: 'revoke_grant',
        subject: accountSubject(accountId),
        role,
        target: PAGE,
      })),
    ),
  );

/**
 * Who takes part in a page through an organization or team (`page_org_members` in D1), and what the
 * host still serves them once that membership ended.
 *
 * The page log keeps the groups a device was attested for when it joined; nothing on the log ends
 * them, short of removing the device. So the host keeps, for each such account, what the group gives
 * it, what it holds otherwise and when the membership ends. Once it ended, the host serves the
 * account only what it holds otherwise; when the membership is back, everything again, with nothing
 * to undo on the log. That is a courier's refusal, not the log's word: the page's other devices take
 * the account for a member until an administrator removes it.
 *
 * The rows are written with the authority change that causes them, so nothing polls, and a departure
 * reaches only the pages it concerns.
 */
import { LEVEL, groupsNamedBy, orgMembersOf, type AuthorityGenesis, type AuthorityRegisters, type Level, type OrgMember } from '../log-authority';

type Row = readonly [account: string, group: string, withGroup: Level, without: Level, signedIn: Level];
const rowsOf = (members: ReadonlyMap<string, OrgMember>): Map<string, Row> => new Map([...members].flatMap(([account, m]) =>
  [...m.groups].map(([group, level]): [string, Row] => [`${account}\0${group}`, [account, group, level, m.without, m.signedIn]])));

/**
 * The statements an authority change makes: rows that appeared or changed are written, rows that went
 * are removed. A new row takes its end from the membership the host verified; a changed one keeps it
 * (sign-ins and departures move it).
 */
export function orgMemberStatements(db: D1Database, tid: string, genesis: AuthorityGenesis, before: AuthorityRegisters, after: AuthorityRegisters, now: number): D1PreparedStatement[] {
  const namedBefore = groupsNamedBy(before), namedAfter = groupsNamedBy(after);
  if (namedBefore.size === 0 && namedAfter.size === 0) return [];
  const old = rowsOf(orgMembersOf(genesis, before)), next = rowsOf(orgMembersOf(genesis, after));
  const wrote = [...next].filter(([key, row]) => String(old.get(key)) !== String(row)).map(([, row]) => row);
  const gone = [...old].filter(([key]) => !next.has(key)).map(([, [account, group]]) => [account, group]);
  const unnamed = [...namedBefore].filter(group => !namedAfter.has(group));
  return [
    ...(wrote.length ? [writeRows(db, tid, wrote, now)] : []),
    ...(gone.length ? [db.prepare('DELETE FROM page_org_members WHERE page_id = ? AND (account_id, group_id) IN (SELECT r.value->>0, r.value->>1 FROM json_each(?) r)')
      .bind(tid, JSON.stringify(gone))] : []),
    // An account a rule let in that never joined a device has nothing on the log to go with the rule
    ...(unnamed.length ? [db.prepare('DELETE FROM page_org_members WHERE page_id = ? AND group_id IN (SELECT value FROM json_each(?))').bind(tid, JSON.stringify(unnamed))] : []),
  ];
}

/** `invited`: set for rows of an account the page lets in itself (absent: the log wrote them, and a row there keeps its own). */
function writeRows(db: D1Database, tid: string, rows: readonly Row[], now: number, invited?: boolean): D1PreparedStatement {
  // A group no verified membership backs any more counts as run out: the next sign-in says otherwise
  return db.prepare(`INSERT INTO page_org_members(page_id, account_id, group_id, with_group, without_groups, signed_in, invited, ends_at, left_at)
    SELECT ?1, r.value->>0, r.value->>1, r.value->>2, r.value->>3, r.value->>4, ?4,
      COALESCE((SELECT MAX(g.expires_at) FROM identity_groups g WHERE g.account_id = r.value->>0 AND g.group_id = r.value->>1), ?3),
      (SELECT g.left_at FROM identity_groups g WHERE g.account_id = r.value->>0 AND g.group_id = r.value->>1 ORDER BY g.expires_at DESC LIMIT 1)
    FROM json_each(?2) r WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.id = r.value->>0)
    ON CONFLICT(page_id, account_id, group_id) DO UPDATE SET ${invited === undefined
      ? 'with_group = excluded.with_group, without_groups = excluded.without_groups, signed_in = excluded.signed_in' : 'invited = excluded.invited'}`)
    .bind(tid, JSON.stringify(rows), now, +(invited ?? false));
}

/** The page lets an account in that the log's rules name by its groups, before the log says what they give it. */
export async function noteOrgVisitor(db: D1Database, tid: string, account: string, groups: ReadonlyMap<string, Level>, invited: boolean, now: number): Promise<void> {
  if (groups.size) await writeRows(db, tid, [...groups].map(([group, level]): Row => [account, group, level, LEVEL.none, LEVEL.none]), now, invited).run();
}

/** Whom the page invited in person, among its members by a group (`accounts`: all of them). */
export async function noteInvited(db: D1Database, tid: string, accounts: readonly string[]): Promise<void> {
  if (accounts.length) await db.prepare('UPDATE page_org_members SET invited = 1 WHERE page_id = ? AND invited = 0 AND account_id IN (SELECT value FROM json_each(?))')
    .bind(tid, JSON.stringify(accounts)).run();
}

/** What an account holds with no group: by name, or as someone invited in person or on the page's team. */
const OTHERWISE = `MAX(m.without_groups, CASE WHEN m.invited = 1 OR EXISTS (SELECT 1 FROM tendrils t JOIN team_members tm ON tm.team_id = t.owner_team_id
  WHERE t.id = m.page_id AND tm.account_id = m.account_id AND (tm.expires_at IS NULL OR tm.expires_at > ?2)) THEN m.signed_in ELSE 0 END)`;

/**
 * The page's accounts with a membership that ended (`?1` the page, `?2` now): what each held by its
 * groups, and what it holds now. Reads only accounts with an ended row, by the index on `ends_at`.
 */
export const ENDED_MEMBERS = `SELECT m.account_id AS account_id, MAX(MAX(m.with_group, ${OTHERWISE})) AS held,
    MAX(CASE WHEN m.ends_at > ?2 THEN MAX(m.with_group, ${OTHERWISE}) ELSE ${OTHERWISE} END) AS holds
  FROM page_org_members m WHERE m.page_id = ?1 AND m.account_id IN (SELECT account_id FROM page_org_members WHERE page_id = ?1 AND ends_at <= ?2)
  GROUP BY m.account_id`;

/** What the host still serves an account one of whose memberships ended. */
export interface Standing { readonly held: Level; readonly holds: Level }

const WRITES: ReadonlySet<string> = new Set(['submitEntry', 'submitEntries', 'putContent', 'publishCheckpoint', 'publishExportedView', 'storeLockboxes']);
/** Whether `method` asks for something the account only had through a membership that ended. */
export function endedFor(standing: Standing | undefined, method: string): boolean {
  if (standing === undefined || standing.holds >= standing.held) return false;
  // Facts on the authority: an administrator through the group could name itself
  return method === 'submitAuthorityFact' || standing.holds < (WRITES.has(method) ? LEVEL.write : LEVEL.read);
}

export interface EndedMembership {
  readonly accountId: string;
  readonly group: string;
  readonly groupName: string;
  /** `left`: GitHub said so. `ran-out`: no sign-in confirmed the membership in time. */
  readonly reason: 'left' | 'ran-out';
  readonly since: number;
  /** Every group of the page the account is no longer in. */
  readonly groups: readonly string[];
  /** What the account held on the page, and what the host still serves it. */
  readonly held: Level;
  readonly holds: Level;
}

/** The page's ended memberships, one per account (the strongest group it lost), or the one of `account`. */
export async function endedMemberships(db: D1Database, tid: string, now: number, account: string | null = null): Promise<EndedMembership[]> {
  const { results } = await db.prepare(`SELECT m.account_id, m.group_id, m.ends_at, m.left_at, e.held, e.holds,
      (SELECT g.display_name FROM identity_groups g WHERE g.account_id = m.account_id AND g.group_id = m.group_id LIMIT 1) AS name
    FROM (${ENDED_MEMBERS}) e JOIN page_org_members m ON m.page_id = ?1 AND m.account_id = e.account_id AND m.ends_at <= ?2
    WHERE ?3 IS NULL OR m.account_id = ?3
    ORDER BY m.account_id, m.with_group DESC, m.left_at IS NULL, m.group_id`).bind(tid, now, account)
    .all<{ account_id: string; group_id: string; ends_at: number; left_at: number | null; held: Level; holds: Level; name: string | null }>();
  const out = new Map<string, EndedMembership>();
  for (const r of results) if (!out.has(r.account_id)) out.set(r.account_id, {
    groups: results.filter(other => other.account_id === r.account_id).map(other => other.group_id),
    accountId: r.account_id, group: r.group_id, groupName: r.name || r.group_id.slice(r.group_id.indexOf(':') + 1),
    reason: r.left_at === null ? 'ran-out' : 'left', since: r.left_at ?? r.ends_at, held: r.held, holds: r.holds,
  });
  return [...out.values()];
}

/** Whether the account lost its last way into the page with this membership. */
export const lostThePage = (m: EndedMembership | undefined): m is EndedMembership => m !== undefined && m.held > LEVEL.none && m.holds === LEVEL.none;
/** Whether an administrator should hear of it: everyone who left, and whoever lost something because the membership ran out. */
export const worthTelling = (m: EndedMembership): boolean => m.reason === 'left' || m.holds < m.held;

/** When the host stops serving the page to this account unless its membership is renewed; null: it is let in otherwise. */
export async function membershipEndsAt(db: D1Database, tid: string, account: string, now: number): Promise<number | null> {
  return db.prepare(`SELECT MAX(m.ends_at) AS ends FROM page_org_members m WHERE m.page_id = ?1 AND m.account_id = ?3
    GROUP BY m.account_id HAVING MAX(${OTHERWISE}) = 0`).bind(tid, now, account).first<number>('ends');
}

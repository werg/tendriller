/**
 * Trusted contacts for a Personal Home (docs/design/HOME_KEYRING.md "Trusted contacts").
 *
 * The host keeps three things, none of which decides a recovery:
 * - each helper account's guardian key (`guardian_keys`: the public halves its Home derives from a
 *   secret in its owner-only access group), set by that account's Home (`account/guardian-key`);
 * - invitations and acceptances (`home_guardians`): an owner invites by link (optionally bound to
 *   an email, team-invite style: zero email enumeration), the invitee accepts in its own Home;
 * - a contact's route to the Homes it guards (`account/guarding/<home>/log/<method>` on the
 *   contact's Home origin, `/home-guardian/*` in the guarded Home's object): the log's authority
 *   for its own session, and a `recovery_share` fact signed by its guardian key. The guarded Home's
 *   object answers only an accepted contact whose key the Home's log lists as a guardian now:
 *   the log, not this table, says who guards it, and Chronolog checks every share again.
 *
 * A new recovery request on a Personal Home's log leaves an account notice for each accepted
 * contact (`noteGuardianRequests`), so their Home shows it.
 */
import { decodeEntry, deviceSubjectOf, principalOfSubject, readEntry } from './log-authority';
import type { Env } from './env';
import { HttpError, isPlainObject, json, readJson } from './http';
import { newTendrilId, sha256Hex } from './ids';
import { isCanonicalPersonalHome } from './home-tendrils';
import { logWire, pageLogId, pageLogRegisters, servePageLogCall, type LogServiceMethod } from './log-service';
import { requireWritesOpen } from './service-state';
import { admitPageTraffic } from './traffic-budget';
import type { Tendril } from './tendril';
import { publicBase } from './urls';

const HEADERS = { 'Cache-Control': 'private, no-store' };
const SIGNING_KEY_RE = /^[0-9a-f]{3904}$/u;
const WRAP_KEY_RE = /^[0-9a-f]{2368}$/u;
const HOME_ID_RE = /^[a-z2-7]{12}$/u;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,189}\.[^\s@]{1,63}$/u;
/** At most this many invitations and contacts per Home (Chronolog names at most 16 guardians). */
export const MAX_HOME_GUARDIANS = 16;
const INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** The largest log call a contact sends a guarded Home (a `recovery_share` is a few KiB). */
const GUARDIAN_PROXY_MAX_BODY_BYTES = 64 * 1024;

/**
 * Log service methods a contact may call on a Home it guards: what a non-member's session needs to
 * read the log's authority and its public programs, and `submitEntries` (authority domain) for its
 * `recovery_share` alone. Private domains stay closed to it (a non-member's pull is refused by Chronolog).
 */
export const GUARDIAN_LOG_METHODS: readonly LogServiceMethod[] = [
  'info', 'genesisOf', 'boot', 'standing', 'pullAfter', 'newsSince', 'entriesNamed', 'getContent', 'submitEntries', 'selfAdmit',
];

const randomToken = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
};
const hexOf = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Array.from(value, b => b.toString(16).padStart(2, '0')).join('');
  return null;
};

/** Every verified email of an account (its own and its sign-in identities'), lowercased. */
async function accountEmails(env: Env, accountId: string): Promise<string[]> {
  const [own, linked] = await Promise.all([
    env.ACCOUNTS.prepare('SELECT lower(email) AS email FROM accounts WHERE id = ? AND email IS NOT NULL').bind(accountId).first<{ email: string }>(),
    env.ACCOUNTS.prepare(
      `SELECT DISTINCT lower(e.email) AS email FROM identity_emails e
       JOIN identities i ON i.provider = e.provider AND i.subject = e.subject WHERE i.account_id = ?`,
    ).bind(accountId).all<{ email: string }>().catch(() => ({ results: [] as { email: string }[] })),
  ]);
  return [...new Set([...(own ? [own.email] : []), ...(linked.results ?? []).map(r => r.email)])];
}

interface ContactRow {
  id: string; label: string; expected_email: string | null; guardian_account: string | null; created_at: number; expires_at: number;
  accepted_at: number | null; guardian_email: string | null; public_key: string | null; wrap_key: string | null;
}

/** The owner's invitations and contacts, the invitations addressed to `accountId`, the Homes it guards and its own key. */
async function overview(env: Env, accountId: string) {
  const now = Date.now();
  const emails = await accountEmails(env, accountId);
  const [contacts, incoming, guarding, key] = await Promise.all([
    env.ACCOUNTS.prepare(
      `SELECT g.id, g.label, g.expected_email, g.guardian_account, g.created_at, g.expires_at, g.accepted_at,
              a.email AS guardian_email, k.public_key, k.wrap_key
       FROM home_guardians g
       LEFT JOIN accounts a ON a.id = g.guardian_account
       LEFT JOIN guardian_keys k ON k.account_id = g.guardian_account
       WHERE g.owner_account = ? AND (g.guardian_account IS NOT NULL OR g.expires_at > ?)
       ORDER BY g.created_at ASC`,
    ).bind(accountId, now).all<ContactRow>(),
    emails.length ? env.ACCOUNTS.prepare(
      `SELECT g.id, g.label, g.created_at, g.expires_at, a.email AS owner_email
       FROM home_guardians g JOIN accounts a ON a.id = g.owner_account
       WHERE g.guardian_account IS NULL AND g.expires_at > ? AND g.owner_account <> ?
         AND g.expected_email IN (${emails.map(() => '?').join(', ')})
       ORDER BY g.created_at ASC LIMIT 32`,
    ).bind(now, accountId, ...emails).all<{ id: string; label: string; created_at: number; expires_at: number; owner_email: string | null }>()
      : Promise.resolve({ results: [] }),
    guardedHomes(env, accountId),
    env.ACCOUNTS.prepare('SELECT public_key FROM guardian_keys WHERE account_id = ?').bind(accountId).first<{ public_key: string }>(),
  ]);
  return {
    contacts: (contacts.results ?? []).map(c => ({
      id: c.id, label: c.label, email: c.guardian_email ?? c.expected_email, state: c.guardian_account ? 'accepted' : 'invited',
      createdAt: c.created_at, expiresAt: c.expires_at, acceptedAt: c.accepted_at,
      ...(c.guardian_account && c.public_key && c.wrap_key ? { publicKeyHex: c.public_key, wrapKeyHex: c.wrap_key } : {}),
    })),
    incoming: (incoming.results ?? []).map(i => ({ id: i.id, from: i.owner_email, label: i.label, createdAt: i.created_at, expiresAt: i.expires_at })),
    guarding,
    key: key ? { publicKeyHex: key.public_key } : null,
  };
}

/**
 * The Personal Homes `accountId` guards (accepted invitations), each with its log id (null if
 * unreachable), whether its log names this contact (`listed`) and how many recovery requests it
 * holds (`pending`), as its object reads them: a contact's Home opens only the logs with one.
 */
async function guardedHomes(env: Env, accountId: string) {
  const rows = await env.ACCOUNTS.prepare(
    `SELECT h.tendril_id AS home_id, a.email AS owner_email, g.accepted_at
     FROM home_guardians g
     JOIN home_tendrils h ON h.scope_kind = 'account' AND h.scope_id = g.owner_account
     JOIN accounts a ON a.id = g.owner_account
     WHERE g.guardian_account = ? AND g.accepted_at IS NOT NULL
     ORDER BY g.accepted_at ASC`,
  ).bind(accountId).all<{ home_id: string; owner_email: string | null; accepted_at: number }>();
  return Promise.all((rows.results ?? []).map(async r => {
    let info: { logId?: string | null; listed?: boolean; pending?: number } = {};
    try {
      const res = await env.TENDRIL.get(env.TENDRIL.idFromName(r.home_id)).fetch(new Request('https://tendril.internal/home-guardian/info', {
        method: 'POST', headers: { 'x-account-id': accountId }, signal: AbortSignal.timeout(3000),
      }));
      if (res.ok) info = await res.json() as typeof info;
    } catch { /* an unreachable Home is listed without its log */ }
    const logId = info.logId ?? null;
    return { homeId: r.home_id, owner: r.owner_email, acceptedAt: r.accepted_at, logId, ...(logId !== null ? { listed: info.listed === true, pending: info.pending ?? null } : {}) };
  }));
}

/** The accepted contact row of `guardian` on `owner`'s Home, if any, with the contact's guardian key (null before it has one). */
function acceptedContact(env: Env, owner: string, guardian: string) {
  return env.ACCOUNTS.prepare(`SELECT g.id, k.public_key AS key FROM home_guardians g LEFT JOIN guardian_keys k ON k.account_id = g.guardian_account
    WHERE g.owner_account = ? AND g.guardian_account = ? AND g.accepted_at IS NOT NULL`)
    .bind(owner, guardian).first<{ id: string; key: string | null }>();
}

/**
 * The trusted-contact routes of the account API on the owner's canonical Personal Home (the caller,
 * home-account-api.ts, checked the signed-in owner browser): `account/guardian-key`,
 * `account/guardians[/invite|remove|accept|decline|leave]`, `account/guarding/<home>/log/<method>`.
 * Returns null for any other path.
 */
export async function handleGuardianAccountRequest(t: Tendril, req: Request, sub: string, accountId: string): Promise<Response | null> {
  const env = t.env, m = req.method;
  if (sub === 'account/guardian-key') {
    if (m === 'GET') {
      const row = await env.ACCOUNTS.prepare('SELECT public_key, wrap_key FROM guardian_keys WHERE account_id = ?').bind(accountId).first<{ public_key: string; wrap_key: string }>();
      return json({ publicKeyHex: row?.public_key ?? null, wrapKeyHex: row?.wrap_key ?? null }, 200, HEADERS);
    }
    if (m !== 'PUT') throw new HttpError(405, 'method_not_allowed');
    const body = await readJson<{ publicKeyHex?: unknown; wrapKeyHex?: unknown }>(req, 16 * 1024);
    if (typeof body.publicKeyHex !== 'string' || !SIGNING_KEY_RE.test(body.publicKeyHex) || typeof body.wrapKeyHex !== 'string' || !WRAP_KEY_RE.test(body.wrapKeyHex)) {
      throw new HttpError(400, 'invalid_guardian_key', 'A guardian key is an ML-DSA-65 key (3904 hex) and an ML-KEM-768 key (2368 hex).');
    }
    await env.ACCOUNTS.prepare(
      `INSERT INTO guardian_keys (account_id, public_key, wrap_key, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(account_id) DO UPDATE SET public_key = excluded.public_key, wrap_key = excluded.wrap_key, updated_at = excluded.updated_at`,
    ).bind(accountId, body.publicKeyHex, body.wrapKeyHex, Date.now()).run();
    return json({ ok: true }, 200, HEADERS);
  }
  if (sub === 'account/guardians' && m === 'GET') return json(await overview(env, accountId), 200, HEADERS);
  if (sub.startsWith('account/guardians/') && m === 'POST') {
    const action = sub.slice('account/guardians/'.length);
    const body = await readJson<Record<string, unknown>>(req, 4096);
    if (!isPlainObject(body)) throw new HttpError(400, 'bad_request');
    const now = Date.now();
    if (action === 'invite') {
      const email = typeof body.email === 'string' && body.email.trim() ? body.email.trim().toLowerCase() : null;
      if (email !== null && (!EMAIL_RE.test(email) || email.length > 160)) throw new HttpError(400, 'invalid_email', 'Enter an email address, or leave it empty for a link anyone can accept.');
      if (email !== null && (await accountEmails(env, accountId)).includes(email)) throw new HttpError(400, 'guardian_self', 'Choose someone else: you cannot be your own trusted contact.');
      const label = typeof body.label === 'string' ? body.label.trim().slice(0, 64) : '';
      const token = randomToken();
      const id = newTendrilId();
      const inserted = await env.ACCOUNTS.prepare(
        `INSERT INTO home_guardians (id, owner_account, token_hash, expected_email, label, created_at, expires_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM home_guardians WHERE owner_account = ? AND (guardian_account IS NOT NULL OR expires_at > ?)) < ?
         RETURNING id`,
      ).bind(id, accountId, await sha256Hex(token), email, label, now, now + INVITE_TTL_MS, accountId, now, MAX_HOME_GUARDIANS).first();
      if (!inserted) throw new HttpError(409, 'guardian_limit', `A Home has at most ${MAX_HOME_GUARDIANS} trusted contacts and invitations. Remove one first.`);
      return json({
        contact: { id, label, email, state: 'invited', createdAt: now, expiresAt: now + INVITE_TTL_MS, acceptedAt: null },
        link: `${publicBase(env)}/home#guardian-invite=${token}`,
      }, 201, HEADERS);
    }
    if (action === 'remove') {
      if (typeof body.id !== 'string') throw new HttpError(400, 'bad_request', 'Name the contact (id).');
      const removed = await env.ACCOUNTS.prepare('DELETE FROM home_guardians WHERE id = ? AND owner_account = ? RETURNING id').bind(body.id, accountId).first();
      if (!removed) throw new HttpError(404, 'not_found', 'No such trusted contact.');
      return json({ removed: true }, 200, HEADERS);
    }
    if (action === 'accept' || action === 'decline') {
      const emails = await accountEmails(env, accountId);
      let row: { id: string; owner_account: string; expected_email: string | null } | null = null;
      if (typeof body.token === 'string' && /^[A-Za-z0-9_-]{16,96}$/u.test(body.token)) {
        row = await env.ACCOUNTS.prepare('SELECT id, owner_account, expected_email FROM home_guardians WHERE token_hash = ? AND guardian_account IS NULL AND expires_at > ?')
          .bind(await sha256Hex(body.token), now).first();
        if (row?.expected_email && !emails.includes(row.expected_email)) {
          throw new HttpError(403, 'wrong_invite_email', `This invitation is for ${row.expected_email}. Sign in with that email address to accept it.`);
        }
      } else if (typeof body.id === 'string') {
        row = emails.length ? await env.ACCOUNTS.prepare(
          `SELECT id, owner_account, expected_email FROM home_guardians WHERE id = ? AND guardian_account IS NULL AND expires_at > ?
             AND expected_email IN (${emails.map(() => '?').join(', ')})`,
        ).bind(body.id, now, ...emails).first() : null;
      }
      if (!row) throw new HttpError(410, 'invite_unavailable', 'This invitation has expired, was withdrawn, or was already answered.');
      if (row.owner_account === accountId) throw new HttpError(400, 'guardian_self', 'This is your own invitation: send it to the person you trust.');
      if (action === 'decline') {
        await env.ACCOUNTS.prepare('DELETE FROM home_guardians WHERE id = ? AND guardian_account IS NULL').bind(row.id).run();
        return json({ declined: true }, 200, HEADERS);
      }
      const key = await env.ACCOUNTS.prepare('SELECT 1 AS ok FROM guardian_keys WHERE account_id = ?').bind(accountId).first();
      if (!key) throw new HttpError(409, 'guardian_key_required', 'Open your Home on a device that holds its keys first, so it can make your trusted-contact key.');
      if (await acceptedContact(env, row.owner_account, accountId)) {
        await env.ACCOUNTS.prepare('DELETE FROM home_guardians WHERE id = ? AND guardian_account IS NULL').bind(row.id).run();
        return json({ accepted: true, already: true }, 200, HEADERS);
      }
      const accepted = await env.ACCOUNTS.prepare('UPDATE home_guardians SET guardian_account = ?, accepted_at = ? WHERE id = ? AND guardian_account IS NULL RETURNING id')
        .bind(accountId, now, row.id).first();
      if (!accepted) throw new HttpError(410, 'invite_unavailable', 'This invitation was already answered.');
      return json({ accepted: true }, 200, HEADERS);
    }
    if (action === 'leave') {
      if (typeof body.homeId !== 'string' || !HOME_ID_RE.test(body.homeId)) throw new HttpError(400, 'bad_request', 'Name the Home (homeId).');
      const left = await env.ACCOUNTS.prepare(
        `DELETE FROM home_guardians WHERE guardian_account = ? AND owner_account =
           (SELECT scope_id FROM home_tendrils WHERE scope_kind = 'account' AND tendril_id = ?) RETURNING id`,
      ).bind(accountId, body.homeId).first();
      if (!left) throw new HttpError(404, 'not_found', 'You are not a trusted contact of that Home.');
      return json({ left: true }, 200, HEADERS);
    }
    throw new HttpError(404, 'not_found');
  }
  const proxy = /^account\/guarding\/([a-z2-7]{12})\/log\/([a-zA-Z]{1,40})$/u.exec(sub);
  if (proxy) {
    const isGet = m === 'GET' && (proxy[2] === 'getContent' || proxy[2] === 'pullAfter');
    if (!isGet && m !== 'POST') throw new HttpError(405, 'method_not_allowed');
    const owner = await env.ACCOUNTS.prepare("SELECT scope_id FROM home_tendrils WHERE scope_kind = 'account' AND tendril_id = ?").bind(proxy[1]).first<string>('scope_id');
    if (!owner || !(await acceptedContact(env, owner, accountId))) throw new HttpError(403, 'guardian_not_contact', 'You are not a trusted contact of that Home.');
    const body = isGet ? undefined : await req.arrayBuffer();
    if (body && body.byteLength > GUARDIAN_PROXY_MAX_BODY_BYTES) throw new HttpError(413, 'too_large', 'Request too large');
    const reqUrl = new URL(req.url);
    const res = await env.TENDRIL.get(env.TENDRIL.idFromName(proxy[1]!)).fetch(new Request(`https://tendril.internal/home-guardian/log/${proxy[2]}${reqUrl.search}`, {
      method: m,
      headers: {
        ...(!isGet ? { 'Content-Type': req.headers.get('Content-Type') ?? 'application/json' } : {}),
        'x-account-id': accountId,
        ...(req.headers.get('accept') ? { Accept: req.headers.get('accept')! } : {}),
      },
      ...(body ? { body } : {}),
    }));
    return new Response(res.body, { status: res.status, headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/json', ...HEADERS } });
  }
  return null;
}

/**
 * In a guarded Personal Home's object (`/home-guardian/<sub>`, reached only from a contact's own
 * Home through `account/guarding/*`): `info` (the log id) for an accepted contact, and the
 * contact's log calls (`log/<method>`, `GUARDIAN_LOG_METHODS`) while this Home's log lists its
 * guardian key. A submitted fact must be signed by that key and assert only `recovery_share`.
 */
export async function handleGuardianInternal(t: Tendril, req: Request, url: URL): Promise<Response> {
  if (req.method !== 'POST' && req.method !== 'GET') throw new HttpError(405, 'method_not_allowed');
  const guardian = req.headers.get('x-account-id') ?? '';
  const owner = t.db.get<string | null>('owner_account', null);
  const contact = owner && guardian && await isCanonicalPersonalHome(t.env, owner, t.tid) ? await acceptedContact(t.env, owner, guardian) : null;
  if (!contact) throw new HttpError(403, 'guardian_not_contact', 'Not a trusted contact of this Home.');
  const logId = pageLogId(t);
  const sub = url.pathname.slice('/home-guardian/'.length);
  // The log decides who guards it: the contact's key must be one of its guardians now
  const key = contact.key;
  if (sub === 'info') {
    if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
    const regs = logId === null ? null : await pageLogRegisters(t);
    const listed = !!key && !!regs?.guardians?.guardians.some(g => g.principalHex === principalOfSubject(deviceSubjectOf(key)));
    return json({ logId, listed, pending: listed ? regs?.recoveryRequests?.size ?? 0 : 0 }, 200, HEADERS);
  }
  if (!sub.startsWith('log/')) throw new HttpError(404, 'not_found');
  const method = sub.slice('log/'.length) as LogServiceMethod;
  if (!GUARDIAN_LOG_METHODS.includes(method)) return logWire.response(404, { error: `LOG_METHOD_UNKNOWN: ${method}` });
  if (method === 'getContent' && req.method !== 'GET') return logWire.response(405, { error: 'LOG_METHOD_NOT_ALLOWED: getContent uses GET' });
  if (req.method === 'GET' && method !== 'getContent' && method !== 'pullAfter') return logWire.response(405, { error: 'LOG_METHOD_NOT_ALLOWED: use POST' });
  if (logId === null) return logWire.response(404, { error: 'LOG_NOT_FOUND: this Home has no log yet' });
  const regs = await pageLogRegisters(t);
  const keyId = key ? principalOfSubject(deviceSubjectOf(key)) : null;
  if (!keyId || !regs?.guardians?.guardians.some(g => g.principalHex === keyId)) {
    throw new HttpError(403, 'guardian_not_listed', "This Home's log does not name you as a trusted contact.");
  }
  let args: unknown;
  if (req.method === 'GET' && method === 'getContent') {
    args = logWire.decodeCompactContentQuery(url);
    if (args === null) return logWire.response(400, { error: 'LOG_WIRE_MALFORMED: GET getContent requires compact query parameters l and h' });
  } else if (req.method === 'GET' && method === 'pullAfter') {
    const raw = url.searchParams.get('a');
    if (raw === null || raw.length > 4096) return logWire.response(400, { error: 'LOG_WIRE_MALFORMED: a GET pull carries its arguments in a' });
    try { args = logWire.decode(raw); } catch { return logWire.response(400, { error: 'LOG_WIRE_MALFORMED: the query is not wire JSON' }); }
  } else {
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (bytes.byteLength > GUARDIAN_PROXY_MAX_BODY_BYTES) return logWire.response(413, { error: 'LOG_BODY_TOO_LARGE' });
    try { args = bytes.byteLength === 0 ? [] : logWire.decodeValue(bytes); } catch { return logWire.response(400, { error: 'LOG_WIRE_MALFORMED: the body cannot be read' }); }
  }
  if (!Array.isArray(args)) return logWire.response(400, { error: 'LOG_WIRE_MALFORMED: the body must be an argument list' });
  const target = method === 'boot' ? (args[0] as { logId?: unknown } | null)?.logId : args[0];
  if (method !== 'info' && target !== logId) return logWire.response(403, { error: "FORBIDDEN: a trusted contact reaches only this Home's log" });
  if (method === 'submitEntries' || method === 'selfAdmit') {
    const items = method === 'selfAdmit'
      ? (args[1] && typeof args[1] === 'object' ? [args[1] as { entry?: unknown }] : null)
      : (() => {
          const params = args[1] as { domain?: unknown; items?: readonly { entry?: unknown }[] } | null;
          return params?.domain === 'authority' && Array.isArray(params.items) ? params.items : null;
        })();
    if (!items || items.length === 0) {
      return logWire.response(403, { error: 'FORBIDDEN: a trusted contact submits only its own recovery_share' });
    }
    for (const item of items) {
      if (!(item?.entry instanceof Uint8Array)) {
        return logWire.response(403, { error: 'FORBIDDEN: a trusted contact submits only its own recovery_share' });
      }
      let parsed;
      try { parsed = readEntry(decodeEntry(item.entry)); } catch {
        return logWire.response(403, { error: 'FORBIDDEN: a trusted contact submits only its own recovery_share' });
      }
      if (parsed.by !== keyId || parsed.says.length === 0 || parsed.says.some(s => s.relation !== 'recovery_share' && s.relation !== 'recovery_number')) {
        return logWire.response(403, { error: 'FORBIDDEN: a trusted contact submits only its own recovery_share or recovery_number' });
      }
    }
    await requireWritesOpen(t.env);
  }
  await admitPageTraffic(t.env, t.tid, null);
  return servePageLogCall(t, method, args, GUARDIAN_LOG_METHODS, req.headers.get('accept'));
}

/**
 * An authority change on a Personal Home's log: each new recovery request leaves a notice
 * for the Home's accepted contacts ("<owner> asks for your help getting back into their Home"),
 * which their Homes show. Best effort, after the change.
 */
export function noteGuardianRequests(t: Tendril, before: { readonly recoveryRequests?: ReadonlyMap<string, unknown> }, after: { readonly recoveryRequests?: ReadonlyMap<string, unknown> }): void {
  const fresh = [...(after.recoveryRequests?.keys() ?? [])].filter(device => !before.recoveryRequests?.has(device));
  if (fresh.length === 0 || !t.env.ACCOUNTS) return;
  const owner = t.db.get<string | null>('owner_account', null);
  if (!owner) return;
  t.ctx.waitUntil((async () => {
    if (!(await isCanonicalPersonalHome(t.env, owner, t.tid))) return;
    const [contacts, email] = await Promise.all([
      t.env.ACCOUNTS.prepare('SELECT guardian_account FROM home_guardians WHERE owner_account = ? AND accepted_at IS NOT NULL').bind(owner).all<{ guardian_account: string }>(),
      t.env.ACCOUNTS.prepare('SELECT email FROM accounts WHERE id = ?').bind(owner).first<string | null>('email'),
    ]);
    const now = Date.now();
    const reason = `${email ?? 'Someone you help'} asks for your help getting back into their Home. Compare the code with them before you approve.`;
    const rows = contacts.results ?? [];
    if (rows.length === 0) return;
    await t.env.ACCOUNTS.batch(rows.map(r => t.env.ACCOUNTS.prepare(
      "INSERT INTO account_notices (id, account_id, kind, tendril_id, reason, created_at) VALUES (?, ?, 'guardian_request', ?, ?, ?)",
    ).bind(crypto.randomUUID(), r.guardian_account, t.tid, reason, now)));
  })().catch(() => {}));
}

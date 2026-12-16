import type { Env } from './env';
import { readBody } from './http';
import { requireWritesOpen } from './service-state';

export type Intent = { action: string; slug: string; fields: Record<string, string> };
export const repeatable = (action: string) => action === 'mount' || action === 'unmount';
export const managePath = '/review-agent/permissions';
export const escape = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function describeFields(intent: Intent) {
  return Object.entries(intent.fields)
    .map(([k, v]) => '<p>' + escape(k) + ' <bdi>' + escape(JSON.stringify(v)) + '</bdi></p>')
    .join('');
}

// Revoking the agent, deleting/recreating a team, suspension and losing ownership
// must all stop reuse. No email, display name or slug alone conveys authority.
const owned = `FROM teams t JOIN team_members m ON m.team_id=t.id
  JOIN accounts c ON c.id=m.account_id JOIN agents a ON a.account_id=c.id
  WHERE a.id=? AND c.id=? AND t.slug=? AND m.role='owner'
  AND c.suspended_at IS NULL AND c.deleting_at IS NULL AND a.revoked_at IS NULL
  AND (m.expires_at IS NULL OR m.expires_at>?)`;

export async function ownedTeam(env: Env, agent: string, account: string, intent: Intent) {
  if (!repeatable(intent.action)) return null;
  return env.ACCOUNTS.prepare('SELECT t.id ' + owned)
    .bind(agent, account, intent.slug, Date.now())
    .first<string>('id');
}

export async function remember(env: Env, id: string, agent: string, account: string, team: string, intent: Intent) {
  if (!repeatable(intent.action)) return false;
  const now = Date.now();
  const result = await env.ACCOUNTS.prepare(
    `INSERT INTO agent_team_permissions(id,agent_id,account_id,team_id,intent,expires)
    SELECT ?,a.id,c.id,t.id,?,? ${owned} AND t.id=?
    ON CONFLICT(agent_id,account_id,team_id,intent) DO UPDATE SET expires=excluded.expires,id=excluded.id`,
  )
    .bind(id, JSON.stringify(intent), now + 7 * 86400000, agent, account, intent.slug, now, team)
    .run();
  return result.meta.changes === 1;
}

const allowed = `SELECT p.id,p.expires,p.team_id FROM agent_team_permissions p
    WHERE (? IS NULL OR p.id=?) AND p.agent_id=? AND p.account_id=? AND p.intent=? AND p.expires>?
    AND p.team_id IN (SELECT t.id ${owned})
    AND (? IS NULL OR EXISTS (SELECT 1 FROM tendrils WHERE id=? AND (owner_team_id=p.team_id OR owner_account=p.account_id)))`;
function bindings(grant: string | null, agent: string, account: string, intent: Intent, now: number) {
  const { tendrilId } = intent.fields;
  return [
    grant,
    grant,
    agent,
    account,
    JSON.stringify(intent),
    now,
    agent,
    account,
    intent.slug,
    now,
    tendrilId ?? null,
    tendrilId ?? null,
  ];
}
export async function permission(env: Env, agent: string, account: string, intent: Intent) {
  if (!repeatable(intent.action)) return null;
  const now = Date.now();
  return env.ACCOUNTS.prepare(allowed)
    .bind(...bindings(null, agent, account, intent, now))
    .first<{ id: string; expires: number; team_id: string }>();
}

// A repeat is a single database transaction. Revalidate at the write, including
// page ownership. No approval or receipt can survive a failed route write.
export async function runPermitted(
  env: Env,
  id: string,
  agent: string,
  account: string,
  intent: Intent,
  grant: string,
) {
  if (!repeatable(intent.action)) return false;
  const db = env.ACCOUNTS,
    now = Date.now(),
    { path, tendrilId, kind } = intent.fields;
  const values = bindings(grant, agent, account, intent, now);
  const write =
    intent.action === 'mount'
      ? db
          .prepare(
            `INSERT INTO team_routes(team_id,path,tendril_id,kind,created_at,updated_at)
      SELECT team_id,?,?,?,?,? FROM (${allowed}) WHERE true
      ON CONFLICT(team_id,path) DO UPDATE SET tendril_id=excluded.tendril_id,kind=excluded.kind,updated_at=excluded.updated_at`,
          )
          .bind(path, tendrilId, kind ?? 'page', now, now, ...values)
      : db
          .prepare(`DELETE FROM team_routes WHERE path=? AND team_id IN (SELECT team_id FROM (${allowed}))`)
          .bind(path, ...values);
  const [, receipt] = await db.batch([
    write,
    db
      .prepare(
        `INSERT INTO agent_requests(id,agent_id,account_id,intent,expires,state,receipt)
    SELECT ?,?,?,?,?,'completed',? WHERE EXISTS (${allowed})`,
      )
      .bind(
        id,
        agent,
        account,
        JSON.stringify(intent),
        now,
        JSON.stringify({ slug: intent.slug, permission: grant }),
        ...values,
      ),
    db.prepare('DELETE FROM agent_requests WHERE expires < ?').bind(now - 86400000),
  ]);
  return receipt.meta.changes === 1;
}

export async function managePermissions(
  env: Env,
  req: Request,
  account: string,
  page: (body: string, status?: number) => Response,
) {
  const db = env.ACCOUNTS;
  if (req.method === 'POST') {
    if (req.headers.get('Origin') !== new URL(req.url).origin) return page('Use the permissions form.', 403);
    const match = /^revoke=([a-f0-9-]{36})$/.exec(new TextDecoder().decode(await readBody(req, 80)));
    if (!match) return page('Choose a permission.', 400);
    await requireWritesOpen(env);
    await db.prepare('DELETE FROM agent_team_permissions WHERE id=? AND account_id=?').bind(match[1], account).run();
    return new Response(null, { status: 303, headers: { Location: managePath } });
  }
  const rows = await db
    .prepare(
      `SELECT p.id,p.intent,p.expires,a.handle,a.id AS agent FROM agent_team_permissions p
    JOIN agents a ON p.agent_id=a.id AND p.account_id=a.account_id
    WHERE p.account_id=? AND p.expires>? AND a.revoked_at IS NULL ORDER BY p.expires`,
    )
    .bind(account, Date.now())
    .all<{ id: string; intent: string; expires: number; handle: string; agent: string }>();
  return page(
    '<h2>Repeat permissions</h2>' +
      (rows.results
        .map((row) => {
          const intent: Intent = JSON.parse(row.intent);
          return `<section><p>@${escape(row.handle)} <code>${escape(row.agent)}</code> can ${escape(intent.action)} on @${escape(intent.slug)} until ${new Date(row.expires).toUTCString()}</p>${describeFields(intent)}
    <form method="post"><button name="revoke" value="${row.id}">Revoke</button></form></section>`;
        })
        .join('') || '<p>No repeat permissions.</p>'),
  );
}

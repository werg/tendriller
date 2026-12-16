import { missingIdentity } from './accounts/required-identity';
import type { Env } from './env';
import type { GrantedAgent } from './agents';
import { serviceSession } from './accounts/auth';
import { servicePage } from './accounts/ui';
import { renderAuthControls } from './accounts/local-auth';
import { HttpError, isPlainObject, json, readBody, readJson, toErrorResponse } from './http';
import { requireWritesOpen } from './service-state';
import { dispatchTeamsAction, validateTeamSlug, normalizeRoutePath } from './teams';
import { publicBase } from './urls';
import { TENDRIL_ID_RE } from './ids';

import {
  type Intent,
  describeFields,
  escape,
  managePath,
  managePermissions,
  ownedTeam,
  permission,
  remember,
  repeatable,
  runPermitted,
} from './agent-team-permissions';

const ttl = 15 * 60_000;
const headers = { 'Cache-Control': 'no-store' };
const bad = () => new HttpError(400, 'invalid_request', 'Choose a supported team action and its exact arguments.');
type Row = {
  id: string;
  handle: string;
  agent_id: string;
  expires: number;
  state: string;
  intent: string;
  receipt: string | null;
};

// This is the entire delegation surface. Never accept a URL, method or opaque request body.
const fieldsByAction = new Map([
  ['create', ['name', 'description']],
  ['setup-releases', []],
  ['invite', ['role', 'email', 'label']],
  ['mount', ['path', 'tendrilId', 'kind']],
  ['unmount', ['path']],
  ['transfer', ['pageId', 'path', 'kind']],
]);
function parse(input: unknown): Intent {
  if (!isPlainObject(input) || typeof input.action !== 'string') throw bad();
  const action = input.action,
    allowed = fieldsByAction.get(action);
  if (!allowed) throw bad();
  const fields: Record<string, string> = {};
  for (const k of Object.keys(input).sort()) {
    const v = input[k];
    if (k === 'action' || k === 'slug') continue;
    if (!allowed.includes(k) || typeof v !== 'string' || /[\p{Cc}\p{Cf}]/u.test(v)) throw bad();
    if (
      !v.trim() ||
      v !== v.trim() ||
      v.length > (k === 'email' ? 160 : k === 'description' ? 280 : k === 'path' ? 256 : 80)
    )
      throw bad();
    fields[k] = v;
  }
  if (action === 'invite' && !['owner', 'member', 'billing', 'admin'].includes(fields.role ?? '')) throw bad();
  if (fields.kind !== undefined && !['page', 'template'].includes(fields.kind)) throw bad();
  if ((action === 'mount' || action === 'unmount') && !fields.path?.trim()) throw bad();
  if (action === 'mount' && !TENDRIL_ID_RE.test(fields.tendrilId ?? '')) throw bad();
  if (action === 'transfer' && !TENDRIL_ID_RE.test(fields.pageId ?? '')) throw bad();
  if (repeatable(action)) fields.path = normalizeRoutePath(fields.path);
  return { action, slug: validateTeamSlug(input.slug), fields };
}

const select = `SELECT r.*, a.handle FROM agent_requests r JOIN agents a ON a.id=r.agent_id
  AND a.account_id=r.account_id AND a.revoked_at IS NULL JOIN accounts c ON c.id=r.account_id
  AND c.suspended_at IS NULL AND c.deleting_at IS NULL WHERE r.account_id=? AND r.id=?`;
export async function agentRequest(env: Env, req: Request, url: URL, agent: Pick<GrantedAgent, 'account_id' | 'id'>) {
  if (req.method === 'GET' && url.pathname === '/api/agent/requests') {
    return json(
      {
        mode: 'owner_review',
        linked: !!agent.account_id,
        expiresInSeconds: ttl / 1000,
        actions: Array.from(fieldsByAction, ([action, fields]) => ({
          action,
          fields,
          description: descriptions[action],
          repeatable: repeatable(action),
        })),
      },
      200,
      headers,
    );
  }
  if (!agent.account_id)
    throw new HttpError(403, 'claim_required', 'Link this agent to your account before requesting owner review.');
  const db = env.ACCOUNTS;
  const now = Date.now();
  let id = url.pathname.slice('/api/agent/requests/'.length);
  const checking = url.pathname === '/api/agent/requests/check';
  if (req.method === 'POST' && (checking || url.pathname === '/api/agent/requests')) {
    const parsed = parse(await readJson(req, 4096));
    const intent = JSON.stringify(parsed);
    const required = checking && await missingIdentity(env, agent.account_id, parsed.action);
    if (required)
      return json(
        {
          ...parsed,
          mode: 'blocked',
          reason: 'release_owner_required',
          next: `Send the owner the setup review link to link ${required.label} and then approve.`,
        },
        200,
        headers,
      );
    const grant = await permission(env, agent.id, agent.account_id, parsed);
    if (checking)
      return json(
        {
          ...parsed,
          mode: grant ? 'permitted' : 'owner_review',
          ...(grant && { expires: grant.expires, permission: grant.id }),
          repeatable: repeatable(parsed.action),
          managementUrl: publicBase(env) + managePath,
        },
        200,
        headers,
      );
    if (url.search) throw bad();
    await requireWritesOpen(env);
    if (grant) {
      const requestId = crypto.randomUUID();
      if (!(await runPermitted(env, requestId, agent.id, agent.account_id, parsed, grant.id)))
        throw new HttpError(409, 'permission_changed', 'Check permission again before retrying.');
      return json(
        { id: requestId, state: 'completed', ...parsed, result: { slug: parsed.slug, permission: grant.id } },
        200,
        headers,
      );
    }
    if (env.CREATE_RATE && !(await env.CREATE_RATE.limit({ key: 'review:' + agent.account_id })).success)
      throw new HttpError(429, 'rate_limited', 'Too many requests for owner review.');
    id = crypto.randomUUID();
    await db.batch([
      db.prepare('DELETE FROM agent_team_permissions WHERE expires <= ?').bind(now),
      db.prepare('DELETE FROM agent_requests WHERE expires < ?').bind(now - 86400000),
      db
        .prepare(
          `INSERT INTO agent_requests(id,agent_id,account_id,intent,expires)
        SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM agent_requests WHERE agent_id=? AND state='pending' AND expires>?) < 10
        AND NOT EXISTS (SELECT 1 FROM agent_requests WHERE agent_id=? AND state='pending' AND expires>? AND intent=?)`,
        )
        .bind(id, agent.id, agent.account_id, intent, now + ttl, agent.id, now, agent.id, now, intent),
    ]);
    const pending = await db
      .prepare(
        "SELECT id FROM agent_requests WHERE agent_id=? AND account_id=? AND state='pending' AND expires>? AND intent=?",
      )
      .bind(agent.id, agent.account_id, now, intent)
      .first<{ id: string }>();
    if (!pending) throw new HttpError(429, 'too_many_requests', 'Finish outstanding owner reviews first.');
    id = pending.id;
  } else if (req.method !== 'GET' || !id) throw new HttpError(405, 'method_not_allowed');
  const row = await db
    .prepare(select + ' AND r.agent_id=?')
    .bind(agent.account_id, id, agent.id)
    .first<Row>();
  if (!row) throw new HttpError(404, 'not_found');
  const state =
    row.expires > now
      ? row.state
      : row.state === 'pending'
        ? 'expired'
        : row.state === 'running'
          ? 'unknown'
          : row.state;
  return json(
    {
      id,
      state,
      expires: row.expires,
      ...JSON.parse(row.intent),
      ...(state === 'pending' && { reviewUrl: publicBase(env) + '/review-agent/' + id }),
      ...(row.receipt && { result: JSON.parse(row.receipt) }),
    },
    state === 'pending' ? 202 : 200,
    headers,
  );
}

const descriptions: Record<string, string> = {
  create: 'Create a team and its Team Home',
  'setup-releases':
    'Create the team if needed and start automated releases for werg/tendriller, werg/chronolog and werg/chronolog-os after their protected main checks pass. Tendriller manages recovery. Share public release settings with this agent. Existing paused channels stay paused.',
  invite: 'Create an invitation with the role below. Only you will see the invitation link.',
  mount: 'Publish a team directory route to this page',
  unmount: 'Remove the current team directory route at this path',
  transfer: 'Transfer ownership of this page to the team',
};

async function execute(env: Env, account: string, { action, slug, fields }: Intent) {
  const team = 'teams/' + slug;
  async function call(path: string, method: string, data?: unknown) {
    const response = await dispatchTeamsAction(
      env,
      new Request(publicBase(env) + '/api/' + path, {
        method,
        headers: { Origin: publicBase(env), 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      }),
      path,
      account,
    );
    if (!response.ok)
      throw new HttpError(response.status, 'team_action_failed', 'Check the team settings before retrying.');
    return response.json<Record<string, unknown>>();
  }
  let invitation: string | undefined;
  let receipt: unknown = { slug };
  switch (action) {
    case 'create':
      await call('teams', 'POST', { slug, ...fields });
      break;
    case 'invite': {
      const result = await call(team + '/invites', 'POST', fields);
      invitation = (result.invite as { invite_url: string }).invite_url;
      break;
    }
    case 'mount':
      await call(team + '/routes', 'POST', fields);
      break;
    case 'unmount':
      await call(team + '/routes/' + encodeURIComponent(fields.path!), 'DELETE');
      break;
    case 'transfer':
      await call(team + '/transfer', 'POST', fields);
      break;
    case 'setup-releases': {
      if (await missingIdentity(env, account, action))
        throw new HttpError(403, 'release_owner_required', 'Connect the repository owner’s GitHub account first.');
      if (!(await env.ACCOUNTS.prepare('SELECT id FROM teams WHERE slug=?').bind(slug).first()))
        await call('teams', 'POST', { slug });
      const path = team + '/releases';
      let status = await call(path, 'GET');
      if (!status.pins && !status.recoverable) status = await call(path, 'POST', { action: 'enable' });
      if (!status.enabled || !status.pins || status.policyChanged)
        throw new HttpError(409, 'review_settings', 'Review the existing release policy in Team Home.');
      receipt = { base: status.base, pins: status.pins };
      break;
    }
    default:
      throw bad();
  }
  return { receipt, invitation };
}

export async function reviewRequest(env: Env, req: Request, url: URL): Promise<Response> {
  const page = (body: string, status = 200) =>
    servicePage(
      'Review agent request',
      '<section class="card"><h1>Review agent request</h1>' + body + '</section>',
      '',
      status,
    );
  if (
    url.origin !== publicBase(env) ||
    (url.pathname !== managePath && !/^\/review-agent\/[a-f0-9-]{36}$/.test(url.pathname))
  )
    return page('Request unavailable.', 404);
  if (!['GET', 'POST'].includes(req.method)) return page('Use the review form.', 405);
  const session = await serviceSession(req, env);
  if (!session)
    return page(
      '<p>Sign in as the agent owner to review this request.</p>' +
        renderAuthControls(env, url.pathname, { compact: true }),
      401,
    );
  if (url.pathname === managePath) return managePermissions(env, req, session.accountId, page);
  const db = env.ACCOUNTS;
  const row = await db.prepare(select).bind(session.accountId, url.pathname.split('/')[2]).first<Row>();
  if (!row) return page('Request unavailable for this account.', 404);
  if (row.state !== 'pending') return page('Request status is ' + escape(row.state) + '.');
  if (row.expires <= Date.now()) return page('Request expired. Ask the agent for a new link.', 410);
  const intent: Intent = JSON.parse(row.intent);
  const team = await ownedTeam(env, row.agent_id, session.accountId, intent);
  const required = await missingIdentity(env, session.accountId, intent.action);
  const link = required && '/auth/link/' + required.provider + '?return_to=' + encodeURIComponent(url.pathname);
  if (req.method === 'GET')
    return page(`<p>Agent @${escape(row.handle)} <code>${escape(row.agent_id)}</code> requests one action for <strong>@${escape(intent.slug)}</strong>.</p>
    <p>${escape(descriptions[intent.action]!)}</p>
    ${describeFields(intent)}
    ${intent.action === 'invite' && !intent.fields.email ? '<p>Anyone with the invitation link can accept it.</p>' : ''}
    <p>Request expires ${new Date(row.expires).toUTCString()}.</p>
    ${required ? `<p>Only ${required.label} can authorize releases for these repositories. Stay signed in to this Tendriller account. Linking adds a sign-in method and returns you here for a separate decision.</p>
    <a class="button" href="${link}">Link ${required.label}</a>` : ''}
    <form method="post" class="actions">${required ? '' : '<button name="decision" value="approve">Approve once</button>'}<button name="decision" value="deny">Decline</button></form>
    ${
      team
        ? `<p>You can also allow this same agent to repeat this exact action on this team and path for 7 days. This can replace or remove a later route at the same path. <a href="${managePath}">Review or revoke permissions</a></p>
    <form method="post"><button name="decision" value="week-${team}">Approve and allow repeats for 7 days</button></form>`
        : ''
    }`);
  if (req.headers.get('Origin') !== url.origin) return page('Use the review form.', 403);
  const decision = new TextDecoder().decode(await readBody(req, 64));
  const repeat = team && decision === 'decision=week-' + team;
  if (!repeat && decision !== 'decision=approve' && decision !== 'decision=deny')
    return page('Choose a decision.', 400);
  await requireWritesOpen(env);
  const deny = decision === 'decision=deny';
  if (required && !deny) return page('Link ' + required.label + ' before approving. The request is still pending.', 403);
  const claimed = await db
    .prepare(
      `UPDATE agent_requests SET state=? WHERE id=? AND state='pending' AND expires>?
    AND id IN (SELECT id FROM (${select})) RETURNING id`,
    )
    .bind(deny ? 'declined' : 'running', row.id, Date.now(), session.accountId, row.id)
    .first();
  if (!claimed) return page('Request no longer available.', 409);
  if (deny) return page('Declined. No changes were made.');
  try {
    const { receipt, invitation } = await execute(env, session.accountId, intent);
    const saved = repeat && team && (await remember(env, row.id, row.agent_id, session.accountId, team, intent));
    await db
      .prepare("UPDATE agent_requests SET state='completed',receipt=? WHERE id=?")
      .bind(JSON.stringify(receipt), row.id)
      .run();
    return page(
      '<p>Completed. Your agent can check the result.</p>' +
        (saved
          ? '<p>Allowed for 7 days. <a href="' + managePath + '">Review or revoke permissions</a></p>'
          : repeat
            ? '<p>Repeat permission was not saved.</p>'
            : '') +
        (invitation ? '<p>Copy your invitation link</p><code>' + escape(invitation) + '</code>' : ''),
    );
  } catch (error) {
    const response = toErrorResponse(error);
    const result = await response.json<{ error: { code: string; message?: string } }>();
    await db
      .prepare("UPDATE agent_requests SET state='failed',receipt=? WHERE id=?")
      .bind(JSON.stringify({ code: result.error.code }), row.id)
      .run();
    return page(
      '<p>' +
        escape(result.error.message || result.error.code) +
        '</p><p>Check team settings before requesting another attempt.</p>',
      response.status,
    );
  }
}

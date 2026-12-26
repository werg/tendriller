/**
 * An agent asks for access and a person approves it.
 *
 * The agent posts its public keys and what it wants (a page, or the account's page list), and gets a
 * private secret, a short code and an approval link. The signed-in owner opens the link, checks the
 * code and chooses what to allow. Approval turns the secret into a one-time join code that only the
 * requesting keys can redeem (`joinAgent`); an agent already on the account gets its grants at once.
 *
 * The request endpoint answers the same whether or not the page or the account exists.
 */
import { scopesForAgentRole, type AgentGrantRole } from './access';
import { authenticateAgentRequest, setAgentGrant, agentToken, validPublicKey, validWrapKey } from './agents';
import { serviceSession } from './accounts/auth';
import { authFormAction, renderAuthControls } from './accounts/local-auth';
import { servicePage } from './accounts/ui';
import { AGENT_HANDLE_RE, validAgentBio, validAgentHandle } from './agent-grants';
import { lookupActiveCustomDomain } from './custom-domains';
import type { Env } from './env';
import { HttpError, isPlainObject, json, readBody, readJson } from './http';
import { randomB32, sha256Hex, TENDRIL_ID_RE } from './ids';
import { DAY } from './limits';
import { listAccountPages } from './page-lifecycle';
import { requireWritesOpen } from './service-state';
import { lookupSubdomainLabel } from './subdomains';
import { parsePageHostLabel, publicBase } from './urls';

/** How long a request waits for its person, who may see the link hours later. */
export const ACCESS_REQUEST_TTL = DAY;
/** How long the agent may take to pick up an approval. Only its own keys can. */
const APPROVED_TTL = DAY;
const MAX_PAGES = 50;
const PICKER_PAGES = 100;
const SECRET_RE = /^tj_[a-z2-7]{26}$/;
const REQUEST_PATH = /^\/connect\/([a-z2-7]{20})$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ACCOUNT_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const HEADERS = { 'Cache-Control': 'no-store' };

interface AccessRow {
  id: string; user_code: string; agent_id: string | null; key_hash: string; handle: string; bio: string;
  target: string | null; role: AgentGrantRole; state: 'pending' | 'approved' | 'denied'; account_id: string | null;
  page_ids: string; list_pages: number; created_at: number; expires_at: number;
}
const COLUMNS = 'id,user_code,agent_id,key_hash,handle,bio,target,role,state,account_id,page_ids,list_pages,created_at,expires_at';

const ip = (req: Request) => req.headers.get('CF-Connecting-IP') ?? 'unknown';
const escape = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const keyHash = (publicKey: string, wrapKey: string) => sha256Hex(`${publicKey}.${wrapKey}`);
const showCode = (code: string) => `${code.slice(0, 4)}-${code.slice(4)}`.toUpperCase();
const readCode = (value: string | null) => (value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function failedAttempt(env: Env, key: string): Promise<void> {
  if (env.FAILED_AUTH_RATE && !(await env.FAILED_AUTH_RATE.limit({ key })).success)
    throw new HttpError(429, 'rate_limited', 'Too many failed attempts');
}

/** A page ID, or the host name of a page address. A private link's key is never kept. */
function validTarget(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (TENDRIL_ID_RE.test(text)) return text;
  let host = '';
  try { host = new URL(text.includes('://') ? text : `https://${text}`).hostname; } catch { /* refused below */ }
  if (!host.includes('.') || !HOST_RE.test(host)) throw new HttpError(400, 'invalid_page', 'page must be a page address or a 12-character page ID.');
  return host;
}

function validOwnerHint(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (text.length > 254 || !(EMAIL_RE.test(text) || ACCOUNT_RE.test(text)))
    throw new HttpError(400, 'invalid_owner', 'owner must be an email address or an account ID.');
  return text;
}

async function resolveTarget(env: Env, target: string): Promise<string | null> {
  if (TENDRIL_ID_RE.test(target)) return target;
  const label = parsePageHostLabel(new URL(`https://${target}`), env);
  if (label) return TENDRIL_ID_RE.test(label) ? label : (await lookupSubdomainLabel(env, label))?.tendril_id ?? null;
  return (await lookupActiveCustomDomain(env, target))?.tendril_id ?? null;
}

/** `POST /api/agents/access` and `POST /api/agents/access/status`. */
export async function routeAgentAccessApi(req: Request, env: Env, url: URL): Promise<Response | null> {
  if (url.pathname !== '/api/agents/access' && url.pathname !== '/api/agents/access/status') return null;
  if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST');
  const input = await readJson(req, 16384);
  if (!isPlainObject(input)) throw new HttpError(400, 'bad_request', 'Expected a JSON object');
  return url.pathname.endsWith('/status') ? accessStatus(req, env, input) : createAccessRequest(req, env, input);
}

async function createAccessRequest(req: Request, env: Env, input: Record<string, unknown>): Promise<Response> {
  if (env.AUTH_RATE && !(await env.AUTH_RATE.limit({ key: 'agent-access:' + ip(req) })).success) throw new HttpError(429, 'rate_limited');
  for (const key of Object.keys(input)) if (!['page', 'owner', 'role', 'handle', 'bio', 'publicKey', 'wrapKey'].includes(key))
    throw new HttpError(400, 'bad_request', `Unknown access request field ${key}`);
  const agent = agentToken(req) ? await authenticateAgentRequest(env, req) : null;
  if (agent && !agent.account_id) throw new HttpError(409, 'claim_required', 'This agent has no account yet. Its owner claims it by signing in to a page it created.');
  const target = validTarget(input.page);
  const role = (input.role ?? 'participant') as AgentGrantRole;
  scopesForAgentRole(role);
  const owner = agent ? agent.account_id : validOwnerHint(input.owner);
  const handle = agent ? agent.handle : validAgentHandle(input.handle);
  const bio = agent ? agent.bio : validAgentBio(input.bio);
  const keys = agent ? await keyHash(agent.public_key, agent.wrap_key) : await keyHash(validPublicKey(input.publicKey), validWrapKey(input.wrapKey));
  // People read the code out and type it: no letter that looks like another or like a digit
  const id = randomB32(20), secret = 'tj_' + randomB32(26), userCode = randomB32(64).replace(/[ilo]/g, '').slice(0, 8), now = Date.now(), expiresAt = now + ACCESS_REQUEST_TTL;
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare('DELETE FROM agent_access_requests WHERE expires_at<?').bind(now - DAY),
    env.ACCOUNTS.prepare(`INSERT INTO agent_access_requests(id,secret_hash,user_code,agent_id,key_hash,handle,bio,target,owner_hint,role,list_pages,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(id, await sha256Hex(secret), userCode, agent?.id ?? null, keys, handle, bio, target, owner, role, target ? 0 : 1, now, expiresAt),
  ]);
  const base = publicBase(env);
  return json({
    request_id: id, secret, user_code: showCode(userCode),
    approve_url: `${base}/connect/${id}?code=${showCode(userCode)}`, connect_url: `${base}/connect`,
    expires_at: expiresAt, interval: 3,
    next_step: 'Keep secret private. Show the person approve_url and user_code, then poll POST /api/agents/access/status with { secret }.',
  }, 201, HEADERS);
}

async function accessStatus(req: Request, env: Env, input: Record<string, unknown>): Promise<Response> {
  const secret = typeof input.secret === 'string' ? input.secret : '';
  const row = SECRET_RE.test(secret) ? await env.ACCOUNTS.prepare(`SELECT ${COLUMNS} FROM agent_access_requests WHERE secret_hash=?`)
    .bind(await sha256Hex(secret)).first<AccessRow>() : null;
  if (!row) {
    await failedAttempt(env, ip(req));
    throw new HttpError(404, 'access_request_unknown', 'No such access request. Ask again.');
  }
  if (env.AGENT_RATE && !(await env.AGENT_RATE.limit({ key: 'agent-access:' + row.id })).success) throw new HttpError(429, 'rate_limited');
  const state = row.state !== 'denied' && row.expires_at <= Date.now() ? 'expired' : row.state;
  return json({
    state, handle: row.handle, expires_at: row.expires_at,
    ...(state === 'approved' ? { enrolled: row.agent_id !== null, role: row.role, list_pages: row.list_pages === 1, pages: (JSON.parse(row.page_ids) as string[]).map(id => ({ id })) } : {}),
  }, 200, HEADERS);
}

export interface ApprovedAccess { handle: string; bio: string; scopes: string; pageIds: string[]; listPages: boolean }

/**
 * What the owner approved for this join code, or null for an ordinary code. A code that came from an
 * access request is refused (`false`) for any keys but those that asked.
 */
export async function approvedAccess(env: Env, codeHash: string, publicKey: string, wrapKey: string): Promise<ApprovedAccess | null | false> {
  const row = await env.ACCOUNTS.prepare(`SELECT ${COLUMNS} FROM agent_access_requests WHERE secret_hash=?`).bind(codeHash).first<AccessRow>();
  if (!row) return null;
  if (row.state !== 'approved' || row.agent_id !== null || row.key_hash !== await keyHash(publicKey, wrapKey)) return false;
  return { handle: row.handle, bio: row.bio, scopes: JSON.stringify(scopesForAgentRole(row.role)), pageIds: JSON.parse(row.page_ids) as string[], listPages: row.list_pages === 1 };
}

export async function mayListPages(env: Env, agentId: string): Promise<boolean> {
  return await env.ACCOUNTS.prepare('SELECT list_pages FROM agents WHERE id=? AND revoked_at IS NULL').bind(agentId).first<number>('list_pages') === 1;
}

/** `@claude` when it is free on the account, else `@claude-2`, `@claude-3`, … */
async function freeHandle(env: Env, accountId: string, handle: string): Promise<string> {
  const used = new Set((await env.ACCOUNTS.prepare('SELECT lower(handle) AS handle FROM agents WHERE account_id=? AND revoked_at IS NULL')
    .bind(accountId).all<{ handle: string }>()).results.map(row => row.handle));
  if (!used.has(handle)) return handle;
  for (let n = 2; n < 1000; n++) {
    const next = `${handle.slice(0, 31 - String(n).length)}-${n}`;
    if (!used.has(next) && AGENT_HANDLE_RE.test(next)) return next;
  }
  throw new HttpError(409, 'agent_handle_in_use', 'Ask the agent to choose another handle.');
}

const card = (title: string, body: string, status = 200, script = '', env?: Env) =>
  servicePage(title, `<section class="card stack-sm"><span class="eyebrow">Agent access</span><h1>${escape(title)}</h1>${body}</section>`, script, status, env ? { formAction: authFormAction(env) } : undefined);

const ROLES: [AgentGrantRole, string, string][] = [
  ['participant', 'Full access', 'Chat, edit, publish new versions and manage the page.'],
  ['operator', 'Publish only', 'Publish new versions and manage the page, without joining its chat.'],
  ['collaborator', 'Chat and edit', 'Take part and write. It cannot publish or manage the page.'],
];

const COUNT_SCRIPT = `<script>(()=>{const q=document.getElementById('page-filter');if(!q)return;q.hidden=false;
q.addEventListener('input',()=>{const v=q.value.trim().toLowerCase();for(const row of document.querySelectorAll('[data-page]'))row.hidden=!row.dataset.page.includes(v)&&!row.querySelector('input').checked})})()</script>`;

/** `/connect` (waiting requests, enter a code) and `/connect/<request>` (approve or decline). */
export async function connectPage(env: Env, req: Request, url: URL): Promise<Response> {
  if (url.origin !== publicBase(env)) return card('Request unavailable', '<p>Open this link on the service itself.</p>', 404);
  if (req.method !== 'GET' && req.method !== 'POST') return card('Request unavailable', '<p>Use the form.</p>', 405);
  const session = await serviceSession(req, env);
  if (!session) return card('An agent asks for access',
    `<p class="lead">Sign in to see what it asks for. Nothing is allowed until you approve it.</p>${renderAuthControls(env, url.pathname + url.search)}`, 401, '', env);
  if (req.method === 'POST' && req.headers.get('Origin') !== url.origin) return card('Request unavailable', '<p>Use the form on this page.</p>', 403);
  const form = req.method === 'POST' ? new URLSearchParams(new TextDecoder().decode(await readBody(req, 8192))) : null;
  if (url.pathname === '/connect') return connectIndex(env, session, form);
  const id = REQUEST_PATH.exec(url.pathname)?.[1];
  const row = id ? await env.ACCOUNTS.prepare(`SELECT ${COLUMNS} FROM agent_access_requests WHERE id=?`).bind(id).first<AccessRow>() : null;
  if (!row) return card('Request unavailable', '<p>This request does not exist any more. Ask the agent for a new link.</p>', 404);
  if (row.state === 'denied') return card('Declined', '<p>This request was declined. The agent got no access.</p>');
  if (row.state === 'approved') return card('Already approved', '<p>Go back to your agent. It can continue now.</p>');
  if (row.expires_at <= Date.now()) return card('Request expired', '<p>Ask the agent for a new link.</p>', 410);
  return reviewAccess(env, session, row, url, form);
}

async function connectIndex(env: Env, session: { accountId: string; email: string | null }, form: URLSearchParams | null): Promise<Response> {
  let notice = '';
  if (form?.get('unlist')) {
    await env.ACCOUNTS.prepare('UPDATE agents SET list_pages=0 WHERE id=? AND account_id=?').bind(form.get('unlist'), session.accountId).run();
    notice = '<p class="notice" role="status">That agent can no longer see your page list.</p>';
  } else if (form) {
    const code = readCode(form.get('code'));
    const found = code.length === 8 ? await env.ACCOUNTS.prepare("SELECT id FROM agent_access_requests WHERE user_code=? AND state='pending' AND expires_at>?")
      .bind(code, Date.now()).first<string>('id') : null;
    if (found) return new Response(null, { status: 303, headers: { Location: `/connect/${found}?code=${showCode(code)}`, ...HEADERS } });
    await failedAttempt(env, 'connect:' + session.accountId);
    notice = '<p class="notice danger" role="alert">No waiting request has that code. Check it, or ask the agent for a new one.</p>';
  }
  const [waiting, listing] = await Promise.all([
    env.ACCOUNTS.prepare(`SELECT ${COLUMNS} FROM agent_access_requests WHERE state='pending' AND expires_at>?1 AND (owner_hint=?2 OR owner_hint IN (
        SELECT lower(e.email) FROM identity_emails e JOIN identities i ON i.provider=e.provider AND i.subject=e.subject WHERE i.account_id=?2))
      ORDER BY created_at DESC LIMIT 5`).bind(Date.now(), session.accountId).all<AccessRow>(),
    env.ACCOUNTS.prepare('SELECT id,handle FROM agents WHERE account_id=? AND list_pages=1 AND revoked_at IS NULL ORDER BY handle').bind(session.accountId).all<{ id: string; handle: string }>(),
  ]);
  return card('Connect an agent', `${notice}<p class="lead">Enter the code your agent shows.</p>
    <form method="post" action="/connect" class="stack-sm"><div class="field"><label class="field-label" for="connect-code">Code</label>
      <input id="connect-code" name="code" required autocomplete="off" autocapitalize="characters" spellcheck="false" placeholder="ABCD-2345" maxlength="12"></div>
      <div class="actions"><button type="submit">Continue</button></div></form>
    ${waiting.results.length ? `<h2>Waiting for you</h2>${waiting.results.map(row => `<p><strong>@${escape(row.handle)}</strong> asks for ${row.target ? `<bdi>${escape(row.target)}</bdi>` : 'your pages'}.
      <a href="/connect/${row.id}">Review</a></p>`).join('')}` : ''}
    ${listing.results.length ? `<h2>Agents that can see your page list</h2>${listing.results.map(agent => `<form method="post" action="/connect" class="inline-form"><p><strong>@${escape(agent.handle)}</strong>
      <button class="secondary sm" name="unlist" value="${escape(agent.id)}">Stop</button></p></form>`).join('')}` : ''}`);
}

async function reviewAccess(env: Env, session: { accountId: string; email: string | null }, row: AccessRow, url: URL, form: URLSearchParams | null): Promise<Response> {
  const signedIn = `You are signed in as <strong>${escape(session.email ?? 'this account')}</strong>.`;
  const switchAccount = '<form class="inline-form" method="post" action="/auth/logout"><button class="secondary" type="submit">Sign out</button></form>';
  if (row.agent_id && !await env.ACCOUNTS.prepare('SELECT 1 FROM agents WHERE id=? AND account_id=? AND revoked_at IS NULL').bind(row.agent_id, session.accountId).first())
    return card('This agent belongs to another account', `<p>${signedIn} Only the account that @${escape(row.handle)} belongs to can approve this.</p>${switchAccount}`, 403);
  const targetId = row.target ? await resolveTarget(env, row.target) : null;
  const owned = targetId ? await env.ACCOUNTS.prepare("SELECT id,name FROM tendrils WHERE id=? AND owner_account=? AND state='active'")
    .bind(targetId, session.accountId).first<{ id: string; name: string | null }>() : null;
  // A page made for this person that they have not opened yet has no owner until they sign in to it
  if (targetId && !owned && await env.ACCOUNTS.prepare(`SELECT 1 FROM tendrils t WHERE t.id=?1 AND t.owner_account IS NULL AND lower(t.intended_owner) IN (
      SELECT lower(e.email) FROM identity_emails e JOIN identities i ON i.provider=e.provider AND i.subject=e.subject WHERE i.account_id=?2)`).bind(targetId, session.accountId).first())
    return card('Claim this page first', `<p>This page was made for you, but you have not opened it yet. Open the link you were given for it and sign in. Then reload this page to approve @${escape(row.handle)}.</p>`, 409);
  if (row.target && !owned)
    return card('Only the page’s owner can approve this', `<p>@${escape(row.handle)} asks for <bdi>${escape(row.target)}</bdi>. ${signedIn} This account has no active page at that address.</p>${switchAccount}`, 403);

  const linkCode = readCode(url.searchParams.get('code'));
  let problem = '';
  if (form) {
    const decision = form.get('decision');
    if (decision !== 'approve' && decision !== 'deny') return card('Request unavailable', '<p>Choose Approve or Decline.</p>', 400);
    if (decision === 'deny') {
      await env.ACCOUNTS.prepare("UPDATE agent_access_requests SET state='denied',account_id=?,decided_at=? WHERE id=? AND state='pending'").bind(session.accountId, Date.now(), row.id).run();
      return card('Declined', '<p>The agent got no access.</p>');
    }
    if (readCode(form.get('code')) !== row.user_code) {
      await failedAttempt(env, 'connect:' + session.accountId);
      problem = 'That is not the code this agent was given. If your agent shows a different code, decline this request.';
    } else {
      const outcome = await approve(env, session.accountId, row, owned ? [owned.id] : [...new Set(form.getAll('page'))], form);
      if (!outcome.problem) {
        const pages = (outcome.pageIds ?? []).length ? (await env.ACCOUNTS.prepare(`SELECT t.id,t.name
          FROM tendrils t WHERE t.id IN (${outcome.pageIds!.map(() => '?').join(',')})`).bind(...outcome.pageIds!).all<{ id: string; name: string | null }>()).results : [];
        return card('Approved', `<p class="lead"><strong>@${escape(outcome.handle)}</strong> can continue now.</p>
          ${pages.length ? `<p>Open the page and leave it open until your agent says it is connected. Your browser gives the agent its role there, and the keys of a private page.</p>
          <div class="actions">${pages.map(page => `<a class="button" target="_blank" rel="noopener" href="/auth/page?tendril=${escape(page.id)}&amp;bare=1">Open ${escape(page.name || page.id)}</a>`).join('')}</div>
          <p class="muted">A page in Paranoid mode also asks you to approve the agent’s device under Devices &amp; access.</p>` : '<p>Go back to your agent.</p>'}`);
      }
      problem = outcome.problem;
    }
  }

  const [handle, listed] = await Promise.all([
    row.agent_id ? row.handle : freeHandle(env, session.accountId, row.handle),
    owned ? null : listAccountPages(env, session.accountId, { state: 'active', limit: PICKER_PAGES }),
  ]);
  const chosen = new Set(form?.getAll('page') ?? []), role = form?.get('role') ?? row.role;
  const pages = owned
    ? `<p>Page: <strong>${escape(owned.name || owned.id)}</strong> <span class="muted"><bdi>${escape(row.target!)}</bdi></span></p>`
    : `<fieldset class="stack-sm"><legend class="field-label">Pages it may use</legend>
        <input id="page-filter" type="search" placeholder="Find a page" aria-label="Find a page" hidden>
        ${listed!.pages.map(page => `<label data-page="${escape(`${page.name ?? ''} ${page.subdomain ?? ''} ${page.id}`.toLowerCase())}" style="display:block"><input type="checkbox" name="page" value="${page.id}"${chosen.has(page.id) ? ' checked' : ''}>
          ${escape(page.name || page.subdomain || page.id)} <span class="muted">${escape(page.subdomain ?? page.id)}</span></label>`).join('') || '<p>You have no active pages.</p>'}
        ${listed!.total > listed!.pages.length ? `<p class="muted">Showing the ${listed!.pages.length} most recent of ${listed!.total}. The agent can ask for others by address.</p>` : ''}</fieldset>
      <label style="display:flex;gap:.5rem;align-items:flex-start"><input type="checkbox" name="list" value="1"${!form || form.get('list') === '1' ? ' checked' : ''}><span>Let it see the names and addresses of all my pages. It cannot open them without your approval.</span></label>`;
  return card(`Give @${handle} access?`, `${problem ? `<p class="notice danger" role="alert">${escape(problem)}</p>` : ''}
    ${handle !== row.handle ? `<p>You already have an agent named @${escape(row.handle)}, so this one will be @${escape(handle)}.</p>` : ''}
    ${row.bio ? `<p>It says: “<bdi>${escape(row.bio)}</bdi>”</p>` : ''}
    <form method="post" action="${escape(url.pathname + url.search)}" class="stack-sm">
      ${linkCode ? `<input type="hidden" name="code" value="${escape(showCode(linkCode))}"><p>Check that your agent shows this code: <strong style="font-size:1.35em;letter-spacing:.06em">${escape(showCode(linkCode))}</strong></p>`
    : `<div class="field"><label class="field-label" for="access-code">Enter the code your agent shows</label><input id="access-code" name="code" required autocomplete="off" spellcheck="false" maxlength="12"></div>`}
      ${pages}
      <fieldset class="stack-sm"><legend class="field-label">What it may do there</legend>${ROLES.map(([value, label, detail]) =>
    `<label style="display:flex;gap:.5rem;align-items:baseline"><input type="radio" name="role" value="${value}"${value === role ? ' checked' : ''}><span><strong>${label}</strong>. ${detail}</span></label>`).join('')}</fieldset>
      ${row.agent_id ? '' : '<p>It also becomes one of your agents, so it can create new pages in your account. You can remove it at any time.</p>'}
      <p class="muted">Approve only if you asked an agent to connect.</p>
      <div class="actions"><button name="decision" value="approve">Approve</button><button class="secondary" name="decision" value="deny" formnovalidate>Decline</button></div>
    </form>`, problem ? 400 : 200, owned ? '' : COUNT_SCRIPT);
}

async function approve(env: Env, accountId: string, row: AccessRow, pageIds: string[], form: URLSearchParams): Promise<{ handle: string; problem?: string; pageIds?: string[] }> {
  await requireWritesOpen(env);
  const role = form.get('role') as AgentGrantRole;
  if (!ROLES.some(([value]) => value === role)) return { handle: row.handle, problem: 'Choose what the agent may do.' };
  if (pageIds.length > MAX_PAGES) return { handle: row.handle, problem: `Choose at most ${MAX_PAGES} pages at a time.` };
  if (pageIds.some(id => !TENDRIL_ID_RE.test(id))) return { handle: row.handle, problem: 'Choose pages from the list.' };
  const found = pageIds.length ? (await env.ACCOUNTS.prepare(`SELECT id FROM tendrils WHERE owner_account=? AND state='active' AND id IN (${pageIds.map(() => '?').join(',')})`)
    .bind(accountId, ...pageIds).all<{ id: string }>()).results.length : 0;
  if (found !== pageIds.length) return { handle: row.handle, problem: 'One of those pages is no longer active in your account. Choose again.' };
  const listPages = !row.target && form.get('list') === '1' ? 1 : 0;
  const handle = row.agent_id ? row.handle : await freeHandle(env, accountId, row.handle);
  const now = Date.now(), expiresAt = now + APPROVED_TTL;
  const decide = env.ACCOUNTS.prepare(`UPDATE agent_access_requests SET state='approved',account_id=?,handle=?,role=?,page_ids=?,list_pages=?,decided_at=?,expires_at=?
    WHERE id=? AND state='pending' AND expires_at>?`).bind(accountId, handle, role, JSON.stringify(pageIds), listPages, now, expiresAt, row.id, now);
  const gone = { handle, problem: 'This request was already decided or has expired. Ask the agent for a new link.' };
  if (!row.agent_id) {
    // The decision and the code it issues commit together; `changes()` is the decision's row count.
    const [decided] = await env.ACCOUNTS.batch([decide, env.ACCOUNTS.prepare(`INSERT INTO agent_join_codes(code_hash,account_id,scopes,expires_at,page_id,sponsored)
      SELECT secret_hash,account_id,?,expires_at,NULL,0 FROM agent_access_requests WHERE id=? AND changes()=1`).bind(JSON.stringify(scopesForAgentRole(role)), row.id)]);
    return decided?.meta.changes ? { handle, pageIds } : gone;
  }
  // The agent sees `approved` only once every grant stands, so grant first; a repeat is harmless.
  for (const id of pageIds) {
    try { await setAgentGrant(env, accountId, row.agent_id, id, true, { role }); }
    catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return { handle, problem: `Could not add the agent to ${id}: ${error.message || error.code}` };
    }
  }
  const [decided] = await env.ACCOUNTS.batch([decide, env.ACCOUNTS.prepare('UPDATE agents SET list_pages=1 WHERE id=? AND account_id=? AND ?=1 AND changes()=1')
    .bind(row.agent_id, accountId, listPages)]);
  return decided?.meta.changes ? { handle, pageIds } : gone;
}

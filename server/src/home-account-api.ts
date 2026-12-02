/**
 * Same-origin account management API served ONLY on an account's canonical Personal Home Tendril
 * (`/_tendril/account/*`). Lets the Home Tendril act as the user's complete E2EE Dashboard
 * without third-party cookies, CORS loopholes, or exposing account controls to arbitrary pages.
 */
import type { Principal } from './access';
import { accountGrants, createJoinCode, listAccountAgents, revokeAgent, setAgentGrant } from './agents';
import { removeOwnedPage, setAutoDeleteArchived, setDefaultParanoid } from './accounts/pages-api';
import { getAccountEntitlements } from './billing/entitlements';
import { planSpec } from './billing/plans';
import { clearHomeTendril, getAccountHomes, isCanonicalPersonalHome, listVerifiedOrgs, setHomeTendril } from './home-tendrils';
import { HttpError, isPlainObject, json, readJson } from './http';
import { allocateFork, forkLifetime } from './owner-pages';
import { bulkLifecycle, lifecycleUsage, listAccountPages, listSharedPages, runQuotaCheck } from './page-lifecycle';
import { accountLimits, requireWritesOpen } from './service-state';
import { provisionHomeWithSteward, type StewardMode } from './steward';
import { setPageSubdomain, subdomainPlanAllowed } from './subdomains';
import type { Tendril } from './tendril';
import { publicBase } from './urls';

const HEADERS = { 'Cache-Control': 'private, no-store' };

export async function handleHomeAccountRequest(
  t: Tendril,
  req: Request,
  _url: URL,
  sub: string,
  principal: Principal,
): Promise<Response> {
  if (principal.kind !== 'page' || principal.role !== 'owner' || !principal.accountId) {
    throw new HttpError(403, 'owner_required', 'Sign in as the owner of your Personal Home Tendril.');
  }
  const ownerAccount = t.db.get<string | null>('owner_account', null);
  if (!ownerAccount || principal.accountId !== ownerAccount) {
    throw new HttpError(403, 'owner_required', 'Sign in as the owner of your Personal Home Tendril.');
  }
  const accountId = principal.accountId;
  const canonical = await isCanonicalPersonalHome(t.env, accountId, t.tid);
  if (!canonical) {
    throw new HttpError(403, 'personal_home_required', 'Account management APIs are available only on your canonical Personal Home Tendril.');
  }

  const m = req.method;
  if (m !== 'GET' && m !== 'HEAD') {
    const served = req.headers.get('x-tendril-origin');
    if (!served || req.headers.get('Origin') !== served) {
      throw new HttpError(403, 'origin_forbidden', 'Invalid page origin.');
    }
    await requireWritesOpen(t.env);
  }

  if (sub === 'account/overview' && m === 'GET') {
    const [active, archived, shared, usage, agents, grantsMap, limits, ent, homes, verifiedOrgs, acctRow, subCount] = await Promise.all([
      listAccountPages(t.env, accountId, { state: 'active', sort: 'last_active', limit: 200 }),
      listAccountPages(t.env, accountId, { state: 'archived', sort: 'last_active', limit: 100 }),
      listSharedPages(t.env, accountId).catch(() => []),
      lifecycleUsage(t.env, accountId),
      listAccountAgents(t.env, accountId),
      accountGrants(t.env, accountId),
      accountLimits(t.env, accountId),
      getAccountEntitlements(t.env, accountId).catch(() => null),
      getAccountHomes(t.env, accountId),
      listVerifiedOrgs(t.env, accountId).catch(() => []),
      t.env.ACCOUNTS.prepare('SELECT email, default_paranoid, auto_delete_archived FROM accounts WHERE id = ?')
        .bind(accountId).first<{ email: string | null; default_paranoid: number; auto_delete_archived: number }>().catch(() => null),
      t.env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM page_subdomains WHERE account_id = ?')
        .bind(accountId).first<{ n: number }>().catch(() => null),
    ]);

    const pages = await Promise.all(active.pages.map(async p => {
      let summary: Record<string, unknown> | null = null;
      try {
        const res = await t.env.TENDRIL.get(t.env.TENDRIL.idFromName(p.id)).fetch(new Request('https://tendril.internal/account/summary', {
          headers: { 'x-account-id': accountId },
          signal: AbortSignal.timeout(3000),
        }));
        if (res.ok) summary = await res.json() as Record<string, unknown>;
      } catch { /* unavailable page must not block overview */ }
      return {
        ...p,
        grants: [...(grantsMap.get(p.id) ?? [])].sort(),
        summary,
      };
    }));

    const grants: Record<string, string[]> = {};
    for (const [pageId, set] of grantsMap.entries()) grants[pageId] = [...set].sort();

    return json({
      serviceOrigin: publicBase(t.env),
      pageBaseDomain: t.env.PAGE_BASE_DOMAIN || 'tendriller.dev',
      account: {
        id: accountId,
        email: acctRow?.email ?? null,
        planName: ent ? planSpec(ent.plan).name : 'Free',
        planId: ent?.plan ?? 'free',
        unlimitedHost: Boolean(ent?.unlimitedHost),
        defaultParanoid: Boolean(acctRow?.default_paranoid),
        autoDeleteArchived: Boolean(acctRow?.auto_delete_archived),
        subdomainAllowed: Boolean(ent && subdomainPlanAllowed(ent)),
        subdomainUsed: subCount?.n ?? 0,
        subdomainLimit: ent ? (ent.unlimitedHost ? null : ent.quotas.customSubdomains) : 0,
        limits: {
          activePages: limits.activePages,
          residents: limits.residents,
          agents: ent?.quotas.agents ?? null,
        },
        usage,
      },
      homes,
      verifiedOrgs,
      pages,
      archived: archived.pages,
      shared,
      agents,
      grants,
    }, 200, HEADERS);
  }

  if (sub === 'account/pages/bulk' && m === 'POST') {
    const body = await readJson(req, 16 * 1024);
    const action = typeof body.action === 'string' ? body.action : '';
    const results = await bulkLifecycle(t.env, accountId, action, body.ids, `owner:${accountId}`,
      id => removeOwnedPage(t.env, accountId, id));
    return json({ action, results, usage: await lifecycleUsage(t.env, accountId) }, 200, HEADERS);
  }

  if (sub === 'account/settings' && (m === 'PATCH' || m === 'POST')) {
    const body = await readJson(req, 4096);
    const autoDelete = body.autoDeleteArchived;
    const paranoid = body.defaultParanoid;
    if ((autoDelete !== undefined && typeof autoDelete !== 'boolean') ||
      (paranoid !== undefined && typeof paranoid !== 'boolean') ||
      (autoDelete === undefined && paranoid === undefined)) {
      throw new HttpError(400, 'bad_request', 'Expected { autoDeleteArchived?: boolean, defaultParanoid?: boolean }');
    }
    if (typeof paranoid === 'boolean') await setDefaultParanoid(t.env, accountId, paranoid);
    if (typeof autoDelete === 'boolean') {
      await setAutoDeleteArchived(t.env, accountId, autoDelete);
      if (autoDelete) await runQuotaCheck(t.env, accountId);
    }
    return json({ ok: true, usage: await lifecycleUsage(t.env, accountId) }, 200, HEADERS);
  }

  if (sub === 'account/agents/join' && m === 'POST') {
    return json(await createJoinCode(t.env, accountId), 201, HEADERS);
  }

  const revokeMatch = /^account\/agents\/(ag_[a-z2-7]{26})\/revoke$/.exec(sub);
  if (revokeMatch && m === 'POST') {
    if (!await revokeAgent(t.env, revokeMatch[1], accountId)) throw new HttpError(404, 'not_found', 'No such agent');
    return json({ revoked: true, agent_id: revokeMatch[1] }, 200, HEADERS);
  }

  const grantMatch = /^account\/t\/([a-z2-7]{12})\/agents$/.exec(sub);
  if (grantMatch && m === 'POST') {
    const body = await readJson(req, 4096);
    if (typeof body.agent !== 'string' || typeof body.granted !== 'boolean') {
      throw new HttpError(400, 'bad_request', 'Expected { agent, granted }');
    }
    await setAgentGrant(t.env, accountId, body.agent, grantMatch[1], body.granted);
    return json({ page: grantMatch[1], agent: body.agent, granted: body.granted }, 200, HEADERS);
  }

  const subMatch = /^account\/t\/([a-z2-7]{12})\/subdomain$/.exec(sub);
  if (subMatch && m === 'POST') {
    const body = await readJson(req, 4096);
    const rawSub = body.subdomain === undefined || body.subdomain === null ? null : typeof body.subdomain === 'string' ? body.subdomain : null;
    const result = await setPageSubdomain(t.env, accountId, subMatch[1], rawSub, `owner:${accountId}`, {
      reassign: body.reassign === true,
      swap: body.swap === true,
    });
    return json(result, 200, HEADERS);
  }

  const forkMatch = /^account\/t\/([a-z2-7]{12})\/fork$/.exec(sub);
  if (forkMatch && m === 'POST') {
    const body = await readJson(req, 4096).catch(() => ({}));
    const name = isPlainObject(body) && typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
    const lifetime = isPlainObject(body) ? forkLifetime(body.lifetime) : 'ad_hoc';
    const created = await allocateFork(t.env, forkMatch[1], { accountId, name, lifetime });
    return json(created, 201, HEADERS);
  }

  const delMatch = /^account\/t\/([a-z2-7]{12})\/delete$/.exec(sub);
  if (delMatch && m === 'POST') {
    await removeOwnedPage(t.env, accountId, delMatch[1]);
    return json({ deleted: true, id: delMatch[1] }, 200, HEADERS);
  }

  if (sub === 'account/home' && m === 'POST') {
    const body = await readJson(req, 4096);
    const action = typeof body.action === 'string' ? body.action : 'set';
    const pageId = typeof body.page_id === 'string' ? body.page_id.trim() : typeof body.pageId === 'string' ? body.pageId.trim() : '';
    const org = typeof body.org === 'string' && body.org.trim() ? body.org.trim() : null;
    const home = action === 'clear'
      ? await clearHomeTendril(t.env, { accountId, agentId: null, org })
      : await setHomeTendril(t.env, { accountId, agentId: null, pageId, org });
    return json({ home }, 200, HEADERS);
  }

  if (sub === 'account/home/provision' && m === 'POST') {
    const body = await readJson(req, 4096).catch(() => ({}));
    const name = isPlainObject(body) && typeof body.name === 'string' ? body.name.trim() : undefined;
    const org = isPlainObject(body) && typeof body.org === 'string' && body.org.trim() ? body.org.trim() : null;
    const mode: StewardMode = isPlainObject(body) && body.mode === 'exit-after-first' ? 'exit-after-first' : 'stay';
    const created = await provisionHomeWithSteward(t.env, { accountId, name, org, mode });
    return json(created, 201, HEADERS);
  }

  throw new HttpError(404, 'not_found');
}

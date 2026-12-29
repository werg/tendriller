import { recentAccountPages, starterAgentPrompt } from './accounts/home-start';
import { listPendingActions, setPrincipalDelegation, validDelegation, type AgentDelegation } from './agent-actions';
import { handleAssistants, isPageAccess, MAY_USE, setPageAccess, type PageAccess } from './assistant-access';
import { listAttention } from './attention';
import { ownedPageSummaries } from './page-summary-cache';
/**
 * Same-origin account management API served ONLY on an account's canonical Personal Home Tendril
 * (`/_tendril/account/*`). Lets the Home Tendril act as the user's complete E2EE Dashboard
 * without third-party cookies, CORS loopholes, or exposing account controls to arbitrary pages.
 *
 * Authorization model:
 * - Owner browser (`principal.kind === 'page' && principal.role === 'owner'`): full access.
 * - Granted account agent (`principal.kind === 'agent'` granted to this canonical Personal Home
 *   and owned by the same account): read access (`host:read`) to overview, billing/quotas,
 *   domains, connections, and page activity; non-financial host management (`host:manage`) for
 *   domains, subdomains, page lifecycle, forks, and settings. Financial actions
 *   (checkout, portal, PAYG), agent credential management, Home pointer reassignment, OAuth/MCP
 *   revocation, and account deletion remain strictly owner-browser-only.
 */
import { completeHomeAccess, homeRecoveryBackup } from './home-recovery';
import { handleGuardianAccountRequest } from './home-guardians';
import { handleHostKeys, inboxKeyToRenew, type HostKeys } from './host-keys';
import { hasAgentScope, type Principal } from './access';
import { deleteAccountWithChecks } from './accounts/data';
import { MAX_NAME, accountName, setAccountName, validName } from './accounts/names';
import { removeOwnedPage, setAutoDeleteArchived, setDefaultParanoid } from './accounts/pages-api';
import { accountGrants, createJoinCode, listAccountAgents, revokeAgent, setAgentGrant } from './agents';
import { getAccountBillingData, startAccountCheckout, startAccountPortal, updateAccountPayg } from './billing/routes';
import { listActiveBroadcasts } from './broadcasts';
import {
  connectAccountCustomDomain, deleteAccountCustomDomain, listAccountDomainsData, verifyAccountCustomDomain,
} from './custom-domains';
import { clearHomeTendril, getAccountHomes, homeInboxKey, isCanonicalPersonalHome, listVerifiedOrgs, setHomeInboxKey, setHomeTendril } from './home-tendrils';
import { HttpError, isPlainObject, json, readJson } from './http';
import { mcpListExternalConnections, revokeOutboundConnection } from './oauth-outbound/routes';
import { allocateFork } from './owner-pages';
import {
  bulkLifecycle, freeArchivedHostData, lifecycleUsage, listAccountPages, listSharedPages, PAGE_LIST_MAX, runQuotaCheck, type ListedPage,
} from './page-lifecycle';
import { accountLimits, requireWritesOpen } from './service-state';
import { provisionHomeWithSteward } from './steward';
import { dispatchTeamsAction, listAccountTeams, transferPageToTeam } from './teams';
import { checkSubdomainAvailability, isSemanticPageSubdomain, setPageSubdomain, subdomainPlanAllowed } from './subdomains';
import type { Tendril } from './tendril';
import { pageOriginForHost, publicBase } from './urls';
import { isAllowedPageHost } from './hostnames';
import { deviceSubjectOf, principalOfSubject } from './log-authority';
import { HOME_PROXY_MAX_BODY_BYTES } from './log-service';
import { clientLabel } from './accounts/oauth-open-clients';
import { oauthConfig } from './accounts/oauth-support';
import { endBrowserSignIns } from './accounts/browsers';
import { browserOfSession, deviceBrowsers, holdOwnerDevices } from './device-browsers';

const HEADERS = { 'Cache-Control': 'private, no-store' };
const TENDRIL_ID_RE = /^[a-z2-7]{12}$/u;

export async function handleHomeAccountRequest(
  t: Tendril,
  req: Request,
  url: URL,
  sub: string,
  principal: Principal,
): Promise<Response> {
  const ownerAccount = t.db.get<string | null>('owner_account', null);
  if (!ownerAccount) {
    throw new HttpError(403, 'owner_required', 'Sign in as the owner of your Personal Home Tendril.');
  }

  const isOwnerBrowser = principal.kind === 'page' && principal.role === 'owner' && principal.accountId === ownerAccount;
  let isGrantedAgent = false;
  let isTrustedAgent = false;
  if (!isOwnerBrowser && principal.kind === 'agent') {
    const ownedAgent = await t.env.ACCOUNTS.prepare(
      'SELECT delegation FROM agents WHERE id = ? AND account_id = ? AND revoked_at IS NULL',
    ).bind(principal.agentId, ownerAccount).first<{ delegation: AgentDelegation }>().catch(() => null);
    isGrantedAgent = Boolean(ownedAgent);
    isTrustedAgent = ownedAgent?.delegation === 'trusted';
  }
  if (!isOwnerBrowser && !isGrantedAgent) {
    throw new HttpError(403, 'owner_required', 'Sign in as the owner (or a granted Home agent) of your Personal Home Tendril.');
  }

  const accountId = ownerAccount;
  const canonical = await isCanonicalPersonalHome(t.env, accountId, t.tid);
  if (!canonical) {
    throw new HttpError(403, 'personal_home_required', 'Account management APIs are available only on your canonical Personal Home Tendril.');
  }

  const m = req.method;
  if (isGrantedAgent) {
    const needed = m === 'GET' || m === 'HEAD' ? 'host:read' : 'host:manage';
    if (!hasAgentScope(principal as Extract<Principal, { kind: 'agent' }>, needed)) {
      throw new HttpError(403, 'agent_scope_required', `This Home agent grant requires ${needed}.`);
    }
  }
  if (m !== 'GET' && m !== 'HEAD') {
    if (isOwnerBrowser) {
      const served = req.headers.get('x-tendril-origin');
      if (!served || req.headers.get('Origin') !== served) {
        throw new HttpError(403, 'origin_forbidden', 'Invalid page origin.');
      }
    }
    await requireWritesOpen(t.env);
  }

  const requireOwnerBrowser = (message = 'This action requires a signed-in owner browser session.') => {
    if (!isOwnerBrowser) throw new HttpError(403, 'owner_browser_required', message);
  };
  const requireOwnerOrTrusted = (message = 'This action requires a signed-in owner browser session or a trusted agent.') => {
    if (!isOwnerBrowser && !isTrustedAgent) throw new HttpError(403, 'owner_browser_required', message);
  };
  const actor = isOwnerBrowser ? `owner:${accountId}` : `agent:${(principal as Extract<Principal, { kind: 'agent' }>).agentId}`;
  const origin = publicBase(t.env);

  if (sub === 'account/access/complete' && m === 'POST') {
    requireOwnerBrowser();
    const { method } = await readJson(req, 4096);
    return completeHomeAccess(t, accountId, method);
  }
  // End the account's sign-ins on the browser that holds one of Home's devices, before Home removes it
  // from Home and the pages. A device nobody noted a browser for ends every browser's but this one.
  if (sub === 'account/devices/sign-out' && m === 'POST') {
    requireOwnerBrowser();
    const { device } = await readJson(req, 8192);
    if (typeof device !== 'string' || !/^(?:[0-9a-f]{64}|[0-9a-f]{3904})$/.test(device)) throw new HttpError(400, 'bad_request', 'device must be a key on this Home');
    const deviceId = principalOfSubject(deviceSubjectOf(device));
    const here = browserOfSession(t, (principal as Extract<Principal, { kind: 'page' }>).sessionHash);
    const browser = deviceBrowsers(t, accountId).get(deviceId)?.browser ?? null;
    if (browser !== null && browser === here) throw new HttpError(409, 'this_browser', 'This is the browser you are using. Sign out here instead.');
    await endBrowserSignIns(t.env, accountId, browser, here);
    await holdOwnerDevices(t, accountId, browser, [deviceId]);
    // Every page Home then goes through, archived ones too, and those of other people the account is on
    const pages: ListedPage[] = [];
    for (let cursor: string | null = null, more = true; more;) {
      const listed = await listAccountPages(t.env, accountId, { sort: 'created', limit: PAGE_LIST_MAX, cursor });
      pages.push(...listed.pages);
      cursor = listed.next_cursor; more = cursor !== null;
    }
    const named = (p: ListedPage) => ({ id: p.id, title: p.name ?? p.slug ?? null, url: `${origin}/auth/page?tendril=${encodeURIComponent(p.id)}&bare=1` });
    return json({ browser, pages: pages.filter(p => p.host_data_deleted_at === null).map(named), others: (await listSharedPages(t.env, accountId, 500)).map(named) }, 200, HEADERS);
  }
  if (sub === 'account/access/target' && m === 'GET') {
    requireOwnerBrowser();
    const id = url.searchParams.get('id') || '';
    if (!TENDRIL_ID_RE.test(id) || id === t.tid) throw new HttpError(400, 'invalid_target');
    const summary = await t.env.TENDRIL.get(t.env.TENDRIL.idFromName(id)).fetch(new Request('https://tendril.internal/account/summary', {
      headers:{'x-account-id':accountId},
    }));
    if (!summary.ok) throw new HttpError(404, 'target_unavailable');
    const data = await summary.json() as {name:string; bare_url:string; fallback_bare_url:string; log_id:string; held:boolean; lifecycle:string};
    if (!data.log_id || data.held || data.lifecycle !== 'active') throw new HttpError(409, 'target_unavailable');
    let requested: URL;
    try { requested = new URL(url.searchParams.get('origin') ?? ''); } catch { throw new HttpError(400, 'invalid_target_origin'); }
    let targetUrl = [data.bare_url, data.fallback_bare_url].find(candidate => new URL(candidate).origin === requested.origin);
    if (!targetUrl) {
      const host = await isAllowedPageHost(t.env, requested.hostname, id);
      if (!host || pageOriginForHost(t.env, host) !== requested.origin) throw new HttpError(403, 'invalid_target_origin');
      targetUrl = requested.origin + '/';
    }
    return json({id, title:data.name, url:targetUrl, logId:data.log_id}, 200, HEADERS);
  }
  // Keep the first useful screen independent of the encrypted directory, per-page
  // summaries, billing, and other dashboard panels. Page links still check access.
  if (sub === 'account/access/recent' && m === 'GET') {
    requireOwnerBrowser();
    const pages = await recentAccountPages(t.env, accountId, t.tid);
    return json({pages, starterPrompt:starterAgentPrompt(origin)}, 200, HEADERS);
  }
  if (sub === 'account/access/setup' && m === 'GET') {
    requireOwnerBrowser();
    const settings = await t.env.ACCOUNTS.prepare('SELECT access_mode, default_paranoid FROM accounts WHERE id = ?')
      .bind(accountId).first<{access_mode:string; default_paranoid:number}>();
    return homeRecoveryBackup(t, req, accountId, {accessMode:settings?.access_mode ?? null, privateRecoveryOnly:settings?.default_paranoid !== 0});
  }
  if (sub === 'account/home-inbox') {
    // Home publishes the public half of its inbox key; its private half stays in Home's access group
    requireOwnerBrowser();
    if (m === 'GET') {
      const wrapKeyHex = await homeInboxKey(t.env, accountId);
      // None while the host's keys are being taken away: the host could read the earlier one, so Home makes a new one
      const renew = wrapKeyHex === null ? await inboxKeyToRenew(t.env, accountId) : null;
      return json({ wrapKeyHex, ...(renew === null ? {} : { renew }) }, 200, HEADERS);
    }
    if (m !== 'PUT') throw new HttpError(405, 'method_not_allowed');
    const { wrapKeyHex } = await readJson<{ wrapKeyHex?: unknown }>(req, 8192);
    await setHomeInboxKey(t.env, accountId, t.tid, wrapKeyHex);
    return json({ ok: true }, 200, HEADERS);
  }
  // Trusted contacts: this account's guardian key, its invitations and contacts, and the Homes it guards
  if (sub === 'account/guardian-key' || sub.startsWith('account/guardians') || sub.startsWith('account/guarding/')) {
    requireOwnerBrowser('Trusted contacts need your signed-in browser session.');
    const handled = await handleGuardianAccountRequest(t, req, sub, accountId);
    if (handled) return handled;
  }
  if (sub === 'account/recovery-backup') {
    requireOwnerBrowser();
    return homeRecoveryBackup(t, req, accountId);
  }
  // "Only I hold the key": the host keeps no key to the account's Home and private pages (host-keys.ts)
  if (sub === 'account/host-keys') {
    requireOwnerBrowser();
    return handleHostKeys(t, req, accountId);
  }
  // Home lets the account's assistants in on the pages nobody opened since (assistant-access.ts)
  if (sub === 'account/assistants') {
    requireOwnerBrowser();
    return handleAssistants(t, req, accountId);
  }
  if (sub === 'account/overview' && m === 'GET') {
    const limitParam = Number(url.searchParams.get('limit') || PAGE_LIST_MAX);
    const limit = Number.isFinite(limitParam) ? Math.max(1, Math.min(PAGE_LIST_MAX, Math.floor(limitParam))) : PAGE_LIST_MAX;
    const cursor = url.searchParams.get('cursor') || null;
    const archivedCursor = url.searchParams.get('acursor') || null;
    const [
      active, archived, sharedRaw, usage, agents, grantsMap, limits, billing, homes, verifiedOrgs, teams,
      acctRow, linkedRows, noticesRes, broadcastFeed, attention,
    ] = await Promise.all([
      listAccountPages(t.env, accountId, { state: 'active', sort: 'last_active', limit, cursor }),
      listAccountPages(t.env, accountId, { state: 'archived', sort: 'last_active', limit: 100, cursor: archivedCursor }),
      listSharedPages(t.env, accountId).catch(() => []),
      lifecycleUsage(t.env, accountId),
      listAccountAgents(t.env, accountId),
      accountGrants(t.env, accountId),
      accountLimits(t.env, accountId),
      getAccountBillingData(t.env, accountId, null).catch(() => null),
      getAccountHomes(t.env, accountId),
      listVerifiedOrgs(t.env, accountId).catch(() => []),
      listAccountTeams(t.env, accountId).catch(() => []),
      t.env.ACCOUNTS.prepare('SELECT email, access_mode, default_paranoid, auto_delete_archived, host_keys FROM accounts WHERE id = ?')
        .bind(accountId).first<{ email: string | null; access_mode: string | null; default_paranoid: number; auto_delete_archived: number; host_keys: HostKeys }>().catch(() => null),
      t.env.ACCOUNTS.prepare('SELECT DISTINCT provider FROM identities WHERE account_id = ?')
        .bind(accountId).all<{ provider: string }>().catch(() => ({ results: [] })),
      t.env.ACCOUNTS.prepare('SELECT kind, tendril_id, reason, created_at FROM account_notices WHERE account_id = ? ORDER BY created_at DESC LIMIT 25')
        .bind(accountId).all<{ kind: string; tendril_id: string | null; reason: string; created_at: number }>().catch(() => ({ results: [] })),
      listActiveBroadcasts(t.env, { audiences: ['dashboard', 'page_owners'] }).catch(() => ({ broadcasts: [] })),
      listAttention(t.env, accountId).catch(() => []),
    ]);

    const ent = billing?.ent ?? null;
    const subPlanAllowed = Boolean(ent && subdomainPlanAllowed(ent));
    const cached = await ownedPageSummaries(t.env, accountId, active.pages.map(p => p.id));
    const pages = await Promise.all(active.pages.map(async p => {
      let summary: Record<string, unknown> | null = cached.get(p.id) ?? null;
      try {
        if (!summary) {
          const res = await t.env.TENDRIL.get(t.env.TENDRIL.idFromName(p.id)).fetch(new Request('https://tendril.internal/account/summary', {
            headers: { 'x-account-id': accountId, 'x-tendril-summary-backfill': '1' }, signal: AbortSignal.timeout(3000),
          }));
          if (res.ok) summary = await res.json() as Record<string, unknown>;
        }
        if (summary) {
          const sub = typeof summary.subdomain === 'string' ? summary.subdomain : null;
          const semantic = isSemanticPageSubdomain(sub, p.id);
          summary.subdomain_semantic = semantic;
          summary.subdomain_paused = Boolean(sub && !semantic && !subPlanAllowed);
        }
      } catch { /* unavailable page must not block overview */ }
      return {
        ...p,
        grants: [...(grantsMap.get(p.id) ?? [])].sort(),
        summary,
      };
    }));

    const shared = sharedRaw.map(p => ({
      ...p,
      open_url: `${origin}/auth/page?tendril=${encodeURIComponent(p.id)}&bare=1`,
    }));

    const grants: Record<string, string[]> = {};
    for (const [pageId, set] of grantsMap.entries()) grants[pageId] = [...set].sort();

    return json({
      serviceOrigin: origin,
      pageBaseDomain: t.env.PAGE_BASE_DOMAIN || 'tendriller.dev',
      starterPrompt: starterAgentPrompt(origin),
      account: {
        id: accountId,
        accessMode: acctRow?.access_mode ?? null,
        // Whether the host may keep keys to Home and the private pages: kept, leaving or none (host-keys.ts)
        hostKeys: acctRow?.host_keys ?? 'kept',
        email: acctRow?.email ?? null,
        // What to call an account that signed in without an address
        name: (await accountName(t.env, accountId)).suggested,
        planName: billing?.planName ?? 'Free',
        planId: billing?.plan ?? 'free',
        unlimitedHost: Boolean(billing?.unlimitedHost),
        serviceUnlimited: Boolean(billing?.serviceUnlimited),
        inGracePeriod: Boolean(billing?.inGracePeriod),
        graceUntil: billing?.subscription?.graceUntil ?? null,
        defaultParanoid: Boolean(acctRow?.default_paranoid),
        autoDeleteArchived: Boolean(acctRow?.auto_delete_archived),
        subdomainAllowed: Boolean(ent && subdomainPlanAllowed(ent)),
        subdomainUsed: billing?.usage.subdomains ?? 0,
        subdomainLimit: ent ? (ent.unlimitedHost ? null : ent.quotas.customSubdomains) : 0,
        customDomainAllowed: Boolean(ent && (ent.unlimitedHost || ent.quotas.customDomain)),
        customDomainUsed: billing?.usage.customDomains ?? 0,
        customDomainLimit: ent ? (ent.unlimitedHost ? null : ent.quotas.customDomains) : 0,
        linkedProviders: (linkedRows.results ?? []).map(r => r.provider).sort(),
        providersConfigured: {
          github: Boolean(t.env.GITHUB_CLIENT_ID && t.env.GITHUB_CLIENT_SECRET),
          google: Boolean(t.env.GOOGLE_CLIENT_ID && t.env.GOOGLE_CLIENT_SECRET),
        },
        limits: {
          activePages: limits.activePages,
          residents: limits.residents,
          agents: ent?.quotas.agents ?? null,
          storageBytes: ent?.quotas.storageBytes ?? null,
          mcpPages: ent?.quotas.mcpPages ?? null,
          mcpCallsPerMonth: ent?.quotas.mcpCallsPerMonth ?? null,
          mediaBytesPerMonth: ent?.quotas.mediaBytesPerMonth ?? null,
        },
        usage: {
          ...usage,
          agents: billing?.usage.agents ?? agents.length,
          mcpPages: billing?.usage.mcpPages ?? 0,
          mcpCalls: billing?.usage.mcpCalls ?? 0,
          mediaBytes: billing?.usage.mediaBytes ?? 0,
          storageBytes: billing?.usage.storageBytes ?? usage.storage.used ?? 0,
          activeStorageBytes: billing?.usage.activeStorageBytes ?? usage.storage.active ?? 0,
          archivedStorageBytes: billing?.usage.archivedStorageBytes ?? usage.storage.archived ?? 0,
          archivedHostDataPages: billing?.usage.archivedHostDataPages ?? usage.storage.archivedHostDataPages ?? 0,
          resetsAt: billing?.usage.resetsAt ?? null,
        },
      },
      billing: billing ? {
        plan: billing.plan,
        billingPlan: billing.billingPlan,
        planName: billing.planName,
        tagline: billing.tagline,
        unlimitedHost: billing.unlimitedHost,
        serviceUnlimited: Boolean(billing.serviceUnlimited),
        inGracePeriod: billing.inGracePeriod,
        premiumGrant: billing.premiumGrant,
        subscription: billing.subscription,
        payg: billing.payg,
        checkoutLive: billing.checkoutLive,
        portalLive: billing.portalLive,
      } : null,
      broadcasts: (broadcastFeed.broadcasts ?? []).map(b => b.payload),
      notices: noticesRes.results ?? [],
      attention,
      pendingActions: await listPendingActions(t.env, accountId).catch(() => []),
      homes,
      teams,
      verifiedOrgs,
      pages,
      pagesTotal: active.total,
      pagesNextCursor: active.next_cursor,
      archived: archived.pages,
      archivedTotal: archived.total,
      archivedNextCursor: archived.next_cursor,
      shared,
      agents,
      grants,
    }, 200, HEADERS);
  }

  // ---- Billing & Plan (read: owner + host:read agent; mutations: owner browser only) ----
  if (sub === 'account/billing' && m === 'GET') {
    const acctRow = await t.env.ACCOUNTS.prepare('SELECT email FROM accounts WHERE id = ?').bind(accountId).first<{ email: string | null }>().catch(() => null);
    const data = await getAccountBillingData(t.env, accountId, acctRow?.email ?? null);
    const { ent: _ent, ...safe } = data;
    return json(safe, 200, HEADERS);
  }
  if (sub === 'account/billing/checkout' && m === 'POST') {
    requireOwnerBrowser('Starting a subscription checkout requires your browser session.');
    const body = await readJson(req, 4096);
    const acctRow = await t.env.ACCOUNTS.prepare('SELECT email FROM accounts WHERE id = ?').bind(accountId).first<{ email: string | null }>().catch(() => null);
    const checkout = await startAccountCheckout(t.env, {
      accountId,
      email: acctRow?.email ?? null,
      plan: body.plan,
      interval: body.interval,
      customerIp: req.headers.get('CF-Connecting-IP'),
      returnPath: '/',
    });
    return json({ id: checkout.id, url: checkout.url }, 200, HEADERS);
  }
  if (sub === 'account/billing/portal' && m === 'POST') {
    requireOwnerBrowser('Opening the billing portal requires your browser session.');
    const portal = await startAccountPortal(t.env, accountId, '/');
    return json({ url: portal.customer_portal_url }, 200, HEADERS);
  }
  if (sub === 'account/billing/payg' && m === 'POST') {
    requireOwnerBrowser('Changing pay-as-you-go spend settings requires your browser session.');
    const body = await readJson(req, 4096);
    const updated = await updateAccountPayg(t.env, accountId, body);
    return json({ ok: true, ...updated }, 200, HEADERS);
  }

  // ---- Custom Domains & Subdomains (read + non-financial manage allowed for granted Home agents) ----
  if (sub === 'account/domains' && m === 'GET') {
    return json(await listAccountDomainsData(t.env, accountId), 200, HEADERS);
  }
  if (sub === 'account/domains/subdomains/check' && m === 'GET') {
    const name = url.searchParams.get('name') ?? '';
    const tendrilId = url.searchParams.get('tendril_id');
    return json(await checkSubdomainAvailability(t.env, accountId, name, tendrilId && TENDRIL_ID_RE.test(tendrilId) ? tendrilId : null), 200, HEADERS);
  }
  if (sub === 'account/domains' && m === 'POST') {
    const body = await readJson(req, 4096);
    const created = await connectAccountCustomDomain(t.env, accountId, String(body.tendril_id ?? '').trim(), String(body.hostname ?? ''));
    return json(created, 201, HEADERS);
  }
  if (sub === 'account/domains/verify' && m === 'POST') {
    const body = await readJson(req, 4096);
    const verified = await verifyAccountCustomDomain(t.env, accountId, String(body.hostname ?? ''));
    return json(verified, 200, HEADERS);
  }
  if (sub === 'account/domains/delete' && m === 'POST') {
    const body = await readJson(req, 4096);
    const deleted = await deleteAccountCustomDomain(t.env, accountId, String(body.hostname ?? ''));
    return json(deleted, 200, HEADERS);
  }

  // ---- Connections (Hosted MCP, External OAuth, OAuth Clients) ----
  if (sub === 'account/connections' && m === 'GET') {
    const now = Date.now();
    const [mcpRows, oauthRows, external] = await Promise.all([
      t.env.ACCOUNTS.prepare(`SELECT c.page_id, c.grant_id, c.handle, c.label, g.client_id
        FROM mcp_connections c
        JOIN integration_oauth_grants g ON g.id = c.grant_id
        JOIN tendrils t ON t.id = c.page_id
        WHERE c.account_id = ? AND ${MAY_USE} AND t.state = 'active' AND g.revoked_at IS NULL AND g.expires_at > ?
        ORDER BY c.page_id LIMIT 50`).bind(accountId, now)
        .all<{ page_id: string; grant_id: string; handle: string; label: string; client_id: string }>().catch(() => ({ results: [] })),
      t.env.ACCOUNTS.prepare(
        'SELECT id, client_id, client_name, client_callback, resource, scope, delegation, page_access, expires_at, revoked_at, created_at FROM integration_oauth_grants WHERE account_id = ? ORDER BY created_at DESC LIMIT 100',
      ).bind(accountId)
        .all<{ id: string; client_id: string; client_name: string | null; client_callback: string | null; resource: string; scope: string; delegation: AgentDelegation; page_access: PageAccess; expires_at: number; revoked_at: number | null; created_at: number }>().catch(() => ({ results: [] })),
      mcpListExternalConnections(t.env, accountId).catch(() => ({ connections: [], providers: [] })),
    ]);
    const oauth = await oauthConfig(t.env).catch(() => null);
    return json({
      mcpPages: mcpRows.results ?? [],
      external,
      oauthClients: (oauthRows.results ?? []).map(g => ({
        id: g.id,
        clientId: g.client_id,
        name: clientLabel({ clients: oauth?.clients ?? [] }, g),
        resource: g.resource,
        scope: g.scope,
        delegation: g.delegation ?? 'scoped',
        pageAccess: g.page_access,
        expiresAt: g.expires_at,
        active: g.revoked_at === null && g.expires_at > now,
      })),
    }, 200, HEADERS);
  }
  const pageAccessMatch = /^account\/oauth-clients\/([^/]+)\/pages$/.exec(sub);
  if (pageAccessMatch?.[1] && m === 'POST') {
    requireOwnerBrowser('Choosing which pages an assistant may use requires your browser session.');
    const { access } = await readJson(req, 1024);
    if (!isPageAccess(access)) throw new HttpError(400, 'bad_request', "access must be 'all' or 'picked'");
    const id = decodeURIComponent(pageAccessMatch[1]);
    if (!await setPageAccess(t.env, accountId, id, access, work => t.ctx.waitUntil(work))) throw new HttpError(404, 'not_found', 'No such OAuth authorization');
    return json({ id, pageAccess: access }, 200, HEADERS);
  }
  const oauthDelegationMatch = /^account\/oauth-clients\/([^/]+)\/delegation$/.exec(sub);
  if (oauthDelegationMatch && oauthDelegationMatch[1] && m === 'POST') {
    requireOwnerBrowser('Changing OAuth client delegation requires your browser session.');
    const body = await readJson(req, 1024);
    const delegation = validDelegation(body.delegation);
    const id = decodeURIComponent(oauthDelegationMatch[1]);
    if (!(await setPrincipalDelegation(t.env, accountId, 'mcp', id, delegation))) {
      throw new HttpError(404, 'not_found', 'No such OAuth authorization');
    }
    return json({ id, delegation }, 200, HEADERS);
  }
  const revokeOAuthMatch = /^account\/oauth-clients\/([^/]+)\/revoke$/.exec(sub);
  if (revokeOAuthMatch && revokeOAuthMatch[1] && m === 'POST') {
    requireOwnerOrTrusted('Revoking OAuth clients requires your browser session or a trusted agent.');
    await t.env.ACCOUNTS.prepare(
      'UPDATE integration_oauth_grants SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND account_id = ?',
    ).bind(Date.now(), decodeURIComponent(revokeOAuthMatch[1]), accountId).run();
    return json({ revoked: true, id: revokeOAuthMatch[1] }, 200, HEADERS);
  }
  const revokeExternalMatch = /^account\/connections\/external\/(oc_[a-z2-7]{26})\/revoke$/.exec(sub);
  if (revokeExternalMatch && revokeExternalMatch[1] && m === 'POST') {
    requireOwnerOrTrusted('Revoking external connections requires your browser session or a trusted agent.');
    await revokeOutboundConnection(t.env, accountId, revokeExternalMatch[1]);
    return json({ revoked: true, id: revokeExternalMatch[1] }, 200, HEADERS);
  }

  // ---- Pages Lifecycle, Blueprints, Activity, Subdomains, Forks, Agents ----
  if (sub === 'account/pages/bulk' && m === 'POST') {
    const body = await readJson(req, 16 * 1024);
    const action = typeof body.action === 'string' ? body.action : '';
    if (action === 'free_archived_host_data') {
      requireOwnerOrTrusted('Freeing archived host copies requires your browser session or a trusted agent.');
      const freed = await freeArchivedHostData(t.env, accountId, actor);
      return json({ action, ...freed, usage: await lifecycleUsage(t.env, accountId) }, 200, HEADERS);
    }
    if (['archive', 'delete', 'delete_host_data'].includes(action) && Array.isArray(body.ids) && body.ids.includes(t.tid)) {
      requireOwnerOrTrusted('Archiving or deleting your Personal Home Tendril requires your browser session or a trusted agent.');
    }
    const results = await bulkLifecycle(t.env, accountId, action, body.ids, actor,
      id => removeOwnedPage(t.env, accountId, id));
    return json({ action, results, usage: await lifecycleUsage(t.env, accountId) }, 200, HEADERS);
  }

  // The account's name (docs/MEMBERSHIP.md "Names"): what its devices carry into pages it joins
  if (sub === 'account/name') {
    if (m === 'POST') {
      requireOwnerOrTrusted('Changing your account name requires a signed-in browser or a trusted agent.');
      const body = await readJson(req, 4096);
      if (!validName(body.name)) throw new HttpError(400, 'PAGE_NAME_INVALID', `A name is 1 to ${MAX_NAME} characters, not only spaces.`);
      await setAccountName(t.env, accountId, body.name);
    } else if (m !== 'GET') throw new HttpError(405, 'method_not_allowed', 'GET or POST.');
    return json(await accountName(t.env, accountId), 200, HEADERS);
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
    requireOwnerOrTrusted('Creating an agent join code requires your browser session or a trusted agent.');
    return json(await createJoinCode(t.env, accountId), 201, HEADERS);
  }

  const agentDelegationMatch = /^account\/agents\/(ag_[a-z2-7]{26})\/delegation$/.exec(sub);
  if (agentDelegationMatch && agentDelegationMatch[1] && m === 'POST') {
    requireOwnerBrowser('Changing an agent’s delegation level requires your browser session.');
    const body = await readJson(req, 1024);
    const delegation = validDelegation(body.delegation);
    if (!(await setPrincipalDelegation(t.env, accountId, 'agent', agentDelegationMatch[1], delegation))) {
      throw new HttpError(404, 'not_found', 'No such agent');
    }
    return json({ agent_id: agentDelegationMatch[1], delegation }, 200, HEADERS);
  }

  const revokeMatch = /^account\/agents\/(ag_[a-z2-7]{26})\/revoke$/.exec(sub);
  if (revokeMatch && revokeMatch[1] && m === 'POST') {
    requireOwnerOrTrusted('Revoking an agent requires your browser session or a trusted agent.');
    if (!await revokeAgent(t.env, revokeMatch[1], accountId)) throw new HttpError(404, 'not_found', 'No such agent');
    return json({ revoked: true, agent_id: revokeMatch[1] }, 200, HEADERS);
  }

  const activityMatch = /^account\/t\/([a-z2-7]{12})\/activity$/.exec(sub);
  if (activityMatch && activityMatch[1] && m === 'GET') {
    const owned = await t.env.ACCOUNTS.prepare('SELECT id FROM tendrils WHERE id = ? AND owner_account = ?')
      .bind(activityMatch[1], accountId).first<{ id: string }>();
    if (!owned) throw new HttpError(404, 'not_found', 'Page not found in your account.');
    const res = await t.env.TENDRIL.get(t.env.TENDRIL.idFromName(activityMatch[1])).fetch(new Request('https://tendril.internal/account/activity', {
      headers: { 'x-account-id': accountId },
      signal: AbortSignal.timeout(3000),
    }));
    if (!res.ok) throw new HttpError(res.status, 'activity_unavailable', 'Could not read page activity.');
    return json(await res.json(), 200, HEADERS);
  }

  const grantMatch = /^account\/t\/([a-z2-7]{12})\/agents$/.exec(sub);
  if (grantMatch && grantMatch[1] && m === 'POST') {
    requireOwnerOrTrusted('Changing agent page grants requires your browser session or a trusted agent.');
    const body = await readJson(req, 4096);
    if (typeof body.agent !== 'string' || typeof body.granted !== 'boolean') {
      throw new HttpError(400, 'bad_request', 'Expected { agent, granted }');
    }
    await setAgentGrant(t.env, accountId, body.agent, grantMatch[1], body.granted);
    return json({ page: grantMatch[1], agent: body.agent, granted: body.granted }, 200, HEADERS);
  }

  const subMatch = /^account\/t\/([a-z2-7]{12})\/subdomain$/.exec(sub);
  if (subMatch && subMatch[1] && m === 'POST') {
    const body = await readJson(req, 4096);
    const rawSub = body.subdomain === undefined || body.subdomain === null ? null : typeof body.subdomain === 'string' ? body.subdomain : null;
    const result = await setPageSubdomain(t.env, accountId, subMatch[1], rawSub, actor, {
      reassign: body.reassign === true,
      swap: body.swap === true,
    });
    return json(result, 200, HEADERS);
  }

  const forkMatch = /^account\/t\/([a-z2-7]{12})\/fork$/.exec(sub);
  if (forkMatch && forkMatch[1] && m === 'POST') {
    const body = await readJson(req, 4096).catch(() => ({}));
    const name = isPlainObject(body) && typeof body.name === 'string' && body.name.trim() ? body.name.trim() : undefined;
    const created = await allocateFork(t.env, forkMatch[1], { accountId, name });
    return json(created, 201, HEADERS);
  }

  // A page's log as Home manages it: who holds access, central access, and the log service's
  // signed calls Home makes as the page's Home keyring (log-service.ts `handleOwnerLogProxy`)
  const logMatch = /^account\/t\/([a-z2-7]{12})\/log\/([a-zA-Z-]{1,40})$/.exec(sub);
  if (logMatch && logMatch[1] && logMatch[2]) {
    if (m !== 'GET' && m !== 'HEAD') requireOwnerBrowser('Changing access to a page requires your browser session.');
    const owned = await t.env.ACCOUNTS.prepare('SELECT 1 AS ok FROM tendrils WHERE id = ? AND owner_account = ?')
      .bind(logMatch[1], accountId).first();
    if (!owned) throw new HttpError(404, 'not_found', 'Page not found.');
    const body = m === 'GET' || m === 'HEAD' ? undefined : await req.arrayBuffer();
    if (body && body.byteLength > HOME_PROXY_MAX_BODY_BYTES) throw new HttpError(413, 'too_large', 'Request too large');
    const reqUrl = new URL(req.url);
    const res = await t.env.TENDRIL.get(t.env.TENDRIL.idFromName(logMatch[1])).fetch(new Request(`https://tendril.internal/account/log/${logMatch[2]}${reqUrl.search}`, {
      method: m,
      headers: {
        ...(req.headers.get('Content-Type') ? { 'Content-Type': req.headers.get('Content-Type')! } : {}),
        ...(req.headers.get('Accept') ? { Accept: req.headers.get('Accept')! } : {}),
        'x-account-id': accountId,
      },
      ...(body ? { body } : {}),
    }));
    return new Response(res.body, { status: res.status, headers: { 'Content-Type': res.headers.get('Content-Type') ?? 'application/json', ...HEADERS } });
  }

  const inviteMatch = /^account\/t\/([a-z2-7]{12})\/invite$/.exec(sub);
  if (inviteMatch && m === 'POST') {
    requireOwnerOrTrusted('Creating share invitations requires your browser session or a trusted agent.');
    const pageId = inviteMatch[1]!;
    const owned = await t.env.ACCOUNTS.prepare('SELECT 1 AS ok FROM tendrils WHERE id = ? AND owner_account = ?')
      .bind(pageId, accountId).first();
    if (!owned) throw new HttpError(404, 'not_found', 'Page not found.');
    const body = await readJson(req, 4096);
    const role = body.role === 'display' ? 'display' : 'guest';
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 100) || undefined : undefined;
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() || undefined : undefined;
    const res = await t.env.TENDRIL.get(t.env.TENDRIL.idFromName(pageId)).fetch(new Request('https://tendril.internal/account/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-account-id': accountId },
      body: JSON.stringify({ role, ...(label ? { label } : {}), ...(email ? { email } : {}), ...(body.keys === undefined ? {} : { keys: body.keys }) }),
    }));
    const data = await res.json().catch(() => ({}));
    return json(data, res.status, HEADERS);
  }

  const delMatch = /^account\/t\/([a-z2-7]{12})\/delete$/.exec(sub);
  if (delMatch && delMatch[1] && m === 'POST') {
    if (delMatch[1] === t.tid) {
      requireOwnerOrTrusted('Deleting your Personal Home Tendril requires your browser session or a trusted agent.');
    }
    await removeOwnedPage(t.env, accountId, delMatch[1]);
    return json({ deleted: true, id: delMatch[1] }, 200, HEADERS);
  }

  if (sub === 'account/teams' || sub.startsWith('account/teams/')) {
    if (m !== 'GET' && m !== 'HEAD') {
      requireOwnerOrTrusted('Managing teams requires your signed-in browser session or a trusted agent.');
    }
    return dispatchTeamsAction(t.env, req, sub.slice('account/'.length), accountId);
  }

  const transferMatch = /^account\/t\/([a-z2-7]{12})\/transfer-team$/.exec(sub);
  if (transferMatch && m === 'POST') {
    requireOwnerOrTrusted('Transferring a page to a team requires your browser session or a trusted agent.');
    const body = await readJson(req, 4096);
    if (!isPlainObject(body) || typeof body.teamSlug !== 'string' || !body.teamSlug.trim()) {
      throw new HttpError(400, 'team_slug_required', 'Provide a target teamSlug.');
    }
    const result = await transferPageToTeam(t.env, accountId, transferMatch[1]!, body.teamSlug.trim(), {
      path: typeof body.path === 'string' && body.path.trim() ? body.path.trim() : undefined,
      kind: body.kind === 'template' ? 'template' : 'page',
    });
    return json(result, 200, HEADERS);
  }

  if (sub === 'account/home' && m === 'POST') {
    requireOwnerOrTrusted('Changing Home Tendril pointers requires your browser session or a trusted agent.');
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
    requireOwnerOrTrusted('Provisioning a Home Tendril requires your browser session or a trusted agent.');
    const body = await readJson(req, 4096).catch(() => ({}));
    const name = isPlainObject(body) && typeof body.name === 'string' ? body.name.trim() : undefined;
    const org = isPlainObject(body) && typeof body.org === 'string' && body.org.trim() ? body.org.trim() : null;
    const replaceExisting = isPlainObject(body) && (body.replace === true || body.replaceExisting === true);
    const created = await provisionHomeWithSteward(t.env, { accountId, name, org, replaceExisting });
    return json(created, 201, HEADERS);
  }

  if (sub === 'account/delete' && m === 'POST') {
    requireOwnerBrowser('Deleting your account requires your browser session.');
    const body = await readJson(req, 4096);
    await deleteAccountWithChecks(t.env, accountId, typeof body.confirm === 'string' ? body.confirm : '');
    return json({ deleted: true }, 200, HEADERS);
  }

  throw new HttpError(404, 'not_found');
}

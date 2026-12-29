/**
 * Named page subdomains (`<name>.<PAGE_BASE_DOMAIN>`) for paid plans (Pro, Team, Self-Hosted).
 *
 * Keeps each page's immutable 12-char `tendril_id` intact as a fallback alias so existing devices
 * with local-first Chronolog state are never stranded and downgrades stay non-destructive.
 */
import type { Env } from "./env";
import { HttpError } from "./http";
import { TENDRIL_ID_RE } from "./ids";
import { cachedAccountEntitlements, getAccountEntitlements, quotaError, type AccountEntitlements } from "./billing/entitlements";
import { accountCanManageTeamPage } from "./teams";
import { heldForAnother } from "./released-names";
import { coloRead, coloWrite } from "./colo-cache";
import { TtlCache } from "./isolate-cache";
import { barePageUrl, pageHostForLabel, parsePageHostLabel, publicBase } from "./urls";

export interface PageSubdomainRow {
  subdomain: string;
  account_id: string;
  tendril_id: string;
  created_at: number;
  updated_at: number;
}

export interface SubdomainUpdateResult {
  id: string;
  subdomain: string | null;
  page_url: string;
  /** First-open link for the new address (`openPageUrl`). */
  open_url?: string;
  bare_url: string;
  fallback_page_url: string;
  fallback_bare_url: string;
  /** Set when the subdomain was atomically moved/swapped from another page in the same account. */
  previous_tendril_id?: string | null;
  /** Set when two pages swapped their subdomains atomically (the subdomain moved onto `previous_tendril_id`). */
  swapped_subdomain?: string | null;
}

export interface SetSubdomainOptions {
  /** Atomically move the subdomain from another page owned by the same account. */
  reassign?: boolean;
  /** When moving a subdomain onto a page that already has one, atomically swap the two names instead of clearing the target's old name. */
  swap?: boolean;
  /** Optional authorization hook checked before displacing another page (e.g. verifying an agent has `host:manage` on that page). */
  authorizeDisplacedPage?: (previousTendrilId: string) => Promise<void>;
}

/** DNS-safe lowercase label, 3..45 chars (leaves room for `--p-<12hex>` branch preview suffix within 63-char DNS label limit). */
export const PAGE_SUBDOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{1,43}[a-z0-9])$/;

const RESERVED_SUBDOMAINS = new Set([
  "www",
  "api",
  "app",
  "auth",
  "admin",
  "billing",
  "blog",
  "cdn",
  "chat",
  "cloud",
  "console",
  "cookbooks",
  "dashboard",
  "dev",
  "docs",
  "help",
  "home",
  "login",
  "mail",
  "mcp",
  "oauth",
  "pages",
  "portal",
  "pricing",
  "preview",
  "relay",
  "root",
  "self-host",
  "staging",
  "static",
  "status",
  "support",
  "system",
  "tendril",
  "tendriller",
  "test",
  "webhooks",
  "ws",
]);

/** Whether an account's active plan permits named page subdomains. */
export function subdomainPlanAllowed(ent: Pick<AccountEntitlements, "unlimitedHost" | "quotas">): boolean {
  return ent.unlimitedHost || ent.quotas.customSubdomains === null || ent.quotas.customSubdomains > 0;
}

/**
 * True when `subdomain` is a collision-free semantic label tied to `tendrilId` (`<slug>-<id4>`,
 * e.g. `tendriller-hub-ij6v`). Semantic labels are free on every tier and never consume paid
 * vanity-subdomain slots, while un-suffixed vanity names remain Pro/Team/Self-Hosted.
 */
export function isSemanticPageSubdomain(subdomain: string | null | undefined, tendrilId: string): boolean {
  if (!subdomain || !TENDRIL_ID_RE.test(tendrilId)) return false;
  const suffix = `-${tendrilId.slice(0, 4)}`;
  return subdomain.endsWith(suffix) && subdomain.length >= suffix.length + 2;
}

/** Derive a DNS-safe semantic subdomain `<slug>-<id4>` from a page slug/name and tendril ID. */
export function semanticPageSubdomain(rawLabel: string | null | undefined, tendrilId: string, env: Env): string | null {
  if (!rawLabel || !TENDRIL_ID_RE.test(tendrilId)) return null;
  const slug = rawLabel
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  if (slug.length < 2) return null;
  const candidate = `${slug}-${tendrilId.slice(0, 4)}`;
  return normalizePageSubdomain(candidate, env);
}

/** Validate and normalize a user- or agent-supplied page subdomain label. Returns null if invalid or reserved. */
export function normalizePageSubdomain(raw: string, env: Env): string | null {
  const slug = raw.trim().toLowerCase();
  if (!PAGE_SUBDOMAIN_RE.test(slug)) return null;
  // Disallow consecutive hyphens (blocks punycode `xn--` and branch preview `--p-...` suffixes).
  if (slug.includes("--")) return null;
  if (RESERVED_SUBDOMAINS.has(slug) || slug.startsWith("preview-")) return null;

  // Never allow colliding with the service host's own label when both share PAGE_BASE_DOMAIN.
  const pageBase = (env.PAGE_BASE_DOMAIN || "").toLowerCase();
  if (pageBase) {
    try {
      const serviceHost = new URL(publicBase(env)).hostname.toLowerCase();
      if (serviceHost.endsWith("." + pageBase)) {
        const serviceLabel = serviceHost.slice(0, -(pageBase.length + 1));
        if (serviceLabel === slug) return null;
      }
    } catch { /* ignore */ }
  }
  return slug;
}

/**
 * Routing lookups for `<label>.<PAGE_BASE_DOMAIN>`. Nearly every page request on
 * the standard pages domain is for a 12-character page ID, which is a miss here,
 * so absent labels are cached as well. A name that is found is also shared with
 * the data center's other isolates for 10 seconds (colo-cache.ts). Revocation
 * window: another isolate keeps routing a released or moved name to its previous
 * page for at most 30 seconds, and a newly claimed name may stay unresolved there
 * for at most 10 seconds.
 * The page's Durable Object still authenticates every request it receives.
 */
const subdomainRows = new TtlCache<PageSubdomainRow | null>(20_000, 10_000, 2048);
const SHARED_ROW_TTL_MS = 10_000;
/** When this isolate last changed a binding: a shared row from before then may be the old one. */
let bindingsChangedAt = 0;

/** Cached routing row for a named page label (absent labels are cached too). */
export async function lookupSubdomainLabel(env: Env, label: string): Promise<PageSubdomainRow | null> {
  if (!env.ACCOUNTS) return null;
  const accounts = env.ACCOUNTS;
  return subdomainRows.get(label, async () => {
    const at = Date.now();
    const shared = await coloRead<PageSubdomainRow>(env, `name:${label}`, at);
    if (shared && shared.at > bindingsChangedAt) return shared.value;
    // A failed read is not cached as an absence.
    const row = await accounts.prepare(
      "SELECT subdomain, account_id, tendril_id, created_at, updated_at FROM page_subdomains WHERE subdomain = ?",
    ).bind(label).first<PageSubdomainRow>();
    if (row) await coloWrite(env, `name:${label}`, row, at, at + SHARED_ROW_TTL_MS);
    return row;
  }, accounts).catch(() => null);
}

/** Look up an active named subdomain for an incoming Worker request on `*.<PAGE_BASE_DOMAIN>`. */
export async function resolveSubdomainRequest(
  url: URL,
  env: Env,
): Promise<{ record: PageSubdomainRow; host: string; entitlementOk: boolean } | null> {
  const label = parsePageHostLabel(url, env);
  if (!label) return null;
  const row = await lookupSubdomainLabel(env, label);
  if (!row) return null;
  const semantic = isSemanticPageSubdomain(row.subdomain, row.tendril_id);
  const ent = semantic ? null : await cachedAccountEntitlements(env, row.account_id).catch(() => null);
  const entitlementOk = semantic || Boolean(ent && subdomainPlanAllowed(ent));
  return { record: row, host: url.hostname.toLowerCase(), entitlementOk };
}

/** List all named subdomains owned by an account. */
export async function listAccountSubdomains(env: Env, accountId: string): Promise<PageSubdomainRow[]> {
  if (!env.ACCOUNTS) return [];
  const res = await env.ACCOUNTS.prepare(
    "SELECT subdomain, account_id, tendril_id, created_at, updated_at FROM page_subdomains WHERE account_id = ? ORDER BY created_at DESC",
  ).bind(accountId).all<PageSubdomainRow>();
  return res.results;
}

/** Fetch the named subdomain bound to a specific page (if any). */
export async function getPageSubdomain(env: Env, tendrilId: string): Promise<PageSubdomainRow | null> {
  if (!env.ACCOUNTS) return null;
  return await env.ACCOUNTS.prepare(
    "SELECT subdomain, account_id, tendril_id, created_at, updated_at FROM page_subdomains WHERE tendril_id = ?",
  ).bind(tendrilId).first<PageSubdomainRow>().catch(() => null);
}

const nameUnavailable = (slug: string) =>
  new HttpError(409, "subdomain_in_use", `The subdomain "${slug}" isn't available. Choose another name.`);

/** Check whether a candidate subdomain name is syntactically valid and free for this account. */
export async function checkSubdomainAvailability(
  env: Env,
  accountId: string | null,
  raw: string,
  excludeTendrilId?: string | null,
): Promise<{ subdomain: string | null; available: boolean; reason?: "invalid" | "in_use"; preview_url?: string }> {
  const slug = normalizePageSubdomain(raw, env);
  if (!slug) {
    return { subdomain: null, available: false, reason: "invalid" };
  }
  if (!env.ACCOUNTS) {
    return { subdomain: slug, available: false, reason: "in_use" };
  }
  const [takenSub, takenId] = await Promise.all([
    env.ACCOUNTS.prepare("SELECT tendril_id FROM page_subdomains WHERE subdomain = ?")
      .bind(slug).first<{ tendril_id: string }>(),
    env.ACCOUNTS.prepare("SELECT id FROM tendrils WHERE id = ?")
      .bind(slug).first<{ id: string }>(),
  ]);
  if (takenSub && takenSub.tendril_id !== excludeTendrilId) {
    return { subdomain: slug, available: false, reason: "in_use" };
  }
  if (takenId && takenId.id !== excludeTendrilId) {
    return { subdomain: slug, available: false, reason: "in_use" };
  }
  if (!takenSub && await heldForAnother(env, slug, accountId, excludeTendrilId ?? null)) {
    return { subdomain: slug, available: false, reason: "in_use" };
  }
  return {
    subdomain: slug,
    available: true,
    preview_url: barePageUrl(env, slug),
  };
}

function planRequiredSubdomainError(env: Env, plan: string): HttpError {
  const origin = publicBase(env);
  return new HttpError(
    402,
    "plan_required",
    "Named page subdomains require a paid plan (Pro or Team) or a self-hosted deployment.",
    {
      quota: "custom_subdomains",
      plan,
      used: 0,
      limit: 0,
      upgradeUrl: `${origin}/dashboard/billing`,
      pricingUrl: `${origin}/pricing`,
      selfHostUrl: `${origin}/self-host`,
    },
  );
}

/** Pre-validate a requested subdomain before allocating a new page (for `POST /api/agent/pages`). */
export async function validateSubdomainForNewPage(
  env: Env,
  accountId: string,
  rawSubdomain: string,
): Promise<string> {
  if (!env.ACCOUNTS) throw new HttpError(503, "unavailable", "Accounts database is not configured");
  const slug = normalizePageSubdomain(rawSubdomain, env);
  if (!slug) {
    throw new HttpError(
      400,
      "invalid_subdomain",
      "Use 3–45 lowercase letters, numbers, or single hyphens (cannot start or end with a hyphen or use reserved names).",
    );
  }
  const ent = await getAccountEntitlements(env, accountId);
  if (!subdomainPlanAllowed(ent)) {
    throw planRequiredSubdomainError(env, ent.plan);
  }
  const [takenSub, takenId, subRows] = await Promise.all([
    env.ACCOUNTS.prepare("SELECT tendril_id FROM page_subdomains WHERE subdomain = ?").bind(slug).first(),
    env.ACCOUNTS.prepare("SELECT id FROM tendrils WHERE id = ?").bind(slug).first(),
    !ent.unlimitedHost && ent.quotas.customSubdomains !== null
      ? env.ACCOUNTS.prepare("SELECT subdomain, tendril_id FROM page_subdomains WHERE account_id = ?").bind(accountId).all<{ subdomain: string; tendril_id: string }>()
      : Promise.resolve(null),
  ]);
  if (takenSub || takenId || await heldForAnother(env, slug, accountId, null)) throw nameUnavailable(slug);
  if (!ent.unlimitedHost && ent.quotas.customSubdomains !== null) {
    const used = (subRows?.results ?? []).filter(r => !isSemanticPageSubdomain(r.subdomain, r.tendril_id)).length;
    if (used >= ent.quotas.customSubdomains) {
      throw quotaError({
        env,
        quota: "custom_subdomains",
        plan: ent.plan,
        used,
        limit: ent.quotas.customSubdomains,
        resetsAt: null,
        message: `Your ${ent.plan} plan includes up to ${ent.quotas.customSubdomains} named page subdomains. Remove an unused subdomain, upgrade, or self-host.`,
        localAlternative: "Your page stays accessible at its default generated URL; remove an unused named subdomain to free a slot.",
      });
    }
  }
  return slug;
}

/**
 * Assign, rename, reassign/swap, or remove (`rawSubdomain = null | ""`) a page's named subdomain.
 * D1 commits the binding and its mirror revision atomically. Failed deliveries are retried by the scheduled Worker.
 */
export async function setPageSubdomain(
  env: Env,
  accountId: string,
  tendrilId: string,
  rawSubdomain: string | null,
  by: string,
  options: SetSubdomainOptions = {},
): Promise<SubdomainUpdateResult> {
  // This isolate observes its own binding changes at once, including on failure paths.
  try { return await updatePageSubdomain(env, accountId, tendrilId, rawSubdomain, by, options); }
  finally { subdomainRows.clear(); bindingsChangedAt = Date.now(); }
}

async function updatePageSubdomain(
  env: Env,
  accountId: string,
  tendrilId: string,
  rawSubdomain: string | null,
  by: string,
  options: SetSubdomainOptions,
): Promise<SubdomainUpdateResult> {
  if (!env.ACCOUNTS) throw new HttpError(503, "unavailable", "Accounts database is not configured");
  if (!TENDRIL_ID_RE.test(tendrilId)) {
    throw new HttpError(400, "invalid_page", "Select a valid page.");
  }

  const [pages, bindings] = await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare("SELECT id, owner_account FROM tendrils WHERE id = ? AND state = 'active'").bind(tendrilId),
    env.ACCOUNTS.prepare("SELECT subdomain, account_id, created_at FROM page_subdomains WHERE tendril_id = ?").bind(tendrilId),
  ]);
  const page = (pages?.results[0] ?? null) as { id: string; owner_account: string | null } | null;
  const existingForPage = (bindings?.results[0] ?? null) as { subdomain: string; account_id: string; created_at: number } | null;
  const canManage = !!page && (page.owner_account === accountId || await accountCanManageTeamPage(env, accountId, tendrilId));
  if (!page || !canManage) throw new HttpError(404, "not_found", "Page not found in your account.");
  const effectiveOwner = page.owner_account ?? accountId;

  // Clearing a subdomain is always permitted (even after a downgrade to Free).
  if (rawSubdomain === null || rawSubdomain.trim() === "") {
    await env.ACCOUNTS.prepare("DELETE FROM page_subdomains WHERE tendril_id = ?")
      .bind(tendrilId).run();
    return await syncSubdomainMirror(env, tendrilId, effectiveOwner, by);
  }

  const slug = normalizePageSubdomain(rawSubdomain, env);
  if (!slug) {
    throw new HttpError(
      400,
      "invalid_subdomain",
      "Use 3–45 lowercase letters, numbers, or single hyphens (cannot start or end with a hyphen or use reserved names).",
    );
  }

  const semantic = isSemanticPageSubdomain(slug, tendrilId);
  const ent = semantic ? null : await getAccountEntitlements(env, accountId);
  if (ent && !subdomainPlanAllowed(ent)) {
    throw planRequiredSubdomainError(env, ent.plan);
  }

  if (existingForPage?.subdomain === slug) {
    return await syncSubdomainMirror(env, tendrilId, effectiveOwner, by);
  }

  const [takenSub, takenId, held] = await Promise.all([
    env.ACCOUNTS.prepare("SELECT tendril_id, account_id, created_at FROM page_subdomains WHERE subdomain = ?")
      .bind(slug).first<{ tendril_id: string; account_id: string; created_at: number }>(),
    env.ACCOUNTS.prepare("SELECT id FROM tendrils WHERE id = ?").bind(slug).first<{ id: string }>(),
    heldForAnother(env, slug, accountId, tendrilId),
  ]);
  if (takenId && takenId.id !== tendrilId) throw nameUnavailable(slug);
  if (!takenSub && held) throw nameUnavailable(slug);

  const canReassign = Boolean(options.reassign || options.swap);
  let displaced: { tendril_id: string; owner: string } | null = null;
  if (takenSub && takenSub.tendril_id !== tendrilId) {
    if (takenSub.account_id !== accountId) throw nameUnavailable(slug);
    if (!canReassign) {
      throw new HttpError(
        409,
        "subdomain_in_use",
        `The subdomain "${slug}" is already assigned to your page ${takenSub.tendril_id}. Pass reassign: true (or use Move in Domains) to move it atomically.`,
        { existing_tendril_id: takenSub.tendril_id, owned_by_account: true },
      );
    }
    // The name's account may have left the team whose page carries it
    const other = await env.ACCOUNTS.prepare("SELECT owner_account FROM tendrils WHERE id = ?").bind(takenSub.tendril_id).first<{ owner_account: string | null }>();
    if (other?.owner_account !== accountId && !await accountCanManageTeamPage(env, accountId, takenSub.tendril_id)) throw nameUnavailable(slug);
    if (options.authorizeDisplacedPage) {
      await options.authorizeDisplacedPage(takenSub.tendril_id);
    }
    displaced = { tendril_id: takenSub.tendril_id, owner: other?.owner_account ?? accountId };
  }

  // Reassigning an existing name or assigning a free semantic `<slug>-<id4>` name never consumes a paid vanity slot.
  // Neither does replacing one's own; a name another administrator of the page's team chose is theirs.
  const existingIsVanity = existingForPage?.account_id === accountId && !isSemanticPageSubdomain(existingForPage.subdomain, tendrilId);
  if (ent && !semantic && !existingIsVanity && !displaced && !ent.unlimitedHost && ent.quotas.customSubdomains !== null) {
    const rows = await env.ACCOUNTS.prepare(
      "SELECT subdomain, tendril_id FROM page_subdomains WHERE account_id = ?",
    ).bind(accountId).all<{ subdomain: string; tendril_id: string }>();
    const used = (rows.results ?? []).filter(r => !isSemanticPageSubdomain(r.subdomain, r.tendril_id)).length;
    if (used >= ent.quotas.customSubdomains) {
      throw quotaError({
        env,
        quota: "custom_subdomains",
        plan: ent.plan,
        used,
        limit: ent.quotas.customSubdomains,
        resetsAt: null,
        message: `Your ${ent.plan} plan includes up to ${ent.quotas.customSubdomains} named page subdomains. Remove an unused subdomain, upgrade, or self-host.`,
        localAlternative: "Your page stays accessible at its default generated URL; remove an unused named subdomain to free a slot.",
      });
    }
  }

  const now = Date.now();
  const swappedSubdomain = displaced && options.swap && existingForPage ? existingForPage.subdomain : null;

  try {
    if (displaced && existingForPage) {
      // Verify both bindings in the same statement that takes over the target page's unique slot.
      const move = env.ACCOUNTS.prepare(`UPDATE OR REPLACE page_subdomains SET tendril_id = ?, updated_at = ?
        WHERE subdomain = ? AND account_id = ? AND tendril_id = ?
          AND EXISTS (SELECT 1 FROM page_subdomains WHERE subdomain = ? AND account_id = ? AND tendril_id = ?)`)
        .bind(tendrilId, now, slug, accountId, displaced.tendril_id, existingForPage.subdomain, accountId, tendrilId);
      const result = swappedSubdomain
        ? (await env.ACCOUNTS.batch([move, env.ACCOUNTS.prepare(
          "INSERT INTO page_subdomains (subdomain, account_id, tendril_id, created_at, updated_at) SELECT ?, ?, ?, ?, ? WHERE changes() = 1",
        ).bind(swappedSubdomain, accountId, displaced.tendril_id, existingForPage.created_at, now)]))[0]
        : await move.run();
      if (!result?.meta.changes) throw new HttpError(409, "subdomain_in_use", "A page name changed concurrently. Retry the request.");
    } else if (displaced) {
      // Atomic move from displaced page -> target page with zero gap.
      const res = await env.ACCOUNTS.prepare(
        "UPDATE page_subdomains SET tendril_id = ?, updated_at = ? WHERE subdomain = ? AND account_id = ? AND tendril_id = ? RETURNING subdomain",
      ).bind(tendrilId, now, slug, accountId, displaced.tendril_id).first();
      if (!res) {
        throw new HttpError(409, "subdomain_in_use", `The subdomain "${slug}" changed concurrently. Retry the request.`);
      }
    } else if (existingForPage) {
      await env.ACCOUNTS.prepare(
        "UPDATE page_subdomains SET subdomain = ?, account_id = ?, updated_at = ? WHERE tendril_id = ?",
      ).bind(slug, accountId, now, tendrilId).run();
    } else {
      await env.ACCOUNTS.prepare(
        "INSERT INTO page_subdomains (subdomain, account_id, tendril_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).bind(slug, accountId, tendrilId, now, now).run();
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    if (String(err).includes("UNIQUE")) {
      throw nameUnavailable(slug);
    }
    throw err;
  }

  const targetResult = await syncSubdomainMirror(env, tendrilId, effectiveOwner, by);
  if (displaced) await syncSubdomainMirror(env, displaced.tendril_id, displaced.owner, by);
  return {
    ...targetResult,
    ...(displaced ? { previous_tendril_id: displaced.tendril_id } : {}),
    ...(swappedSubdomain ? { swapped_subdomain: swappedSubdomain } : {}),
  };
}

/** Bring the page object's copy of its name up to date; it answers only the account that owns the page. */
async function syncSubdomainMirror(env: Env, targetId: string, owner: string, by: string): Promise<SubdomainUpdateResult> {
  const db = env.ACCOUNTS!;
  // Also reconcile an unchanged assignment or an already clear page on explicit retry.
  const [, queued] = await db.batch([
    db.prepare("INSERT OR IGNORE INTO subdomain_mirror_queue (tendril_id) VALUES (?)").bind(targetId),
    db.prepare("SELECT q.revision, s.subdomain FROM subdomain_mirror_queue q LEFT JOIN page_subdomains s USING (tendril_id) WHERE q.tendril_id = ?").bind(targetId),
  ]);
  const binding = (queued?.results[0] ?? null) as { revision: number; subdomain: string | null } | null;
  const stub = env.TENDRIL.get(env.TENDRIL.idFromName(targetId));
  // Another request may already have delivered and acknowledged this revision.
  const path = binding ? "subdomain" : "summary";
  const res = await stub.fetch(new Request(`https://tendril.internal/account/${path}`, {
    method: binding ? "POST" : "GET",
    headers: { "Content-Type": "application/json", "x-account-id": owner },
    ...(binding ? { body: JSON.stringify({ ...binding, by }) } : {}),
  }));
  if (!res.ok) {
    const err = await res.json().catch(() => null) as { error?: { code?: string; message?: string } } | null;
    throw new HttpError(res.status, err?.error?.code ?? "unavailable", err?.error?.message ?? "Could not update page subdomain.");
  }
  if (binding) await db.prepare("DELETE FROM subdomain_mirror_queue WHERE revision = ?").bind(binding.revision).run();
  const result = await res.json() as SubdomainUpdateResult;
  return { id: targetId, subdomain: result.subdomain, page_url: result.page_url, open_url: result.open_url,
    bare_url: result.bare_url, fallback_page_url: result.fallback_page_url, fallback_bare_url: result.fallback_bare_url };
}

export async function reconcileSubdomainMirrors(env: Env): Promise<void> {
  if (!env.ACCOUNTS) return;
  const rows = await env.ACCOUNTS.prepare(
    "SELECT q.tendril_id, q.revision, t.owner_account FROM subdomain_mirror_queue q JOIN tendrils t ON t.id = q.tendril_id WHERE t.owner_account IS NOT NULL ORDER BY q.last_attempt, q.revision LIMIT 24",
  ).all<{ tendril_id: string; revision: number; owner_account: string }>();
  if (rows.results.length === 0) return;
  await env.ACCOUNTS.batch(rows.results.map(row => env.ACCOUNTS!.prepare(
    "UPDATE subdomain_mirror_queue SET last_attempt = ? WHERE revision = ?",
  ).bind(Date.now(), row.revision)));
  await Promise.all(rows.results.map(row => syncSubdomainMirror(env, row.tendril_id, row.owner_account, "subdomain reconciliation")));
}

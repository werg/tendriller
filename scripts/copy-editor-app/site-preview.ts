export interface EsbuildPluginBuild {
  onResolve(opts: { filter: RegExp }, cb: () => { path: string; namespace: string }): void;
  onLoad(opts: { filter: RegExp; namespace?: string }, cb: () => { contents: string; loader: string }): void;
}

export interface EsbuildPlugin {
  name: string;
  setup(build: EsbuildPluginBuild): void;
}

export interface BundleResult {
  outputFiles: Array<{ text: string }>;
  metafile?: { inputs?: Record<string, unknown> };
}

export type BundleFn = (options: {
  stdin: { contents: string; resolveDir: string; loader: 'ts' };
  bundle: boolean;
  format: 'esm';
  write: boolean;
  metafile?: boolean;
  logLevel: 'silent';
  plugins: EsbuildPlugin[];
}) => Promise<BundleResult>;

export interface EditableSitePage {
  group: string;
  path: string;
  label: string;
  vars: Record<string, string>;
  html: string;
}

export interface RenderedEditableSite {
  displayOrigin: string;
  displayHost: string;
  pages: EditableSitePage[];
}

interface PreviewModule {
  landingPage(origin: string, opts: { editable: boolean }): string;
  AGENT_PLATFORMS: Array<{ slug: string; name: string }>;
  agentPlatformHtml(slug: string, origin: string, opts: { editable: boolean }): string;
  agentPlatformIndexHtml(origin: string, opts: { editable: boolean }): string;
  signInBody(next: string, editable: boolean): string;
  renderShell(opts: { title: string; body: string }): string;
  renderPageAuthPromptHtml(opts: { role: string; expected: string | null; editable: boolean }): string;
  renderMissingPageHtml(id: string, editable: boolean): string;
  renderQuotaLimitHtml(msg: string, editable: boolean): string;
  renderPageActivityHtml(opts: Record<string, unknown>): string;
  renderOAuthConnectionsHtml(opts: Record<string, unknown>): string;
  renderPricingPageHtml(opts: Record<string, unknown>): string;
  renderSelfHostPageHtml(origin: string, opts: { editable: boolean }): string;
  renderBillingDashboardHtml(opts: Record<string, unknown>): string;
  PLANS: { free: { quotas: unknown } };
  currentUsagePeriod(now: number): { period: string; resetsAt: number };
  renderCustomDomainsHtml(opts: Record<string, unknown>): string;
  renderConnectionsPageHtml(opts: Record<string, unknown>): string;
  renderPageManagementHtml(opts: Record<string, unknown>): string;
  renderReportPageHtml(opts: { editable: boolean }): string;
  renderStatusPageHtml(opts: Record<string, unknown>): string;
}

export const NODE_PREVIEW_PLUGINS: EsbuildPlugin[] = [
  {
    name: 'stub-worker-and-wasm',
    setup(build) {
      build.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: 'cloudflare:workers', namespace: 'tce-stub' }));
      build.onLoad({ filter: /.*/, namespace: 'tce-stub' }, () => ({
        contents: 'export class DurableObject { constructor() {} }',
        loader: 'js',
      }));
      build.onResolve({ filter: /^module$/ }, () => ({ path: 'module', namespace: 'tce-module-stub' }));
      build.onLoad({ filter: /.*/, namespace: 'tce-module-stub' }, () => ({
        contents: 'export function createRequire() { throw Error("stub"); }',
        loader: 'js',
      }));
      build.onLoad({ filter: /\.wasm$/ }, () => ({
        contents: 'export default null;',
        loader: 'js',
      }));
    },
  },
];

export const SITE_PREVIEW_ENTRY_SOURCE = `
  export { landingPage } from "./server/src/landing.ts";
  export { AGENT_PLATFORMS, agentPlatformHtml, agentPlatformIndexHtml } from "./server/src/agent-platforms.ts";
  export { signInBody } from "./server/src/accounts/auth.ts";
  export { renderShell } from "./server/src/accounts/ui.ts";
  export { renderPageAuthPromptHtml, renderMissingPageHtml, renderQuotaLimitHtml } from "./server/src/accounts/page.ts";
  export { renderPageActivityHtml } from "./server/src/accounts/keys.ts";
  export { renderOAuthConnectionsHtml } from "./server/src/accounts/oauth-connections.ts";
  export { renderPricingPageHtml, renderSelfHostPageHtml, renderBillingDashboardHtml } from "./server/src/billing/routes.ts";
  export { PLANS, currentUsagePeriod } from "./server/src/billing/plans.ts";
  export { renderCustomDomainsHtml } from "./server/src/custom-domains.ts";
  export { renderConnectionsPageHtml } from "./server/src/mcp-gateway.ts";
  export { renderPageManagementHtml, renderPageDeletedHtml } from "./server/src/management.ts";
  export { renderReportPageHtml } from "./server/src/abuse/report.ts";
  export { renderStatusPageHtml } from "./server/src/router.ts";
`;

/**
 * Compiles Tendriller's actual live server renderers from `server/src/*.ts` + `server/src/site-copy.json`
 * and returns the full editable catalog of site pages (public, platform guides, dashboard/account,
 * and page/system flows) so the user can click around and edit copy across the entire project.
 */
export async function renderEditableSitePages({
  repoRoot,
  displayOrigin,
  bundle,
}: {
  repoRoot: string;
  displayOrigin: string;
  bundle: BundleFn;
}): Promise<RenderedEditableSite> {
  const cleanOrigin = displayOrigin.replace(/\/+$/, '');
  const displayHost = new URL(cleanOrigin).host;

  const siteBundle = await bundle({
    stdin: {
      contents: SITE_PREVIEW_ENTRY_SOURCE,
      resolveDir: repoRoot,
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    write: false,
    logLevel: 'silent',
    plugins: NODE_PREVIEW_PLUGINS,
  });
  const bundledFile = siteBundle.outputFiles[0];
  if (!bundledFile) throw new Error('Site preview bundle produced no output.');
  const mod = (await import(
    'data:text/javascript;base64,' + Buffer.from(bundledFile.text).toString('base64')
  )) as PreviewModule;
  const rewriteBrand = (html: string): string =>
    html
      .replaceAll('/sample-page/_tendril/brand/', './brand/')
      .replaceAll('/_tendril/brand/', './brand/');

  const sampleEmail = 'alex@example.com';
  const samplePageId = 'kitchen2026a';
  const samplePage2Id = 'tracker2026b';
  const samplePageUrl = `${cleanOrigin}/sample-page/`;
  const sampleNow = Date.now();
  const samplePeriod = mod.currentUsagePeriod(sampleNow);

  const sampleEntitlements = {
    plan: 'free',
    unlimitedHost: false,
    quotas: mod.PLANS.free.quotas,
    subscription: null,
    inGracePeriod: false,
    paygEnabled: false,
    paygSpendCapCents: 2500,
    usage: {
      period: samplePeriod.period,
      resetsAt: samplePeriod.resetsAt,
      mcpCalls: 42,
      mediaBytes: 120 * 1024 * 1024,
      relayMs: 1_800_000,
    },
    overage: { mediaCents: 0, mcpCents: 0, totalCents: 0, mediaOverageBytes: 0, mcpOverageCalls: 0 },
  };

  const baseVars: Record<string, string> = { host: displayHost, base: cleanOrigin };

  const pages: EditableSitePage[] = [
    // Public pages
    {
      group: 'Public',
      path: '/',
      label: 'Home',
      vars: baseVars,
      html: rewriteBrand(mod.landingPage(cleanOrigin, { editable: true })),
    },
    {
      group: 'Public',
      path: '/pricing',
      label: 'Pricing',
      vars: baseVars,
      html: rewriteBrand(mod.renderPricingPageHtml({ signedIn: false, checkoutLive: true, editable: true })),
    },
    {
      group: 'Public',
      path: '/self-host',
      label: 'Self-host',
      vars: baseVars,
      html: rewriteBrand(mod.renderSelfHostPageHtml(cleanOrigin, { editable: true })),
    },
    {
      group: 'Public',
      path: '/status',
      label: 'Service status',
      vars: baseVars,
      html: rewriteBrand(mod.renderStatusPageHtml({
        mode: 'open',
        broadcasts: [
          {
            kind: 'announcement',
            severity: 'info',
            title: 'Chronolog live across all pages',
            summary: 'Zero-build SQLite-CAS reducers and peer blob recovery are enabled.',
            docs_url: `${cleanOrigin}/changelog.md`,
          },
        ],
        editable: true,
      })),
    },
    {
      group: 'Public',
      path: '/auth',
      label: 'Sign in',
      vars: baseVars,
      html: rewriteBrand(mod.renderShell({ title: 'Sign in', body: mod.signInBody('/dashboard', true) })),
    },

    // Platform guides
    {
      group: 'Platform guides',
      path: '/agents',
      label: 'Platforms index',
      vars: baseVars,
      html: rewriteBrand(mod.agentPlatformIndexHtml(cleanOrigin, { editable: true })),
    },
    ...mod.AGENT_PLATFORMS.map((p) => ({
      group: 'Platform guides',
      path: `/agents/${p.slug}`,
      label: p.name,
      vars: { ...baseVars, name: p.name },
      html: rewriteBrand(mod.agentPlatformHtml(p.slug, cleanOrigin, { editable: true })),
    })),

    // Account & Billing
    {
      group: 'Account & Dashboard',
      path: '/dashboard/billing',
      label: 'Billing & quotas',
      vars: baseVars,
      html: rewriteBrand(mod.renderBillingDashboardHtml({
        accountId: 'acc_sample',
        email: sampleEmail,
        ent: sampleEntitlements,
        pagesUsed: 2,
        residentsUsed: 1,
        agentsUsed: 1,
        mcpPagesUsed: 1,
        storageUsed: 2_780_000,
        checkoutLive: true,
        portalLive: false,
        editable: true,
      })),
    },
    {
      group: 'Account & Dashboard',
      path: '/dashboard/domains',
      label: 'Custom domains (Team)',
      vars: { ...baseVars, pageDomain: displayHost, fallbackTarget: displayHost },
      html: rewriteBrand(mod.renderCustomDomainsHtml({
        allowed: true,
        fallbackTarget: displayHost,
        pageBaseDomain: displayHost,
        domains: [
          {
            hostname: 'tracker.yourteam.com',
            account_id: 'acc_sample',
            tendril_id: samplePage2Id,
            status: 'active',
            cf_hostname_id: null,
            verification_txt_name: null,
            verification_txt_value: null,
            ssl_status: 'active',
            last_error: null,
            created_at: sampleNow - 86_400_000 * 3,
            verified_at: sampleNow - 86_400_000 * 3,
            updated_at: sampleNow - 86_400_000 * 3,
          },
        ],
        availablePages: [{ id: samplePageId }],
        editable: true,
      })),
    },
    {
      group: 'Account & Dashboard',
      path: '/dashboard/domains/upsell',
      label: 'Custom domains (Free upsell)',
      vars: { ...baseVars, pageDomain: displayHost, fallbackTarget: displayHost },
      html: rewriteBrand(mod.renderCustomDomainsHtml({
        allowed: false,
        fallbackTarget: displayHost,
        pageBaseDomain: displayHost,
        domains: [],
        availablePages: [],
        editable: true,
      })),
    },
    {
      group: 'Account & Dashboard',
      path: '/connections',
      label: 'Connections & Assistants',
      vars: baseVars,
      html: rewriteBrand(mod.renderConnectionsPageHtml({
        showMcpSection: true,
        mcpPages: [],
        external: {
          baseOrigin: cleanOrigin,
          connections: [],
          groups: [],
          customProviders: [],
          builtinProviders: [
            { id: 'github', name: 'GitHub', configured: true },
            { id: 'google', name: 'Google', configured: true },
            { id: 'linear', name: 'Linear', configured: false },
            { id: 'notion', name: 'Notion', configured: false },
            { id: 'slack', name: 'Slack', configured: false },
          ],
          editable: true,
        },
        editable: true,
      })),
    },
    {
      group: 'Account & Dashboard',
      path: '/oauth/connections',
      label: 'OAuth clients',
      vars: baseVars,
      html: rewriteBrand(mod.renderOAuthConnectionsHtml({
        grants: [],
        editable: true,
      })),
    },
    {
      group: 'Account & Dashboard',
      path: '/dashboard/activity',
      label: 'Page activity',
      vars: baseVars,
      html: rewriteBrand(mod.renderPageActivityHtml({
        id: samplePageId,
        events: [
          { ts: sampleNow - 18 * 60_000, kind: 'publication', summary: 'Published signed version 4' },
          { ts: sampleNow - 3600_000 * 4, kind: 'admission', summary: 'Admitted browser device' },
        ],
        editable: true,
      })),
    },

    // Page & System flows
    {
      group: 'Page & System flows',
      path: '/_tendril/manage',
      label: 'Page settings (_tendril/manage)',
      vars: baseVars,
      html: rewriteBrand(mod.renderPageManagementHtml({
        tid: samplePageId,
        rawName: 'Kitchen Companion',
        base: '/sample-page/',
        publicBase: cleanOrigin,
        owner: true,
        role: 'owner',
        ownerUrl: samplePageUrl,
        currentVersion: 4,
        lifetime: 'resident',
        tab: 'device',
        pendingGuests: 0,
        primaryAgentId: 'ag_sampleagent0000000000000001',
        rosterAgents: [
          {
            id: 'ag_sampleagent0000000000000001',
            handle: 'atlas',
            bio: 'Personal workspace builder',
            kind: 'workspace',
            is_primary: true,
            origin: 'Created this page',
          },
        ],
        accountAgents: [
          {
            id: 'ag_sampleagent0000000000000001',
            handle: 'atlas',
            bio: 'Personal workspace builder',
            grants: 2,
            checked: true,
          },
        ],
        shareLinks: [],
        versions: [
          { version: 4, message: 'Add hands-free recipe timer' },
          { version: 3, message: 'Initial SQL shopping list' },
        ],
        now: sampleNow,
        editable: true,
      })),
    },
    {
      group: 'Page & System flows',
      path: '/auth/page',
      label: 'Page claim (owner sign-in)',
      vars: baseVars,
      html: rewriteBrand(mod.renderPageAuthPromptHtml({
        role: 'owner',
        expected: sampleEmail,
        editable: true,
      })),
    },
    {
      group: 'Page & System flows',
      path: '/auth/page/guest',
      label: 'Guest invitation sign-in',
      vars: baseVars,
      html: rewriteBrand(mod.renderPageAuthPromptHtml({
        role: 'guest',
        expected: null,
        editable: true,
      })),
    },
    {
      group: 'Page & System flows',
      path: '/auth/page/quota',
      label: 'Page quota limit',
      vars: baseVars,
      html: rewriteBrand(mod.renderQuotaLimitHtml('Your account can keep up to 20 active pages on its current plan.', true)),
    },
    {
      group: 'Page & System flows',
      path: '/auth/page/missing',
      label: 'Missing / retired page',
      vars: { ...baseVars, id: samplePageId },
      html: rewriteBrand(mod.renderMissingPageHtml(samplePageId, true)),
    },
    {
      group: 'Page & System flows',
      path: '/report',
      label: 'Report a page',
      vars: baseVars,
      html: rewriteBrand(mod.renderReportPageHtml({ editable: true })),
    },
  ];

  return { displayOrigin: cleanOrigin, displayHost, pages };
}

/** Canonical Tendriller plan definitions, quotas, and PAYG overage rates. */
import { MB } from "../limits";

export const GB = 1024 * MB;
/** Short uniform host-side publication cache window (current + 2 prior versions). */
export const DEFAULT_VERSION_RETENTION = 3;

export type PlanId = "free" | "pro" | "team" | "unlimited";
export type BillingInterval = "month" | "year";

export interface PlanQuotas {
  doDailyRequests: number | null;
  doDailyRowsRead: number | null;
  doDailyRowsWritten: number | null;
  /** Active pages per account (null = unlimited). Total pages are unlimited; archived pages do not count. */
  activePages: number | null;
  /** Permanent resident pages per account (null = unlimited). */
  residents: number | null;
  /** Account-wide R2 published asset bytes (null = unlimited). */
  storageBytes: number | null;
  /** Per-page R2 + participant storage bytes. */
  pageStorageBytes: number;
  /** Registered workspace agents per account (null = unlimited). */
  agents: number | null;
  /** Approved guests per page (null = unlimited). */
  guestsPerPage: number | null;
  /** Retained publication versions per page (null = unlimited). */
  versionRetention: number | null;
  /** Opted-in hosted MCP pages per account (null = unlimited). */
  mcpPages: number | null;
  /** Monthly hosted MCP calls included (null = unlimited). Waiting for messages is not a call. */
  mcpCallsPerMonth: number | null;
  /** Configurable durable Cloud Agents per account (0 = none, null = unlimited). */
  cloudAgents: number | null;
  /** Whether BYOK frontier LLM keys (Anthropic, OpenAI, Google, OpenRouter, custom) are included. */
  cloudAgentByok: boolean;
  /** Included hosted Workers AI turns per month across all Cloud Agents (null = unlimited; BYOK turns do not draw on this). */
  cloudAgentHostedTurnsPerMonth: number | null;
  /** Included manually addressed coding requests per UTC day on opted-in public demo pages. */
  cloudAgentDailyRequests: number;
  /** PAYG rate: cents per 100 hosted Cloud Agent turns over included allowance. */
  paygCloudTurnsCentsPer100: number;
  /** Per-page encrypted mcp_store byte limit (null = unlimited). */
  mcpStoreBytes: number | null;
  /** QuickJS-NG sandbox CPU timeout for hosted MCP calls. */
  mcpSandboxTimeoutMs: number;
  /** Monthly TURN + SFU media egress bytes included (null = unlimited). */
  mediaBytesPerMonth: number | null;
  /** Whether Cloudflare Realtime SFU multi-party routing is unlocked. */
  sfuEnabled: boolean;
  /** Max concurrent video peers in an SFU room (0 = P2P mesh only). */
  sfuMaxPeers: number;
  /** Max SFU video height hint (0 = P2P mesh only). */
  sfuMaxHeight: number;
  /** Whether opt-in pay-as-you-go metered overage is permitted. */
  paygAllowed: boolean;
  /** PAYG rate: cents per GB of media egress over included allowance. */
  paygMediaCentsPerGb: number;
  /** PAYG rate: cents per 10,000 hosted MCP calls over included allowance. */
  paygMcpCentsPer10k: number;
  /** Whether host-brokered personal wrapped OAuth connections (Issue #136 Tier B personal) are included. */
  hostBrokeredOAuth: boolean;
  /** Whether Team OAuth tie-ins (GitHub Org/Team & Google Workspace group admission, automatic offboarding, and shared page-custody OAuth connections — Issue #136) are included. */
  teamOrgOAuth: boolean;
  /** Whether custom page domains (app.yourteam.com) are included (derived from customDomains !== 0). */
  customDomain: boolean;
  /** Custom page domains per account (0 = not included, null = unlimited). */
  customDomains: number | null;
  /** Named page subdomains (<name>.<PAGE_BASE_DOMAIN>) per account (0 = not included, null = unlimited). */
  customSubdomains: number | null;
}

export interface PlanSpec {
  id: PlanId;
  name: string;
  tagline: string;
  monthlyPriceCents: number;
  yearlyPriceCents: number;
  quotas: PlanQuotas;
}

export const PLANS: Readonly<Record<PlanId, PlanSpec>> = Object.freeze({
  free: {
    id: "free",
    name: "Free",
    tagline: "Everything you need to build and share real local-first apps.",
    monthlyPriceCents: 0,
    yearlyPriceCents: 0,
    quotas: {
      doDailyRequests: 50_000,
      doDailyRowsRead: 20_000_000,
      doDailyRowsWritten: 200_000,
      activePages: 20,
      residents: 20,
      storageBytes: 2 * GB,
      pageStorageBytes: 200 * MB,
      agents: 5,
      guestsPerPage: 10,
      versionRetention: DEFAULT_VERSION_RETENTION,
      mcpPages: 5,
      mcpCallsPerMonth: 10_000,
      cloudAgents: 0,
      cloudAgentByok: false,
      cloudAgentHostedTurnsPerMonth: 0,
      cloudAgentDailyRequests: 0,
      paygCloudTurnsCentsPer100: 0,
      mcpStoreBytes: 100 * MB,
      mcpSandboxTimeoutMs: 1_000,
      mediaBytesPerMonth: 2 * GB, // 2 GB/mo TURN + 4-peer SFU preview trial
      sfuEnabled: true,
      sfuMaxPeers: 4,
      sfuMaxHeight: 480,
      paygAllowed: false,
      paygMediaCentsPerGb: 0,
      paygMcpCentsPer10k: 0,
      hostBrokeredOAuth: false,
      teamOrgOAuth: false,
      customDomain: false,
      customDomains: 0,
      customSubdomains: 0,
    },
  },
  pro: {
    id: "pro",
    name: "Pro",
    tagline: "Custom domains, named subdomains, group video calls, and full hosted MCP.",
    monthlyPriceCents: 1200,
    yearlyPriceCents: 12000,
    quotas: {
      doDailyRequests: 1_000_000,
      doDailyRowsRead: 100_000_000,
      doDailyRowsWritten: 1_000_000,
      activePages: 100,
      residents: 100,
      storageBytes: 25 * GB,
      pageStorageBytes: 500 * MB,
      agents: 25,
      guestsPerPage: 50,
      versionRetention: 15,
      mcpPages: 100,
      mcpCallsPerMonth: 250_000,
      cloudAgents: 3,
      cloudAgentByok: true,
      cloudAgentHostedTurnsPerMonth: 500,
      cloudAgentDailyRequests: 50,
      paygCloudTurnsCentsPer100: 200, // $2.00 per 100 hosted turns
      mcpStoreBytes: 500 * MB,
      mcpSandboxTimeoutMs: 2_000,
      mediaBytesPerMonth: 100 * GB,
      sfuEnabled: true,
      sfuMaxPeers: 12,
      sfuMaxHeight: 720,
      paygAllowed: true,
      paygMediaCentsPerGb: 10, // $0.10/GB
      paygMcpCentsPer10k: 200, // $2.00 per 10k calls
      hostBrokeredOAuth: true,
      teamOrgOAuth: false,
      customDomain: true,
      customDomains: 3,
      customSubdomains: 25,
    },
  },
  team: {
    id: "team",
    name: "Team",
    tagline: "Team sign-in, larger video rooms, high-volume hosted MCP, and up to 25 custom domains.",
    monthlyPriceCents: 4900,
    yearlyPriceCents: 48000,
    quotas: {
      doDailyRequests: 5_000_000,
      doDailyRowsRead: 400_000_000,
      doDailyRowsWritten: 4_000_000,
      activePages: 1000,
      residents: 1000,
      storageBytes: 150 * GB,
      pageStorageBytes: 1 * GB,
      agents: 100,
      guestsPerPage: 250,
      versionRetention: 30,
      mcpPages: 1000,
      mcpCallsPerMonth: 1_000_000,
      cloudAgents: 15,
      cloudAgentByok: true,
      cloudAgentHostedTurnsPerMonth: 2_500,
      cloudAgentDailyRequests: 200,
      paygCloudTurnsCentsPer100: 150, // $1.50 per 100 hosted turns
      mcpStoreBytes: 2 * GB,
      mcpSandboxTimeoutMs: 3_000,
      mediaBytesPerMonth: 300 * GB,
      sfuEnabled: true,
      sfuMaxPeers: 50,
      sfuMaxHeight: 1080,
      paygAllowed: true,
      paygMediaCentsPerGb: 8, // $0.08/GB
      paygMcpCentsPer10k: 150, // $1.50 per 10k calls
      hostBrokeredOAuth: true,
      teamOrgOAuth: true,
      customDomain: true,
      customDomains: 25,
      customSubdomains: 100,
    },
  },
  unlimited: {
    id: "unlimited",
    name: "Self-Hosted",
    tagline: "Unlimited quotas on your own machine or Cloudflare account.",
    monthlyPriceCents: 0,
    yearlyPriceCents: 0,
    quotas: {
      doDailyRequests: null,
      doDailyRowsRead: null,
      doDailyRowsWritten: null,
      activePages: null,
      residents: null,
      storageBytes: null,
      pageStorageBytes: 1 * GB,
      agents: null,
      guestsPerPage: null,
      versionRetention: DEFAULT_VERSION_RETENTION,
      mcpPages: null,
      mcpCallsPerMonth: null,
      cloudAgents: null,
      cloudAgentByok: true,
      cloudAgentHostedTurnsPerMonth: null,
      cloudAgentDailyRequests: 200,
      paygCloudTurnsCentsPer100: 0,
      mcpStoreBytes: null,
      mcpSandboxTimeoutMs: 3_000,
      mediaBytesPerMonth: null,
      sfuEnabled: true,
      sfuMaxPeers: 50,
      sfuMaxHeight: 1080,
      paygAllowed: false,
      paygMediaCentsPerGb: 0,
      paygMcpCentsPer10k: 0,
      hostBrokeredOAuth: true,
      teamOrgOAuth: true,
      customDomain: true,
      customDomains: null,
      customSubdomains: null,
    },
  },
});

export function isPlanId(value: unknown): value is PlanId {
  return value === "free" || value === "pro" || value === "team" || value === "unlimited";
}

export function planSpec(plan: PlanId): PlanSpec {
  return PLANS[plan] ?? PLANS.free;
}

/** Monthly UTC period key (`YYYY-MM`) and its next reset timestamp (ISO string). */
export function currentUsagePeriod(now = Date.now()): { period: string; resetsAt: string } {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const period = `${year}-${String(month + 1).padStart(2, "0")}`;
  const resetsAt = new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)).toISOString();
  return { period, resetsAt };
}

/** The period before this one. */
export function previousUsagePeriod(now = Date.now()): string {
  const date = new Date(now);
  return currentUsagePeriod(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1)).period;
}

/** An account's own monthly allowances, where they differ from its plan's (`accounts`). */
export interface AllowanceOverrides {
  readonly media_bytes_cap?: number | null;
  readonly mcp_call_cap?: number | null;
  readonly cloud_agent_turn_cap?: number | null;
}

/** Estimate accrued PAYG overage spend in integer cents (rounded up to whole cents), past what the account has included. */
export function estimateOverageCents(
  plan: PlanId,
  usage: { mediaBytes: number; mcpCalls: number; cloudAgentTurns?: number },
  own: AllowanceOverrides = {},
): { mediaCents: number; mcpCents: number; cloudTurnCents: number; totalCents: number; mediaOverageBytes: number; mcpOverageCalls: number; cloudOverageTurns: number } {
  const q = planSpec(plan).quotas;
  if (!q.paygAllowed) {
    return { mediaCents: 0, mcpCents: 0, cloudTurnCents: 0, totalCents: 0, mediaOverageBytes: 0, mcpOverageCalls: 0, cloudOverageTurns: 0 };
  }
  const past = (used: number, included: number | null): number => included === null ? 0 : Math.max(0, used - included);
  const mediaOverageBytes = past(usage.mediaBytes, own.media_bytes_cap ?? q.mediaBytesPerMonth);
  const mcpOverageCalls = past(usage.mcpCalls, own.mcp_call_cap ?? q.mcpCallsPerMonth);
  const cloudOverageTurns = past(usage.cloudAgentTurns ?? 0, own.cloud_agent_turn_cap ?? q.cloudAgentHostedTurnsPerMonth);
  const mediaCents = mediaOverageBytes > 0 ? Math.ceil((mediaOverageBytes / GB) * q.paygMediaCentsPerGb) : 0;
  const mcpCents = mcpOverageCalls > 0 ? Math.ceil((mcpOverageCalls / 10_000) * q.paygMcpCentsPer10k) : 0;
  const cloudTurnCents = cloudOverageTurns > 0 && q.paygCloudTurnsCentsPer100 > 0
    ? Math.ceil((cloudOverageTurns / 100) * q.paygCloudTurnsCentsPer100)
    : 0;
  return { mediaCents, mcpCents, cloudTurnCents, totalCents: mediaCents + mcpCents + cloudTurnCents, mediaOverageBytes, mcpOverageCalls, cloudOverageTurns };
}

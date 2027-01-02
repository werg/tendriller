// Worker environment shared by the service routes and per-tendril objects.
import type { WorkersAiBinding } from './cloud-agents/types';
import type { ShellRunnerBinding } from './shell/lane';

export interface Env {
  TENDRIL: DurableObjectNamespace;
  AGENT_HUB: DurableObjectNamespace;
  CLOUD_AGENT?: DurableObjectNamespace;
  ACCOUNTS: D1Database;
  CREATE_RATE?: RateLimit;
  AGENT_RATE?: RateLimit;
  PAGE_RATE: RateLimit;
  ACCOUNT_RATE: RateLimit;
  AI?: WorkersAiBinding;
  /** Runs a page's shell for hosted connections (src/shell/runner.ts). Without it they are told to run commands on a device. */
  SHELL_RUNNER?: ShellRunnerBinding;
  /** Exact public page IDs, added by the operator after the current owner's explicit opt-in. */
  CLOUD_AGENT_PAGE_IDS?: string;
  /** Operator-funded test pages within the allowlist. No changes to account entitlements. */
  CLOUD_AGENT_TRIAL_PAGE_IDS?: string;
  /** Subset with explicit owner consent to allow signed-in Free participants to use the page quota. */
  CLOUD_AGENT_SPONSORED_PAGE_IDS?: string;
  AUTH_RATE?: RateLimit;
  FAILED_AUTH_RATE?: RateLimit;
  REPORT_RATE?: RateLimit;
  /** Shared image nodes and uploads, per requester address (docs/design/SHARED_OS_IMAGE.md). */
  SHARED_RATE?: RateLimit;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  PUBLIC_BASE: string;
  /** Optional public deployment label; discovery otherwise displays its own host. */
  SERVICE_ENVIRONMENT?: string;
  /** Optional public source checkpoint for this deployed Worker (40 lowercase hex). */
  SERVICE_SOURCE_COMMIT?: string;
  /** Public complete release composition identity (64 lowercase SHA-256 hex). */
  SERVICE_COMPOSITION_ID?: string;
  PAGE_BASE_DOMAIN: string;
  /**
   * Hostname of the approval window's own origin, with a passkey identity of its own (webcat-host.ts). Needs a
   * `custom_domain` route. It can't be changed later: the passkeys of the old host sign nothing on the new one.
   * Unset: the window is on the service's origin.
   */
  APPROVAL_HOST?: string;
  /** What browsers do about scripts that aren't the platform's: `report` (the default) or `enforce` (contract/waict.ts). */
  WAICT_MODE?: string;
  /** Seconds for which browsers hold this host to that. Default 0; above it they want a transparency proof, which there isn't yet. */
  WAICT_MAX_AGE?: string;
  /** 64 hex: signs the relay gateway's daily keys (relay/gateway.ts, scripts/relay-key.ts). Without it the service has no gateway. */
  RELAY_GATEWAY_KEY?: string;
  /** Optional preview suffix in the page's DNS label, e.g. --p-0123456789ab. */
  PAGE_HOST_SUFFIX?: string;
  BRANCH_PREVIEW_SHA?: string;
  BRANCH_PREVIEW_BRANCH?: string;
  PUBLIC_CREATIONS_PER_HOUR?: string;
  /** Optional per-IP daily anonymous creation cap (defaults to 30; raised by local E2E harnesses). */
  CREATION_IP_DAILY_LIMIT?: string;
  DO_GLOBAL_DAILY_REQUESTS?: string;
  DO_GLOBAL_DAILY_ROWS_READ?: string;
  DO_GLOBAL_DAILY_ROWS_WRITTEN?: string;
  PUBLIC_UNCLAIMED_CAP?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** Branding (brand.ts); unset keeps Tendriller's. */
  BRAND_NAME?: string;
  /** What people call a page, one word (`dub`); unset: Tendril. */
  BRAND_PAGE_WORD?: string;
  BRAND_ASSET_BASE?: string;
  BRAND_SUPPORT_URL?: string;
  BRAND_TERMS_URL?: string;
  BRAND_PRIVACY_URL?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Loopback-only passwordless local dev sign-in ("1"). Ignored on non-loopback origins. */
  LOCAL_DEV_AUTH?: string;
  /** Optional self-hosted passphrase hash (`pbkdf2_sha256$iterations$salt$derived`). */
  LOCAL_PASSWORD_HASH?: string;
  /** Email identity for `LOCAL_PASSWORD_HASH` (and default email for `LOCAL_DEV_AUTH`). */
  LOCAL_OWNER_EMAIL?: string;
  /** Private test-account access configuration, provisioned by the operator. */
  TEST_ACCESS_JSON?: string;
  /** Test hosts only: page-log windows `{ quietMs, intervalMs }`. Ignored on non-loopback origins (log-anchors.ts). */
  TEST_PAGE_SETTLEMENT_JSON?: string;
  /** Optional first-party integration OAuth. Register exact clients and resource. */
  OAUTH_CONFIG_JSON?: string;
  /** Private RS256 JWK with an RSA modulus of at least 3072 bits; a Worker secret. */
  OAUTH_SIGNING_JWK?: string;
  /** Optional previous public signing keys retained while issued tokens expire. */
  OAUTH_PUBLIC_JWKS?: string;
  /** HTTPS origins that MCP Events may be delivered to, space or comma separated. Unset: events are not offered (mcp-events.ts). */
  MCP_EVENT_CALLBACK_ORIGINS?: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
  ADMIN_IDENTITIES?: string;
  /** Operator-only API credentials: JSON array of IDs, SHA-256 token hashes, scopes and issuedAt/expiresAt (epoch ms). */
  ADMIN_API_CREDENTIALS_JSON?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  BUDGET_WEBHOOK_SECRET?: string;
  BUDGET_PAUSE_POLICY_ID?: string;
  BUDGET_READ_ONLY_POLICY_ID?: string;
  /** Optional Web Push VAPID configuration (uncompressed P-256 base64url public key, JWK or raw base64url private key, mailto:/https: subject). */
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  /** Host attestation signing identity JSON `{publicKey, privateKey}` (hex), a Worker secret. Pages pin its public key in their signed admission policy. */
  HOST_ATTESTATION_KEY?: string;
  /** Stable master secret for per-page notaries (defaults to HOST_ATTESTATION_KEY). */
  NOTARY_SECRET?: string;
  /** Optional ML-DSA-65 signing record JSON `{kid, alg, publicKey, seed}` for system broadcasts (falls back to D1 broadcast_keys). */
  BROADCAST_SIGNING_KEY?: string;
  /** Optional public ML-DSA-65 records JSON array `{kid, alg, publicKey}` for verifying system broadcasts. */
  BROADCAST_PUBLIC_KEYS?: string;
  /** Optional operator bearer token for CI/CLI access to /api/admin/broadcasts. */
  BROADCAST_ADMIN_TOKEN?: string;
  /** Optional JSON map of outbound OAuth provider credentials: `{ github: { client_id, client_secret }, linear: ... }`. */
  OUTBOUND_OAUTH_CLIENTS_JSON?: string;
  /** Optional secret key material for envelope-encrypting BYO OAuth client secrets & HMAC webhook secrets at rest in D1 (falls back to HOST_ATTESTATION_KEY). */
  OAUTH_CONFIG_KEY?: string;
  /** Optional HMAC-SHA256 secret for verifying GitHub org/team membership webhooks (`/api/webhooks/github-org`). */
  GITHUB_ORG_WEBHOOK_SECRET?: string;
  /** Optional Polar.sh Merchant of Record configuration for hosted billing. */
  POLAR_ACCESS_TOKEN?: string;
  /** Standard Webhooks signing secret from Polar (`whsec_...` or raw secret). */
  POLAR_WEBHOOK_SECRET?: string;
  /** Optional Polar API environment: "production" (default) or "sandbox". */
  POLAR_SERVER?: string;
  /** Optional override URL for the global template catalog index.json advertised in /.well-known/tendriller.json. */
  GLOBAL_TEMPLATE_CATALOG_URL?: string;
  /** Optional explicit pin for the log that signs official Home bundle upgrades. */
  OFFICIAL_RELEASE_CHANNEL_LOG_ID?: string;
  /** Public RPC endpoint of the pinned release log. */
  OFFICIAL_RELEASE_CHANNEL_LOG_URL?: string;
  /** Optional exported stream, default channel/production. */
  OFFICIAL_RELEASE_CHANNEL_VIEW?: string;
  /** Optional Polar API base URL override for testing/proxies. */
  POLAR_API_BASE?: string;
  /** JSON map of Polar product IDs: `{ pro_month, pro_year, team_month, team_year }`. */
  POLAR_PRODUCTS_JSON?: string;
  /** JSON map of Polar meter names/IDs: `{ media_egress_gb, mcp_overage_calls }`. */
  POLAR_METERS_JSON?: string;
  /** Explicitly enable billing UI/routes even without live Polar tokens (e.g. preview/tests). */
  BILLING_ENABLED?: string;
  /** Optional Cloudflare Realtime SFU credentials. */
  CF_REALTIME_APP_ID?: string;
  CF_REALTIME_API_TOKEN?: string;
  /** Optional Cloudflare Realtime TURN credentials. */
  CF_TURN_KEY_ID?: string;
  CF_TURN_API_TOKEN?: string;
  /**
   * Cloudflare API token with Account Analytics read on `CLOUDFLARE_ACCOUNT_ID`. The host meters
   * TURN relay from Cloudflare's TURN analytics; without it, TURN is handed out only to owners
   * whose media allowance is unlimited.
   */
  CF_ANALYTICS_API_TOKEN?: string;
  /** Optional Cloudflare GraphQL Analytics endpoint override (defaults to https://api.cloudflare.com/client/v4/graphql). */
  CF_ANALYTICS_API_BASE?: string;
  /** Optional Cloudflare Realtime API base URL override (defaults to https://rtc.live.cloudflare.com/v1). */
  CF_REALTIME_API_BASE?: string;
  /** Optional Cloudflare for SaaS Custom Hostnames configuration for per-page custom domains (Team / Self-Hosted). */
  CF_SAAS_ZONE_ID?: string;
  CF_SAAS_API_TOKEN?: string;
  /** Fallback CNAME target displayed in DNS instructions (defaults to PAGE_BASE_DOMAIN). */
  CF_SAAS_FALLBACK_ORIGIN?: string;
  /** Optional Cloudflare API base URL override for tests (defaults to https://api.cloudflare.com/client/v4). */
  CF_SAAS_API_BASE?: string;
  /** Optional DNS-over-HTTPS JSON endpoint override for self-hosted TXT verification (defaults to https://cloudflare-dns.com/dns-query). */
  DNS_VERIFY_BASE?: string;
}

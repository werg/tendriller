// Isolated, credential-free local Worker for Playwright. All state lives in a temp directory.
import { spawn, type ChildProcess } from "node:child_process";
import { LOCAL_WORKER_PORT, LOCAL_WORKER_SERVICE } from "./e2e-network.ts";
import { createAttestationKey } from "./attestation-key.ts";
import { ensureLocalDesktopAssets } from "./publish-runtime.ts";
import { ownedTempDir } from "./lib/owned-temp-dir.ts";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { entry: { type: "string" }, 'no-bundle': { type: 'boolean', default: false } } });
const entry = values.entry ? [resolve(values.entry)] : [];
const bundle = values['no-bundle'] ? ['--no-bundle', '--local'] : [];

// Removed however this process ends; a run killed outright is swept by the next one
const state = ownedTempDir("tendriller-e2e-");
const config = "server/wrangler.jsonc";
const token = "tendriller-local-e2e-session";
const hash = createHash("sha256").update(token).digest("hex");
const otherHash = createHash("sha256").update("tendriller-local-e2e-other-session").digest("hex");
const guest2Hash = createHash("sha256").update("tendriller-local-e2e-guest2-session").digest("hex");
const dashboardHash = createHash("sha256").update("tendriller-local-e2e-dashboard-session").digest("hex");
const pairingHash = createHash("sha256").update("tendriller-local-e2e-pairing-session").digest("hex");
const logoutHash = createHash("sha256").update("tendriller-local-e2e-logout-session").digest("hex");
const proHash = createHash("sha256").update("tendriller-local-e2e-pro-session").digest("hex");
const teamHash = createHash("sha256").update("tendriller-local-e2e-team-session").digest("hex");
const adminHash = createHash("sha256").update("tendriller-local-e2e-admin-session").digest("hex");
const suspendedHash = createHash("sha256").update("tendriller-local-e2e-suspended-session").digest("hex");
const deleteHash = createHash("sha256").update("tendriller-local-e2e-delete-session").digest("hex");
const testAccessToken = "tendriller_local_e2e_test_access_token_0001";
const testAccessAccountId = "test_0123456789abcdef0123456789abcdef";
const testAccessSha256 = createHash("sha256").update(testAccessToken).digest("hex");
const now = Date.now();
let worker: ChildProcess | undefined;

function run(args: string[]): Promise<void> {
  return new Promise<void>((resolveRun, reject) => {
    const child = spawn("npx", ["wrangler", ...args], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolveRun() : reject(new Error(`wrangler ${args[0]} exited ${code}`)));
  });
}

async function main(): Promise<void> {
  await run(["d1", "migrations", "apply", "ACCOUNTS", "--local", "--config", config, "--persist-to", state]);
  // The large Desktop app bundles (Chess, Freedoom, Excalidraw, Puzzles) load from the FILES bucket
  // under _tendril/assets, as on a deployment; seed them into this server's own store (dev.ts does
  // the same for `npm run dev`)
  const seeded = await ensureLocalDesktopAssets({ persistTo: state, configPath: resolve(config), concurrency: 4 });
  if (seeded.total) console.log(`Seeded ${seeded.installed}/${seeded.total} desktop assets`);
  const sql = [
    `UPDATE service_state SET mode = 'open' WHERE id = 1`,
    `INSERT INTO accounts (id, created_at, email) VALUES ('e2e-owner', ${now}, 'owner@example.test')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', 'e2e-subject', 'e2e-owner', 'e2e-owner', 'owner@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('github', 'e2e-subject', 'owner@example.test')`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${hash}', 'e2e-owner', ${now}, ${now + 86_400_000})`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${logoutHash}', 'e2e-owner', ${now}, ${now + 86_400_000})`,
    `INSERT INTO accounts (id, created_at, email) VALUES ('e2e-other', ${now}, 'other@example.test')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('google', 'e2e-other-subject', 'e2e-other', 'e2e-other', 'other@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('google', 'e2e-other-subject', 'other@example.test')`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${otherHash}', 'e2e-other', ${now}, ${now + 86_400_000})`,
    // Second collaborator for 3-user & wrong-account E2E flows.
    `INSERT INTO accounts (id, created_at, email) VALUES ('e2e-guest2', ${now}, 'guest2@example.test')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('google', 'e2e-guest2-subject', 'e2e-guest2', 'e2e-guest2', 'guest2@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('google', 'e2e-guest2-subject', 'guest2@example.test')`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${guest2Hash}', 'e2e-guest2', ${now}, ${now + 86_400_000})`,
    // Pro account for named subdomains, PAYG overage settings, forks, and blueprints.
    `INSERT INTO accounts (id, created_at, email, plan) VALUES ('e2e-pro', ${now}, 'pro@example.test', 'pro')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', 'e2e-pro-subject', 'e2e-pro', 'e2e-pro', 'pro@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('github', 'e2e-pro-subject', 'pro@example.test')`,
    `INSERT INTO subscriptions (account_id, provider, customer_id, subscription_id, plan_id, billing_interval, status, period_start, period_end, updated_at) VALUES ('e2e-pro', 'polar', 'cus_e2e_pro', 'sub_e2e_pro', 'pro', 'month', 'active', ${now - 86_400_000}, ${now + 29 * 86_400_000}, ${now})`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${proHash}', 'e2e-pro', ${now}, ${now + 86_400_000})`,
    // Team account (with both GitHub + Google linked) for custom domains and linked-identity UX.
    `INSERT INTO accounts (id, created_at, email, plan) VALUES ('e2e-team', ${now}, 'team@example.test', 'team')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', 'e2e-team-gh', 'e2e-team', 'e2e-team', 'team@example.test', ${now})`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('google', 'e2e-team-gg', 'e2e-team', 'e2e-team', 'team@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('github', 'e2e-team-gh', 'team@example.test')`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('google', 'e2e-team-gg', 'team@example.test')`,
    `INSERT INTO subscriptions (account_id, provider, customer_id, subscription_id, plan_id, billing_interval, status, period_start, period_end, updated_at) VALUES ('e2e-team', 'polar', 'cus_e2e_team', 'sub_e2e_team', 'team', 'month', 'active', ${now - 86_400_000}, ${now + 29 * 86_400_000}, ${now})`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${teamHash}', 'e2e-team', ${now}, ${now + 86_400_000})`,
    // Admin account for /admin console & signed broadcasts E2E.
    `INSERT INTO accounts (id, created_at, email) VALUES ('e2e-admin', ${now}, 'admin@example.test')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', 'e2e-admin-subject', 'e2e-admin', 'e2e-admin', 'admin@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('github', 'e2e-admin-subject', 'admin@example.test')`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${adminHash}', 'e2e-admin', ${now}, ${now + 86_400_000})`,
    // Suspended account with a held page for suspension/appeal E2E.
    `INSERT INTO accounts (id, created_at, email, suspended_at) VALUES ('e2e-suspended', ${now}, 'suspended@example.test', ${now})`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', 'e2e-suspended-subject', 'e2e-suspended', 'e2e-suspended', 'suspended@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('github', 'e2e-suspended-subject', 'suspended@example.test')`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${suspendedHash}', 'e2e-suspended', ${now}, ${now + 86_400_000})`,
    `INSERT INTO tendrils (id, owner_account, created_at, claimed_at, lifetime, state, name, slug, last_active_at) VALUES ('heldaaaaaaaa', 'e2e-suspended', ${now - 86_400_000}, ${now - 86_400_000}, 'resident', 'held', 'Held sample page', 'held-sample', ${now - 3_600_000})`,
    `INSERT INTO account_notices (id, account_id, kind, tendril_id, reason, created_at) VALUES ('notice-e2e-1', 'e2e-suspended', 'account_suspended', NULL, 'Synthetic suspension for E2E verification', ${now})`,
    // Disposable account for GDPR export & account deletion E2E.
    `INSERT INTO accounts (id, created_at, email) VALUES ('e2e-delete', ${now}, 'delete-me@example.test')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', 'e2e-delete-subject', 'e2e-delete', 'e2e-delete', 'delete-me@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('github', 'e2e-delete-subject', 'delete-me@example.test')`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${deleteHash}', 'e2e-delete', ${now}, ${now + 86_400_000})`,
    // Test-access account for /auth/test E2E.
    `INSERT INTO accounts (id, created_at, email) VALUES ('${testAccessAccountId}', ${now}, 'test-access@example.test')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('test', '${testAccessAccountId}', '${testAccessAccountId}', 'e2e-test-access', 'test-access@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('test', '${testAccessAccountId}', 'test-access@example.test')`,
    // A dedicated account for dashboard-pages.spec.ts: it bulk-archives its account's active pages, so no other spec may share it.
    `INSERT INTO accounts (id, created_at, email) VALUES ('e2e-dashboard', ${now}, 'dashboard@example.test')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', 'e2e-dashboard-subject', 'e2e-dashboard', 'e2e-dashboard', 'dashboard@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('github', 'e2e-dashboard-subject', 'dashboard@example.test')`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${dashboardHash}', 'e2e-dashboard', ${now}, ${now + 86_400_000})`,
    `INSERT INTO accounts (id, created_at, email, access_mode) VALUES ('e2e-pairing', ${now}, 'pairing@example.test', 'setting-up')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', 'e2e-pairing-subject', 'e2e-pairing', 'e2e-pairing', 'pairing@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('github', 'e2e-pairing-subject', 'pairing@example.test')`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${pairingHash}', 'e2e-pairing', ${now}, ${now + 86_400_000})`,
    // Existing page and dashboard fixtures have already made their access choice.
    "UPDATE accounts SET access_mode = 'separate' WHERE id IN ('e2e-owner', 'e2e-guest2', 'e2e-admin')",
    "UPDATE accounts SET access_mode = 'setting-up' WHERE id IN ('e2e-other', 'e2e-dashboard', 'e2e-pro', 'e2e-team', 'e2e-delete')",
    // Archived session-page tombstones for that account's dashboard list check.
    ...Array.from({ length: 45 }, (_, i) => `INSERT INTO tendrils (id, owner_account, created_at, claimed_at, lifetime, state, name, slug, last_active_at, archived_at, archive_reason, host_data_deleted_at, host_bytes)
      VALUES ('arch${"abcdefgh"[i % 8]}${"abcdefgh"[Math.floor(i / 8)]}aaaaaa', 'e2e-dashboard', ${now - (i + 2) * 86_400_000}, ${now - (i + 2) * 86_400_000}, 'resident', 'archived',
      'Session ${String(i + 1).padStart(2, "0")} notes', 'session-${i + 1}', ${now - (i + 32) * 86_400_000}, ${now - (i + 1) * 3_600_000}, 'idle', ${i % 3 === 0 ? now - i * 60_000 : "NULL"}, ${(i + 1) * 524_288})`),
  ].join("; ") + ";";
  await run(["d1", "execute", "ACCOUNTS", "--local", "--config", config, "--persist-to", state, "--command", sql]);
  const oauthKey = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const oauthJwk = { ...await crypto.subtle.exportKey("jwk", oauthKey.privateKey), alg: "RS256", kid: "e2e-oauth" };
  const oauthConfig = {
    resource: `${LOCAL_WORKER_SERVICE}/mcp`,
    clients: [{
      id: "e2e-mcp-client",
      name: "E2E Assistant",
      redirectUris: [`${LOCAL_WORKER_SERVICE}/oauth/callback-sink`],
      scopes: ["tendrils:create", "tendrils:list", "applications:read", "applications:write"],
    }],
  };
  const testAccessJson = JSON.stringify({ accountId: testAccessAccountId, tokenSha256: testAccessSha256, expiresAt: now + 86_400_000 });
  worker = spawn("npx", [
    "wrangler", "dev", ...entry, ...bundle, "--config", config, "--ip", "127.0.0.1", "--port", String(LOCAL_WORKER_PORT),
    "--local-protocol", "https", "--persist-to", state, "--var", `PUBLIC_BASE:${LOCAL_WORKER_SERVICE}`,
    "--var", "PAGE_BASE_DOMAIN:pages.localhost",
    "--var", "LOCAL_DEV_AUTH:1",
    "--var", "CREATION_IP_DAILY_LIMIT:1000",
    "--var", "PUBLIC_CREATIONS_PER_HOUR:1000",
    "--var", "GITHUB_CLIENT_ID:e2e-github", "--var", "GITHUB_CLIENT_SECRET:e2e-placeholder",
    "--var", "GOOGLE_CLIENT_ID:e2e-google", "--var", "GOOGLE_CLIENT_SECRET:e2e-placeholder",
    "--var", `HOST_ATTESTATION_KEY:${JSON.stringify(createAttestationKey())}`,
    "--var", "ADMIN_IDENTITIES:github:e2e-admin-subject",
    "--var", `TEST_ACCESS_JSON:${testAccessJson}`,
    "--var", `OAUTH_SIGNING_JWK:${JSON.stringify(oauthJwk)}`,
    "--var", `OAUTH_CONFIG_JSON:${JSON.stringify(oauthConfig)}`,
  ], { stdio: "inherit" });
  worker.once("exit", code => { console.error(`local Worker exited ${code}`); cleanup(); process.exit(code ?? 1); });
}

function cleanup(): void { worker?.kill("SIGTERM"); }
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => { cleanup(); process.exit(0); });
main().catch((err: unknown) => { console.error(err); cleanup(); process.exit(1); });

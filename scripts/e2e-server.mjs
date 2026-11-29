// Isolated, credential-free local Worker for Playwright. All state lives in a temp directory.
import { spawn } from "node:child_process";
import { LOCAL_WORKER_PORT, LOCAL_WORKER_SERVICE } from "./e2e-network.mjs";
import { createAttestationKey } from "./attestation-key.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { entry: { type: "string" }, 'no-bundle': { type: 'boolean', default: false } } });
const entry = values.entry ? [resolve(values.entry)] : [];
const bundle = values['no-bundle'] ? ['--no-bundle', '--local'] : [];

const state = mkdtempSync(join(tmpdir(), "tendriller-e2e-"));
const config = "server/wrangler.jsonc";
const token = "tendriller-local-e2e-session";
const hash = createHash("sha256").update(token).digest("hex");
const otherHash = createHash("sha256").update("tendriller-local-e2e-other-session").digest("hex");
const dashboardHash = createHash("sha256").update("tendriller-local-e2e-dashboard-session").digest("hex");
const logoutHash = createHash("sha256").update("tendriller-local-e2e-logout-session").digest("hex");
const now = Date.now();
let worker;

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("npx", ["wrangler", ...args], { stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error(`wrangler ${args[0]} exited ${code}`)));
  });
}

async function main() {
  await run(["d1", "migrations", "apply", "ACCOUNTS", "--local", "--config", config, "--persist-to", state]);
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
    // A dedicated account for dashboard-pages.spec.ts: it bulk-archives its account's active pages, so no other spec may share it.
    `INSERT INTO accounts (id, created_at, email) VALUES ('e2e-dashboard', ${now}, 'dashboard@example.test')`,
    `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', 'e2e-dashboard-subject', 'e2e-dashboard', 'e2e-dashboard', 'dashboard@example.test', ${now})`,
    `INSERT INTO identity_emails (provider, subject, email) VALUES ('github', 'e2e-dashboard-subject', 'dashboard@example.test')`,
    `INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES ('${dashboardHash}', 'e2e-dashboard', ${now}, ${now + 86_400_000})`,
    // Archived session-page tombstones for that account's dashboard list check.
    ...Array.from({ length: 45 }, (_, i) => `INSERT INTO tendrils (id, owner_account, created_at, claimed_at, lifetime, state, name, slug, last_active_at, archived_at, archive_reason, host_data_deleted_at, host_bytes)
      VALUES ('arch${"abcdefgh"[i % 8]}${"abcdefgh"[Math.floor(i / 8)]}aaaaaa', 'e2e-dashboard', ${now - (i + 2) * 86_400_000}, ${now - (i + 2) * 86_400_000}, 'resident', 'archived',
      'Session ${String(i + 1).padStart(2, "0")} notes', 'session-${i + 1}', ${now - (i + 32) * 86_400_000}, ${now - (i + 1) * 3_600_000}, 'idle', ${i % 3 === 0 ? now - i * 60_000 : "NULL"}, ${(i + 1) * 524_288})`),
  ].join("; ") + ";";
  await run(["d1", "execute", "ACCOUNTS", "--local", "--config", config, "--persist-to", state, "--command", sql]);
  worker = spawn("npx", ["wrangler", "dev", ...entry, ...bundle, "--config", config, "--ip", "127.0.0.1", "--port", String(LOCAL_WORKER_PORT),
    "--local-protocol", "https", "--persist-to", state, "--var", `PUBLIC_BASE:${LOCAL_WORKER_SERVICE}`,
    "--var", "PAGE_BASE_DOMAIN:pages.localhost", "--var", `HOST_ATTESTATION_KEY:${JSON.stringify(createAttestationKey())}`], { stdio: "inherit" });
  worker.once("exit", code => { console.error(`local Worker exited ${code}`); cleanup(); process.exit(code ?? 1); });
}

function cleanup() { worker?.kill("SIGTERM"); rmSync(state, { recursive: true, force: true }); }
process.on("SIGINT", () => { cleanup(); process.exit(0); });
process.on("SIGTERM", () => { cleanup(); process.exit(0); });
main().catch(err => { console.error(err); cleanup(); process.exit(1); });

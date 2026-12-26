// GitHub Actions owns the lifecycle; this script only touches resources derived
// from one exact branch name. It never loads staging/production resource IDs.
import { createHash } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createRequire } from "node:module";
import { CONTRACT_VERSION } from "../contract/index.ts";
import { assetRouting, observability } from './deployment-defaults.ts';

const ZONE = "tendriller.dev";
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SHA = /^[a-f0-9]{40}$/;

export interface PreviewIdentity {
  branch: string;
  sha: string | undefined;
  key: string;
  worker: string;
  database: string;
  bucket: string;
  hostname: string;
  suffix: string;
  url: string;
  routes: string[];
}

export interface DurableObjectBinding {
  name: string;
  class_name: string;
  script_name?: string;
  environment?: string;
}

export interface DurableObjectExportEntry {
  state?: string;
  [key: string]: unknown;
}

export interface RateLimitBinding {
  [key: string]: unknown;
}

export interface PreviewTemplate {
  compatibility_date: string;
  compatibility_flags?: string[];
  durable_objects: { bindings: DurableObjectBinding[] };
  exports?: Record<string, DurableObjectExportEntry>;
  ratelimits?: RateLimitBinding[];
  [key: string]: unknown;
}

export interface CloudflareApiError {
  code?: number;
  message?: string;
}

export interface CloudflareApiResultInfo {
  per_page?: number;
  total_count?: number;
  is_truncated?: boolean;
}

export interface CloudflareApiResponse<T = unknown> {
  success?: boolean;
  result: T;
  errors?: CloudflareApiError[];
  result_info?: CloudflareApiResultInfo;
}

export interface CloudflareApiOptions {
  method?: string;
  body?: unknown;
  missingCodes?: number[];
}

export type CloudflareApi = <T = unknown>(
  path: string,
  options?: CloudflareApiOptions,
) => Promise<CloudflareApiResponse<T> | null>;

export interface CloudflareClientOptions {
  accountId: string | undefined;
  token: string | undefined;
  fetcher?: typeof fetch;
}

export interface D1DatabaseRecord {
  name: string;
  uuid: string;
}

export interface SmokePreviewOptions {
  fetcher?: typeof fetch;
  provenance?: boolean;
  delay?: (ms: number) => Promise<unknown>;
}

export interface VerifyPreviewOptions {
  smoke?: (identity: PreviewIdentity) => Promise<void>;
}

export function previewIdentity(branch: string, sha?: string): PreviewIdentity {
  if (typeof branch !== "string" || !branch || branch.length > 255 || branch === "main" || branch === "@"
    || branch.startsWith("-") || branch.startsWith("refs/") || /[\x00-\x20\x7f~^:?*\[\\]/.test(branch)
    || branch.includes("..") || branch.includes("@{")
    || branch.split("/").some(part => !part || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))) {
    throw new Error("Pass a feature branch name instead of the default branch, a ref, or a revision expression");
  }
  if (sha !== undefined && !SHA.test(sha)) throw new Error("Pass a complete lowercase commit SHA");
  const key = createHash("sha256").update(branch).digest("hex").slice(0, 12);
  const worker = `tendriller-preview-${key}`;
  const hostname = `preview-${key}.${ZONE}`;
  const suffix = `--p-${key}`;
  return { branch, sha, key, worker, database: `${worker}-accounts`, bucket: `${worker}-files`,
    hostname, suffix, url: `https://${hostname}`,
    routes: [`${hostname}/*`, `*${suffix}.${ZONE}/*`] };
}

function validateTemplate(template: Partial<PreviewTemplate>): asserts template is PreviewTemplate {
  const bindings = template.durable_objects?.bindings;
  if (!Array.isArray(bindings) || !bindings.length || bindings.some(b => b.script_name || b.environment)) {
    throw new Error("Preview Durable Objects must be defined in the preview Worker");
  }
  if (Object.values(template.exports ?? {}).some(entry => entry.state && entry.state !== 'deleted')) {
    throw new Error("Preview Durable Objects cannot be renamed or come from another Worker");
  }
  if ((template.ratelimits?.length ?? 0) > 15) throw new Error("Too many preview rate limit bindings");
}

/** The source's current Durable Object bindings, and the live classes they name. */
function previewDurableObjects(template: PreviewTemplate): {
  durable_objects: { bindings: Array<{ name: string; class_name: string }> };
  exports: Record<string, DurableObjectExportEntry | undefined>;
} {
  const bindings = template.durable_objects.bindings.map(({ name, class_name }) => ({ name, class_name }));
  const exports = Object.fromEntries(bindings.map(({ class_name }) => [class_name, template.exports?.[class_name]]));
  if (Object.values(exports).some(entry => !entry || entry.state)) throw new Error("The deployment template binds a Durable Object class that its exports don't keep");
  return { durable_objects: { bindings }, exports };
}

export function previewConfig(
  identity: PreviewIdentity,
  template: PreviewTemplate,
  databaseId: string,
  accountId: string,
  runtimeId: string,
): Record<string, unknown> {
  if (!UUID.test(databaseId) || !/^[a-f0-9]{32}$/.test(accountId)) throw new Error("Invalid Cloudflare resource ID");
  if (typeof runtimeId !== 'string') throw new Error('Preview deployment requires the selected source runtime identity');
  validateTemplate(template);
  return {
    $schema: "../node_modules/wrangler/config-schema.json",
    name: identity.worker,
    account_id: accountId,
    main: "../dist/engine/worker.mjs",
    compatibility_date: template.compatibility_date,
    compatibility_flags: template.compatibility_flags,
    workers_dev: false,
    preview_urls: false,
    assets: { directory: "./public", binding: "ASSETS", run_worker_first: assetRouting(runtimeId) },
    // A preview Worker binds the classes the source's engine exports. Classes the hosted service
    // deletes concern only its own Workers.
    ...previewDurableObjects(template),
    d1_databases: [{ binding: "ACCOUNTS", database_name: identity.database,
      database_id: databaseId, migrations_dir: "migrations" }],
    r2_buckets: [{ binding: "FILES", bucket_name: identity.bucket }],
    // Isolated branch previews must not consume the account-wide Cron Trigger
    // quota (five on Workers Free). Explicitly clear schedules on retries.
    // Production and staging retain their scheduled reconciliation.
    triggers: { crons: [] },
    ratelimits: (template.ratelimits ?? []).map((limit, index) => ({
      ...limit, namespace_id: String((BigInt(`0x${identity.key}`) + 1024n) * 16n + BigInt(index)),
    })),
    vars: { PUBLIC_BASE: identity.url, PAGE_BASE_DOMAIN: ZONE, PAGE_HOST_SUFFIX: identity.suffix,
      BRANCH_PREVIEW_BRANCH: identity.branch, BRANCH_PREVIEW_SHA: identity.sha,
      CLOUDFLARE_ACCOUNT_ID: accountId },
    routes: identity.routes.map(pattern => ({ pattern, zone_name: ZONE })),
    observability,
  };
}

export function previewSecrets(env: Record<string, string | undefined>): Record<string, string> {
  const secrets: Record<string, string> = {};
  for (const [id, secret] of [["GITHUB_CLIENT_ID", "GITHUB_CLIENT_SECRET"],
    ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"], ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"]] as const) {
    const first = env[`PREVIEW_${id}`], second = env[`PREVIEW_${secret}`];
    if (!!first !== !!second) throw new Error(`Set both PREVIEW_${id} and PREVIEW_${secret}, or neither`);
    if (first && second) Object.assign(secrets, { [id]: first, [secret]: second });
  }
  return secrets;
}

export function cloudflareClient({ accountId, token, fetcher = fetch }: CloudflareClientOptions): CloudflareApi {
  if (!/^[a-f0-9]{32}$/.test(accountId ?? "") || !token) {
    throw new Error("Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the staging Actions environment");
  }
  return async function api<T = unknown>(
    path: string,
    { method = "GET", body, missingCodes = [] }: CloudflareApiOptions = {},
  ): Promise<CloudflareApiResponse<T> | null> {
    if (!path.startsWith("/accounts/") && !path.startsWith("/zones")) throw new Error("Invalid Cloudflare API path");
    const response = await fetcher(`https://api.cloudflare.com/client/v4${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    });
    const raw = await response.text();
    let data: CloudflareApiResponse<T>;
    try {
      data = raw ? JSON.parse(raw) as CloudflareApiResponse<T> : { success: response.ok, result: null as T };
    } catch {
      throw new Error(`Cloudflare ${method} ${path}: HTTP ${response.status}, invalid JSON`);
    }
    if (missingCodes.length && (response.status === 404
      || data.errors?.some(error => error.code !== undefined && missingCodes.includes(error.code)))) return null;
    if (!response.ok || data.success === false) {
      const details = (data.errors ?? []).map(error => `${error.code}: ${error.message}`).join("; ");
      throw new Error(`Cloudflare ${method} ${path}: HTTP ${response.status}${details ? ` (${details})` : ""}`);
    }
    return data;
  };
}

export async function findDatabase(
  api: CloudflareApi,
  accountId: string,
  name: string,
): Promise<D1DatabaseRecord | null> {
  const matches: D1DatabaseRecord[] = [];
  for (let page = 1; ; page++) {
    const data = await api<D1DatabaseRecord[]>(`/accounts/${accountId}/d1/database?name=${encodeURIComponent(name)}&per_page=100&page=${page}`);
    if (!data || !Array.isArray(data.result)) throw new Error("Invalid D1 database list");
    matches.push(...data.result.filter(db => db.name === name));
    const perPage = data.result_info?.per_page ?? 100;
    const total = data.result_info?.total_count;
    if (data.result.length < perPage || (typeof total === "number" && Number.isFinite(total) && page * perPage >= total)) break;
  }
  if (matches.length > 1) throw new Error(`More than one database is named ${name}`);
  if (matches[0] && !UUID.test(matches[0].uuid)) throw new Error("Invalid D1 database ID");
  return matches[0] ?? null;
}

export async function readPreviewTemplate(source: string): Promise<PreviewTemplate> {
  const path = resolve(source, "server/wrangler.staging.jsonc");
  // Use the installed Wrangler's own JSONC parser, including comments and
  // trailing commas. Cleanup requires no npm install or Wrangler dependency.
  const wrangler = createRequire(resolve(source, "package.json"))("wrangler") as {
    experimental_readRawConfig(opts: { config: string }): { rawConfig: Partial<PreviewTemplate> };
  };
  const { rawConfig } = wrangler.experimental_readRawConfig({ config: path });
  validateTemplate(rawConfig);
  return rawConfig;
}

export async function readPreviewRuntime(source: string): Promise<string> {
  // The trusted deployment controller and selected branch are separate
  // checkouts. Only the built branch's complete runtime can bypass fallback.
  const runtime = JSON.parse(await readFile(resolve(source, 'server/src/runtime-release.json'), 'utf8')) as { id?: unknown };
  if (typeof runtime?.id !== 'string') throw new Error('Preview deployment requires the selected source runtime identity');
  assetRouting(runtime.id); // Validate before provisioning any resources.
  return runtime.id;
}

export async function provisionPreview(
  api: CloudflareApi,
  accountId: string,
  identity: PreviewIdentity,
): Promise<string> {
  let database = await findDatabase(api, accountId, identity.database);
  if (!database) {
    const created = await api<D1DatabaseRecord>(`/accounts/${accountId}/d1/database`, {
      method: "POST", body: { name: identity.database },
    });
    database = created?.result ?? null;
    if (database?.name !== identity.database || !UUID.test(database.uuid)) throw new Error("Unexpected created D1 database");
  }
  const bucketPath = `/accounts/${accountId}/r2/buckets/${identity.bucket}`;
  const bucket = await api<{ name?: string }>(bucketPath, { missingCodes: [10006] });
  if (!bucket) await api(`/accounts/${accountId}/r2/buckets`, { method: "POST", body: { name: identity.bucket } });
  else if (bucket.result?.name !== identity.bucket) throw new Error("Unexpected R2 bucket");
  return database.uuid;
}

function runWrangler(source: string, args: string[], input?: string): Promise<void> {
  return new Promise<void>((resolveRun, reject) => {
    const child = spawn(process.execPath, [resolve(source, "node_modules/wrangler/bin/wrangler.js"), ...args], {
      cwd: source, env: { ...process.env, CI: "true", WRANGLER_SEND_METRICS: "false" },
      stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"],
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => code === 0 ? resolveRun() : reject(new Error(`Wrangler ${args[0]} failed (${signal ?? code})`)));
    if (input !== undefined && child.stdin) child.stdin.end(input);
  });
}

function runSourceScript(source: string, script: string, args: string[]): Promise<void> {
  return new Promise<void>((resolveRun, reject) => {
    const child = spawn(process.execPath, [resolve(source, 'scripts', script), ...args], { cwd: source, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? resolveRun() : reject(new Error(`${script} failed (${signal ?? code})`)));
  });
}

export async function smokePreview(
  identity: PreviewIdentity,
  { fetcher = fetch, provenance = true, delay = (ms: number) => new Promise(r => setTimeout(r, ms)) }: SmokePreviewOptions = {},
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const healthResponse = await fetcher(`${identity.url}/health`, { signal: AbortSignal.timeout(15_000), redirect: "error" });
      if (!healthResponse.ok) throw new Error(`Health HTTP ${healthResponse.status}`);
      const health = await healthResponse.json() as { ok?: boolean; preview?: { commit?: string } };
      if (health.ok !== true || (provenance && health.preview?.commit !== identity.sha)) {
        throw new Error("Preview is not serving the checked commit yet");
      }
      for (const path of ["/", "/status", "/api/service", "/agent.md"]) {
        const response = await fetcher(`${identity.url}${path}`, { signal: AbortSignal.timeout(15_000), redirect: "error" });
        if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
        const body = await response.text();
        if (path === "/api/service") {
          const service = JSON.parse(body) as { contract?: number };
          if (service.contract !== CONTRACT_VERSION) throw new Error("Service contract mismatch");
        } else if (!body.includes("Tendriller")) throw new Error(`${path}: missing service content`);
        if (path === "/agent.md" && /https:\/\/(?:staging\.)?tendriller\.dev(?:[/?#]|$)/.test(body))
          throw new Error("Agent guide points at another environment");
      }
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 9) await delay(3_000);
    }
  }
  throw lastError;
}

export async function verifyPreview(
  identity: PreviewIdentity,
  source: string,
  { smoke = smokePreview }: VerifyPreviewOptions = {},
): Promise<void> {
  await smoke(identity);
  await runSourceScript(source, 'check-deployment.ts', [identity.url]);
}

interface WorkerBinding {
  type?: string;
  id?: string;
  bucket_name?: string;
}

interface WorkerZone {
  id: string;
  name: string;
  account?: { id?: string };
}

interface WorkerRoute {
  id: string;
  script?: string;
  pattern: string;
}

export async function deletePreview(
  api: CloudflareApi,
  accountId: string,
  identity: PreviewIdentity,
): Promise<void> {
  // Resolve exact owned resources before removing anything. A failed or partial
  // deployment is retryable; permission failures must never look like absence.
  const database = await findDatabase(api, accountId, identity.database);
  const scriptPath = `/accounts/${accountId}/workers/scripts/${identity.worker}`;
  const settings = await api<{ bindings?: WorkerBinding[] }>(`${scriptPath}/settings`, { missingCodes: [10007] });
  for (const binding of settings?.result?.bindings ?? []) {
    if (binding.type === "d1" && binding.id !== database?.uuid) throw new Error("Preview Worker uses an unexpected D1 database; refusing cleanup");
    if (binding.type === "r2_bucket" && binding.bucket_name !== identity.bucket) throw new Error("Preview Worker uses an unexpected R2 bucket; refusing cleanup");
  }
  const zoneResult = await api<WorkerZone[]>(`/zones?name=${ZONE}&account.id=${accountId}`);
  const zone = zoneResult?.result?.find(z => z.name === ZONE && z.account?.id === accountId);
  if (!zone || !/^[a-f0-9]{32}$/.test(zone.id)) throw new Error(`Cannot find ${ZONE} in this Cloudflare account`);
  const routeResult = await api<WorkerRoute[]>(`/zones/${zone.id}/workers/routes`);
  if (!routeResult || !Array.isArray(routeResult.result)) throw new Error("Invalid Worker routes response");
  const ownedRoutes = routeResult.result.filter(route => route.script === identity.worker);
  if (ownedRoutes.some(route => !identity.routes.includes(route.pattern))) {
    throw new Error("Preview Worker has an unexpected route; refusing cleanup");
  }
  for (const route of ownedRoutes) await api(`/zones/${zone.id}/workers/routes/${route.id}`, { method: "DELETE" });
  if (settings) await api(scriptPath, { method: "DELETE" });
  // With the Worker gone, no request or alarm can create more preview objects.
  const bucketPath = `/accounts/${accountId}/r2/buckets/${identity.bucket}`;
  const bucket = await api<{ name?: string }>(bucketPath, { missingCodes: [10006] });
  if (bucket) {
    if (bucket.result?.name !== identity.bucket) throw new Error("Unexpected R2 bucket; refusing cleanup");
    // Delete each returned page, then list from the beginning: deleting objects
    // must not invalidate a cursor and accidentally leave the next page behind.
    for (;;) {
      const page = await api<Array<{ key?: unknown }>>(`${bucketPath}/objects?per_page=1000`);
      if (!page || !Array.isArray(page.result)) throw new Error("Invalid R2 object list");
      if (!page.result.length) {
        if (page.result_info?.is_truncated) throw new Error("R2 returned an empty truncated page");
        break;
      }
      for (const object of page.result) {
        if (typeof object.key !== "string" || !object.key) throw new Error("R2 object has no key");
        // Slashes separate the object path, while reserved characters are encoded.
        // Dot segments are refused because URL normalization could change the key.
        if (object.key.split("/").some(part => part === "." || part === "..")) throw new Error("R2 object has an unsafe path segment");
        const key = object.key.split("/").map(encodeURIComponent).join("/");
        await api(`${bucketPath}/objects/${key}`, { method: "DELETE" });
      }
    }
    await api(bucketPath, { method: "DELETE" });
  }
  if (database) await api(`/accounts/${accountId}/d1/database/${database.uuid}`, { method: "DELETE" });
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    branch: { type: "string" }, sha: { type: "string" }, source: { type: "string", default: process.cwd() },
  } });
  const [command] = positionals;
  if (positionals.length !== 1 || !command || !["plan", "deploy", "delete"].includes(command)) {
    throw new Error("Usage: node scripts/branch-preview.ts plan|deploy|delete --branch <branch> [--sha <commit>] [--source <checkout>]");
  }
  const identity = previewIdentity(values.branch ?? "", values.sha);
  if (command === "plan") {
    console.log(JSON.stringify(identity, null, 2));
    return;
  }
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const api = cloudflareClient({ accountId, token: process.env.CLOUDFLARE_API_TOKEN });
  if (command === "delete") {
    await deletePreview(api, accountId ?? "", identity);
    console.log(`Removed branch preview ${identity.worker}`);
    return;
  }
  if (!identity.sha) throw new Error("Deploy requires --sha <checked commit>");
  const source = resolve(values.source);
  const template = await readPreviewTemplate(source);
  const runtimeId = await readPreviewRuntime(source);
  const secrets = previewSecrets(process.env);
  const databaseId = await provisionPreview(api, accountId ?? "", identity);
  const configPath = resolve(source, "server/wrangler.branch-preview.json");
  const config = previewConfig(identity, template, databaseId, accountId ?? "", runtimeId);
  await writeFile(configPath, JSON.stringify(config, null, 2) + "\n");
  await runWrangler(source, ["d1", "migrations", "apply", "ACCOUNTS", "--remote", "--config", configPath]);
  await runSourceScript(source, 'publish-runtime.ts', ['--config', configPath]);
  await runWrangler(source, ["deploy", "--config", configPath, "--durable-objects-code-update-mode", "immediate"]);
  if (Object.keys(secrets).length) await runWrangler(source, ["secret", "bulk", "--config", configPath], JSON.stringify(secrets));
  await verifyPreview(identity, source);
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT,
    `url=${identity.url}\npreview_key=${identity.key}\nworker=${identity.worker}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY,
    `## Live branch preview\n\n[Open preview](${identity.url}) · commit \`${identity.sha}\`\n\n`
    + "Storage is isolated from staging and production. New previews start with page creation paused; OAuth/Turnstile setup is separate.\n"
    );
  console.log(`Branch preview verified: ${identity.url} (${identity.sha})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

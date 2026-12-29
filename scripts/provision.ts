// Provision an environment after its domains are active on Cloudflare.
// --name selects independent Worker/D1/R2 resources; --fresh refuses existing
// resources and requires separate service and page origins. Nothing is reset.
import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { assetRouting, observability } from './deployment-defaults.ts';
import { durableObjectConfig } from './storage-schema.ts';

/** Optional settings a deployment takes from the environment into its config (docs/SELF_HOSTING.md#branding). */
const SERVICE_VARS = ['BRAND_NAME', 'BRAND_PAGE_WORD', 'BRAND_ASSET_BASE', 'BRAND_SUPPORT_URL', 'BRAND_TERMS_URL', 'BRAND_PRIVACY_URL'];

export interface DeploymentPlan {
  stage: 'production' | 'staging';
  worker: string;
  database: string;
  bucket: string;
  service: string;
  pages: string;
  suffix: string;
  zone: string;
  fresh: boolean;
  vars: Record<string, string>;
  configPath: string;
}

interface ExistingWranglerConfig {
  name?: string;
  d1_databases?: Array<{ database_name?: string }>;
  r2_buckets?: Array<{ bucket_name?: string }>;
  vars?: Record<string, string>;
}

export function deploymentPlan(
  stage: string,
  { name, fresh = false }: { name?: string; fresh?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
  current: ExistingWranglerConfig = {},
): DeploymentPlan {
  if (stage !== 'production' && stage !== 'staging') throw Error('Pass production or staging');
  const defaultName = `tendriller-${stage}`;
  const worker = name ?? defaultName;
  if (!/^[a-z][a-z0-9-]{1,52}[a-z0-9]$/.test(worker)) {
    throw Error('Deployment name must be 3–54 lowercase letters, digits or hyphens, beginning with a letter and ending with a letter or digit.');
  }
  const prefix = stage.toUpperCase();
  const serviceURL = new URL(env[`${prefix}_PUBLIC_BASE`] ?? (stage === 'production' ? 'https://tendriller.dev' : 'https://staging.tendriller.dev'));
  if (serviceURL.protocol !== 'https:' || serviceURL.pathname !== '/' || serviceURL.search || serviceURL.hash || serviceURL.username || serviceURL.password || serviceURL.port) {
    throw Error('The service base must be an HTTPS origin without a path, port or credentials.');
  }
  const service = serviceURL.hostname;
  const ownZone = stage === 'production' ? 'tendriller.site' : 'tendriller.dev';
  const pages = env[`${prefix}_PAGE_BASE_DOMAIN`] ?? ownZone;
  // A deployment of its own (--name) may serve pages from any Cloudflare zone; by default the page
  // domain's last two labels, which <STAGE>_PAGE_ZONE corrects for a zone like example.co.uk.
  const inOwn = pages === ownZone || pages.endsWith(`.${ownZone}`);
  const zone = env[`${prefix}_PAGE_ZONE`] ?? (name && !inOwn ? pages.split('.').slice(-2).join('.') : ownZone);
  if (!name && zone !== ownZone) throw Error('Another page zone needs an explicit --name.');
  const suffix = env[`${prefix}_PAGE_HOST_SUFFIX`] ?? '';
  if (pages !== zone && !pages.endsWith(`.${zone}`)) throw Error(`Page domain must be in ${zone}`);
  if (!pages.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw Error('Invalid page domain');
  if (service === pages) throw Error('Configure separate service and page domains.');
  if (suffix && !/^--p-[a-f0-9]{12}$/.test(suffix)) throw Error('A page host suffix must use --p- followed by twelve lowercase hexadecimal characters.');
  const database = `${worker}-accounts`;
  const bucket = `${worker}-files`;
  if (fresh) {
    if (!name || ['tendriller-staging', 'tendriller-production', current.name].includes(worker)) {
      throw Error('--fresh needs a new explicit --name, distinct from the configured deployment.');
    }
    if (current.d1_databases?.some(binding => binding.database_name === database) || current.r2_buckets?.some(binding => binding.bucket_name === bucket)) {
      throw Error('A fresh deployment cannot reuse configured storage resources.');
    }
    const oldService = current.vars?.PUBLIC_BASE ?? (stage === 'production' ? 'https://tendriller.dev' : 'https://staging.tendriller.dev');
    const oldPages = current.vars?.PAGE_BASE_DOMAIN ?? ownZone;
    const oldSuffix = current.vars?.PAGE_HOST_SUFFIX ?? '';
    if (serviceURL.origin === new URL(oldService).origin || (pages === oldPages && suffix === oldSuffix)) {
      throw Error('--fresh requires separate service and page origins; set the stage PUBLIC_BASE and PAGE_HOST_SUFFIX or PAGE_BASE_DOMAIN.');
    }
  }
  const vars: Record<string, string> = Object.fromEntries(SERVICE_VARS.filter(key => env[key]).map(key => [key, env[key] as string]));
  return {
    stage, worker, database, bucket, service, pages, suffix, zone, fresh, vars,
    configPath: `server/wrangler.${name ?? stage}.jsonc`,
  };
}

function missing(error: unknown, code: number): boolean {
  const err = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
  return new RegExp(`\\b${code}\\b`).test(String(err.stderr ?? '') + String(err.stdout ?? '') + String(err.message ?? ''));
}

function exists(wrangler: (...args: string[]) => string, args: string[], missingCode: number): boolean {
  try { wrangler(...args); return true; }
  catch (error) { if (missing(error, missingCode)) return false; throw error; }
}

export function provisionResources(plan: DeploymentPlan, wrangler: (...args: string[]) => string): string {
  const databases = JSON.parse(wrangler('d1', 'list', '--json')) as Array<{ name: string; uuid: string }>;
  let database = databases.find(value => value.name === plan.database);
  const bucketExists = exists(wrangler, ['r2', 'bucket', 'info', plan.bucket, '--json'], 10006);
  if (plan.fresh) {
    const workerExists = exists(wrangler, ['deployments', 'list', '--name', plan.worker, '--json'], 10007);
    if (database || bucketExists || workerExists) throw Error('Fresh deployment resources already exist. Choose a new name; no resources were changed.');
  }
  if (!database) {
    wrangler('d1', 'create', plan.database);
    database = (JSON.parse(wrangler('d1', 'list', '--json')) as Array<{ name: string; uuid: string }>).find(value => value.name === plan.database);
    if (!database) throw Error(`Wrangler created ${plan.database} but did not list it`);
  }
  if (!bucketExists) wrangler('r2', 'bucket', 'create', plan.bucket);
  return database.uuid;
}

export function deploymentConfig(plan: Pick<DeploymentPlan, 'worker' | 'service' | 'pages' | 'suffix' | 'zone' | 'database' | 'bucket'> & { vars?: Record<string, string> }, databaseId: string, account: string) {
  const serviceZone = [plan.zone, 'tendriller.dev', 'tendriller.site'].find(zone => plan.service.endsWith(`.${zone}`));
  return {
    $schema: '../node_modules/wrangler/config-schema.json',
    name: plan.worker,
    main: '../dist/engine/worker.mjs',
    compatibility_date: '2026-11-01',
    compatibility_flags: ['nodejs_compat'],
    assets: { directory: './public', binding: 'ASSETS', run_worker_first: assetRouting() },
    ...durableObjectConfig(),
    d1_databases: [{ binding: 'ACCOUNTS', database_name: plan.database, database_id: databaseId, migrations_dir: 'migrations' }],
    r2_buckets: [{ binding: 'FILES', bucket_name: plan.bucket }],
    services: [{ binding: 'SHELL_RUNNER', service: `${plan.worker}-shell`, entrypoint: 'ShellRunner' }],
    triggers: { crons: ['*/15 * * * *'] },
    ratelimits: ([
      ['CREATE_RATE', '101', 30], ['AGENT_RATE', '102', 300], ['PAGE_RATE', '107', 3000],
      ['ACCOUNT_RATE', '108', 6000], ['AUTH_RATE', '104', 20],
      ['FAILED_AUTH_RATE', '105', 20], ['REPORT_RATE', '106', 5], ['SHARED_RATE', '109', 3000],
    ] as const).map(([name, namespace_id, limit]) => ({ name, namespace_id, simple: { limit, period: 60 } })),
    vars: {
      PUBLIC_BASE: `https://${plan.service}`,
      PAGE_BASE_DOMAIN: plan.pages,
      ...(plan.suffix ? { PAGE_HOST_SUFFIX: plan.suffix } : {}),
      CLOUDFLARE_ACCOUNT_ID: account,
      ...plan.vars,
    },
    routes: [
      { pattern: plan.service, custom_domain: true },
      // A wildcard page route can otherwise intercept the service hostname
      // before Cloudflare evaluates its Custom Domain.
      ...(serviceZone ? [{ pattern: `${plan.service}/*`, zone_name: serviceZone }] : []),
      { pattern: `*${plan.suffix}.${plan.pages}/*`, zone_name: plan.zone },
    ],
    observability,
  };
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { name: { type: 'string' }, fresh: { type: 'boolean', default: false } } });
  if (positionals.length !== 1) throw Error('Usage: node scripts/provision.ts staging|production [--name <deployment>] [--fresh]');
  const stage = positionals[0];
  if (stage !== 'production' && stage !== 'staging') throw Error('Pass production or staging');
  const { experimental_readRawConfig } = createRequire(import.meta.url)('wrangler') as {
    experimental_readRawConfig(opts: { config: string }): { rawConfig: ExistingWranglerConfig };
  };
  const current = experimental_readRawConfig({ config: `server/wrangler.${stage}.jsonc` }).rawConfig;
  const plan = deploymentPlan(stage, values, process.env, current);
  const wrangler = (...args: string[]): string => execFileSync('npx', ['wrangler', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const identity = JSON.parse(wrangler('whoami', '--json')) as { loggedIn?: boolean; accounts?: Array<{ id: string }> };
  if (!identity.loggedIn) throw Error('Run npx wrangler login before provisioning');
  const accounts = identity.accounts ?? [];
  const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? (accounts.length === 1 ? accounts[0]?.id ?? null : null);
  if (!account || !accounts.some(value => value.id === account)) throw Error('Set CLOUDFLARE_ACCOUNT_ID to one of the accounts in npx wrangler whoami --json');
  const databaseId = provisionResources(plan, wrangler);
  await writeFile(plan.configPath, JSON.stringify(deploymentConfig(plan, databaseId, account), null, 2) + '\n');
  console.log(`Wrote ${plan.configPath} for ${plan.worker}. Configure DNS/certificates for ${plan.service} and *${plan.suffix}.${plan.pages}. `
    + (values.name ? `Then run the D1 migrations, publish the runtime, set secrets and deploy (docs/SELF_HOSTING.md). Canonical service configs were not switched.`
      : `Then deploy with node scripts/deploy.ts ${stage}.`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();

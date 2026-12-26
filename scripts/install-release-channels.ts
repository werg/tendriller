// Initial installation only. Routine release jobs cannot change the pins they verify.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { policy, products } from '../contract/release-plan.ts';
import { releasePins } from './release-pins.ts';

export interface SetupReceipt {
  action?: string;
  slug?: string;
  state?: string;
  params?: { op?: string; slug?: string };
  result?: unknown;
}

export interface ChannelVarStore {
  read: (path: string) => string | undefined | Promise<string | undefined>;
  create: (path: string, value: string) => void | Promise<void>;
}

interface ChannelStatusPayload {
  enabled?: boolean;
  policy?: string;
  pins?: Record<string, string>;
}

// Staging's logs belong to staging alone. Production's also take the releases of the other two repositories.
const targetsFor = (base: string): string[] =>
  (new URL(base).hostname === 'tendriller.dev'
    ? [['tendriller', 'production'], ['chronolog', 'release'], ['chronolog-os', 'release']]
    : [['tendriller', 'staging']]
  ).map(([product, environment]) => 'repos/werg/' + product + '/environments/' + environment + '/variables');
const variable = 'RELEASE_CHANNELS';

function gh(...args: string[]): string {
  return execFileSync('gh', ['api', '--hostname', 'github.com', ...args], { encoding: 'utf8', timeout: 30000 });
}

const github: ChannelVarStore = {
  read(path: string): string | undefined {
    const pages = JSON.parse(gh('--paginate', '--slurp', path + '?per_page=100')) as Array<{ variables: Array<{ name: string; value: string }> }>;
    return pages.flatMap(page => page.variables).find(item => item.name === variable)?.value;
  },
  create(path: string, value: string): void {
    // POST is create-only. Never replace settings, including during a concurrent installation.
    gh('--method', 'POST', path, '-f', 'name=' + variable, '-f', 'value=' + value);
  },
};

async function status(base: string): Promise<ChannelStatusPayload> {
  const res = await fetch(base + '/status', {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw Error('Could not confirm public release status');
  return (await res.json()) as ChannelStatusPayload;
}

const isSetupReceipt = (receipt: SetupReceipt | null | undefined, slug: string): boolean =>
  (receipt?.action === 'setup-releases' && receipt.slug === slug) ||
  (receipt?.action === 'team.releases' && receipt.params?.op === 'setup' && receipt.params?.slug === slug);

export async function installChannels(
  receipt: SetupReceipt,
  slug: string,
  { read, create }: ChannelVarStore = github,
  load: (base: string) => Promise<ChannelStatusPayload> = status,
): Promise<{ state: 'configured'; base: string; created: number; verified: number }> {
  if (!isSetupReceipt(receipt, slug) || receipt.state !== 'completed') {
    throw Error('A completed owner review for this team is required.');
  }
  const { base, pins } = releasePins(JSON.stringify(receipt.result));
  const targets = targetsFor(base);
  const live = await load(base);
  if (!live.enabled || live.policy !== policy || products.some((p: string) => live.pins?.[p] !== pins[p])) {
    throw Error('The active team policy or log IDs do not match the reviewed setup.');
  }
  const value = JSON.stringify({ base, pins: Object.fromEntries(products.map((p: string) => [p, pins[p]])) });
  const matches = (raw: string | undefined): boolean => {
    const current = releasePins(raw);
    return current.base === base && products.every((p: string) => pins[p] === current.pins[p]);
  };
  const missing: string[] = [];
  for (const path of targets) {
    const previous = await read(path);
    if (previous === undefined) missing.push(path);
    else if (!matches(previous)) throw Error('Existing release configuration differs at ' + path);
  }
  for (const path of missing) await create(path, value);
  for (const path of targets) {
    if (!matches(await read(path))) throw Error('Installation verification failed for ' + path);
  }
  return { state: 'configured', base, created: missing.length, verified: targets.length };
}

async function main(): Promise<unknown> {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' },
      team: { type: 'string' },
      request: { type: 'string' },
      check: { type: 'boolean' },
    },
  });
  if (!values.workspace || !values.team || (values.check && values.request)) {
    throw Error('Use --workspace DIR --team SLUG [--check | --request ID]');
  }
  const { openWorkspace } = await import('../tools/cli/lib/workspace.ts');
  const { teamCommand } = await import('../tools/cli/lib/home.ts');
  const ws = await openWorkspace({ root: values.workspace });
  const service = String(ws.config?.service ?? '').replace(/\/+$/, '');
  if (service !== 'https://tendriller.dev' && service !== 'https://staging.tendriller.dev') {
    throw Error('Use a workspace of tendriller.dev or staging.tendriller.dev.');
  }
  const args = values.request ? ['request', values.request] : ['setup-releases', values.team];
  const result = (await teamCommand(ws, args, { check: values.check })) as SetupReceipt;
  if (!isSetupReceipt(result, values.team)) throw Error('Wrong request for this team.');
  if (values.check || result.state !== 'completed') return result;
  return installChannels(result, values.team);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main()
    .then(result => console.log(JSON.stringify(result)))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}

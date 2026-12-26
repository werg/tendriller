// Initial installation only. Routine release jobs cannot change the pins they verify.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { policy, products } from '../contract/release-plan.mjs';
import { releasePins } from './release-pins.mjs';

// Staging's logs belong to staging alone. Production's also take the releases of the other two repositories.
const targetsFor = (base) =>
  (new URL(base).hostname === 'tendriller.dev'
    ? [['tendriller', 'production'], ['chronolog', 'release'], ['chronolog-os', 'release']]
    : [['tendriller', 'staging']]
  ).map(([product, environment]) => 'repos/werg/' + product + '/environments/' + environment + '/variables');
const variable = 'RELEASE_CHANNELS';
function gh(...args) {
  return execFileSync('gh', ['api', '--hostname', 'github.com', ...args], { encoding: 'utf8', timeout: 30000 });
}
const github = {
  read(path) {
    const pages = JSON.parse(gh('--paginate', '--slurp', path + '?per_page=100'));
    return pages.flatMap((page) => page.variables).find((item) => item.name === variable)?.value;
  },
  create(path, value) {
    // POST is create-only. Never replace settings, including during a concurrent installation.
    gh('--method', 'POST', path, '-f', 'name=' + variable, '-f', 'value=' + value);
  },
};

async function status(base) {
  const res = await fetch(base + '/status', {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw Error('Could not confirm public release status');
  return res.json();
}

const isSetupReceipt = (receipt, slug) =>
  (receipt?.action === 'setup-releases' && receipt.slug === slug) ||
  (receipt?.action === 'team.releases' && receipt.params?.op === 'setup' && receipt.params?.slug === slug);

export async function installChannels(receipt, slug, { read, create } = github, load = status) {
  if (!isSetupReceipt(receipt, slug) || receipt.state !== 'completed')
    throw Error('A completed owner review for this team is required.');
  const { base, pins } = releasePins(JSON.stringify(receipt.result));
  const targets = targetsFor(base);
  const live = await load(base);
  if (!live.enabled || live.policy !== policy || products.some((p) => live.pins?.[p] !== pins[p]))
    throw Error('The active team policy or log IDs do not match the reviewed setup.');
  const value = JSON.stringify({ base, pins: Object.fromEntries(products.map((p) => [p, pins[p]])) });
  const matches = (raw) => {
    const current = releasePins(raw);
    return current.base === base && products.every((p) => pins[p] === current.pins[p]);
  };
  const missing = [];
  for (const path of targets) {
    const previous = await read(path);
    if (previous === undefined) missing.push(path);
    else if (!matches(previous)) throw Error('Existing release configuration differs at ' + path);
  }
  for (const path of missing) await create(path, value);
  for (const path of targets)
    if (!matches(await read(path))) throw Error('Installation verification failed for ' + path);
  return { state: 'configured', base, created: missing.length, verified: targets.length };
}

async function main() {
  const { values } = parseArgs({
    options: {
      workspace: { type: 'string' },
      team: { type: 'string' },
      request: { type: 'string' },
      check: { type: 'boolean' },
    },
  });
  if (!values.workspace || !values.team || (values.check && values.request))
    throw Error('Use --workspace DIR --team SLUG [--check | --request ID]');
  const { openWorkspace } = await import('../tools/cli/lib/workspace.mjs');
  const { teamCommand } = await import('../tools/cli/lib/home.mjs');
  const ws = await openWorkspace({ root: values.workspace });
  const service = String(ws.config?.service || ws.service).replace(/\/+$/, '');
  if (service !== 'https://tendriller.dev' && service !== 'https://staging.tendriller.dev')
    throw Error('Use a workspace of tendriller.dev or staging.tendriller.dev.');
  const args = values.request ? ['request', values.request] : ['setup-releases', values.team];
  const result = await teamCommand(ws, args, { check: values.check });
  if (!isSetupReceipt(result, values.team)) throw Error('Wrong request for this team.');
  if (values.check || result.state !== 'completed') return result;
  return installChannels(result, values.team);
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main()
    .then((result) => console.log(JSON.stringify(result)))
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });

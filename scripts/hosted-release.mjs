// The only input from repository settings is a public pin set. Each workflow
// obtains a short-lived GitHub proof for one manifest and one operation.
import { readFile, appendFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { actions, audience, candidate, policy, products } from '../contract/release-plan.mjs';
import { verifyDeployment } from './release-channel.mjs';
import { verifyPair } from './paired-release.mjs';
import { homeNodes } from './release-home.mjs';
import { releasePins } from './release-pins.mjs';

async function request(url, options = {}) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(90000),
    ...options,
    redirect: 'error',
    cache: 'no-store',
  });
  const result = await response.json();
  if (!response.ok)
    throw Error(
      'Release request failed (' + response.status + ') ' + (typeof result.error === 'string' ? result.error : '')
    );
  return result;
}

export async function execute(action, text, env = process.env) {
  if (!Object.hasOwn(actions, action)) throw Error('Unknown release action');
  const product = actions[action][0];
  const item = candidate(text, product);
  if (
    env.GITHUB_SHA !== item.source ||
    env.GITHUB_REPOSITORY !== 'werg/' + product ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    !['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME)
  )
    throw Error('Wrong source for release workflow');
  const { base, pins, sources } = releasePins(env.RELEASE_CHANNELS);
  const check = (state) => {
    if (state.policy !== policy || !state.enabled || products.some((p) => state.pins?.[p] !== pins[p]))
      throw Error('Wrong or inactive team release policy');
    return state;
  };
  let status = check(await request(base + '/status'));
  const revision = status.revision;
  const wait = async (predicate) => {
    const until = Date.now() + 2 * 3600000;
    while (!predicate()) {
      if (Date.now() > until) throw Error('Release did not advance before the job deadline');
      status = check(await request(base + '/wait?next=' + status.next));
      if (status.revision !== revision) throw Error('Release policy changed');
    }
  };
  async function submit(step, plan, nodes) {
    const body = { action: step, revision, text, plan };
    const endpoint = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
    endpoint.searchParams.set('audience', audience(base, body));
    const { value } = await request(endpoint, {
      headers: { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    });
    if (!value) throw Error('Missing workflow identity');
    status = check(
      await request(base + '/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + value },
        body: JSON.stringify({ ...body, nodes }),
      })
    );
    if (status.revision !== revision || (plan && status.id !== plan)) throw Error('Release plan changed');
    return status.id;
  }
  const verifyStaging = (expected, registry = false) =>
    verifyPair(text, 'staging', sources, {
      expected,
      revision,
      registry,
      reusePackages: status.production.chronolog?.digest === status.plan.packages,
    });
  if (action === 'stage-host') {
    const manifest = JSON.parse(text);
    await wait(() =>
      [status.staged, status.production].some((rows) => rows.chronolog?.source === manifest.chronolog.source)
    );
    const id = await submit(action, undefined, await homeNodes(item.entries.find((e) => e.key === 'template/home')));
    await verifyStaging(id);
    if (env.GITHUB_OUTPUT) await appendFile(env.GITHUB_OUTPUT, 'plan=' + id + '\n');
    return id;
  }
  if (action === 'approve-host' || action === 'observe-host') {
    const plan = env.STAGED_PLAN;
    if (!plan || plan !== status.plan?.id || item.digest !== status.plan.host)
      throw Error('Missing exact staging receipt');
    if (action === 'observe-host') return submit(action, plan);
    await verifyStaging(plan);
    if (status.plan.status !== 'live') {
      await submit(action, plan);
      await wait(() => {
        if (status.plan.id !== plan) throw Error('Superseded host');
        return status.registry === status.plan.packages;
      });
      await verifyStaging(plan, true);
      await submit('deploy-host', plan);
    }
    await verifyPair(text, 'production', sources, { expected: plan, revision });
    return plan;
  }
  if (product === 'tendriller') throw Error('Deployment requires staging acceptance');
  const pin = product === 'chronolog' ? sources.packages : sources.os;
  const staged = action.startsWith('stage-');
  if (action === 'promote-os' && env.STAGED_OS_SHA256 !== item.digest) throw Error('Changed OS catalog');
  if (!staged) await verifyDeployment(text, 'staging', pin);
  const id = await submit(action, staged ? undefined : item.digest);
  await verifyDeployment(text, staged ? 'staging' : 'production', pin);
  if (action === 'stage-chronolog') {
    await wait(() => {
      if (status.staged.chronolog.digest !== item.digest) throw Error('Superseded package set');
      return status.production.chronolog?.digest === item.digest;
    });
    await verifyDeployment(text, 'production', pin);
  }
  return id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(await execute(process.argv[2], await readFile(process.argv[3] || 'dist/manifest.json', 'utf8')));

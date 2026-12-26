// Unidirectional post-publish / post-deploy release recorder.
// Each workflow mints a short-lived GitHub OIDC token scoped to one manifest and
// records its verified release onto the team's Chronolog release log — never
// blocking publishing or deployment on circular cross-repo approval.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { actions, audience, candidate, policy, products } from '../contract/release-plan.ts';
import { verifyDeployment } from './release-channel.ts';
import { homeNodes, platformNodes, type HomeReleaseEntry, type PlatformReleaseEntry } from './release-home.ts';
import { releasePins } from './release-pins.ts';

async function request(url: string | URL, options: RequestInit = {}): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(90000),
    ...options,
    redirect: 'error',
    cache: 'no-store',
  });
  const result = (await response.json()) as Record<string, unknown>;
  if (!response.ok) {
    throw Error('Release request failed (' + response.status + ') ' + (typeof result.error === 'string' ? result.error : ''));
  }
  return result;
}

export async function execute(action: string, text: string, env: NodeJS.ProcessEnv = process.env): Promise<unknown> {
  if (!Object.hasOwn(actions, action)) throw Error('Unknown release action: ' + action);
  if (!env.RELEASE_CHANNELS) {
    console.log(`Skipping Chronolog release record (${action}): RELEASE_CHANNELS is not configured.`);
    return null;
  }
  const actionSpec = actions[action as keyof typeof actions];
  if (!actionSpec) throw Error('Unknown release action: ' + action);
  const product = actionSpec[0];
  const item = candidate(text, product);
  if (
    env.GITHUB_SHA !== item.source ||
    env.GITHUB_REPOSITORY !== 'werg/' + product ||
    env.GITHUB_REF !== 'refs/heads/main' ||
    !['push', 'workflow_dispatch'].includes(env.GITHUB_EVENT_NAME ?? '')
  ) {
    throw Error('Wrong source for release workflow');
  }
  const { base, pins, sources } = releasePins(env.RELEASE_CHANNELS);
  const status = await request(base + '/status');
  const statusPins = status.pins as Record<string, string> | undefined;
  if (status.policy !== policy || !status.enabled || products.some((p: string) => statusPins?.[p] !== pins[p])) {
    throw Error('Wrong or inactive team release policy');
  }
  const revision = status.revision;
  if (typeof revision !== 'number') throw Error('Missing release policy revision');
  const body = { action, revision, text };
  const endpoint = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL ?? '');
  endpoint.searchParams.set('audience', audience(base, body));
  const { value } = await request(endpoint, {
    headers: { Authorization: 'Bearer ' + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
  });
  if (!value) throw Error('Missing workflow identity');
  const nodes =
    product === 'tendriller'
      ? [
          ...(await homeNodes(item.entries.find(e => e.key === 'template/home') as HomeReleaseEntry)),
          ...(await platformNodes(item.entries.find(e => e.key === 'shell/tendriller-platform/files') as PlatformReleaseEntry)),
        ]
      : undefined;
  const recorded = await request(base + '/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + value },
    body: JSON.stringify({ ...body, nodes }),
  });
  const pin = product === 'chronolog' ? sources.packages : product === 'chronolog-os' ? sources.os : sources.host;
  const stream = action === 'record-host-staging' ? 'staging' : 'production';
  await verifyDeployment(text, stream, pin);
  return recorded.id;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href) {
  const actionArg = process.argv[2];
  if (!actionArg) throw Error('Usage: node scripts/hosted-release.ts <action> [manifest]');
  const id = await execute(actionArg, await readFile(process.argv[3] || 'dist/manifest.json', 'utf8'));
  if (id) console.log(id);
}

function resolvePath(p: string): string {
  return new URL(p, 'file://' + process.cwd() + '/').pathname;
}

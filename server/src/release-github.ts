import type { Env } from './env';
import { actions, audience, repositories, type Submission } from '../../contract/release-plan.ts';

const issuer = 'https://token.actions.githubusercontent.com';
const need = (condition: unknown, detail: string) => {
  if (!condition) throw Error(detail);
};
const bytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const decode = (s: string) => JSON.parse(new TextDecoder().decode(bytes(s)));

export async function verifyWorkflow(
  base: string,
  input: Submission,
  token: string,
  app: Pick<Env, 'GITHUB_CLIENT_ID' | 'GITHUB_CLIENT_SECRET'>,
  request = fetch,
  now = Date.now()
) {
  need(Object.hasOwn(actions, input.action), 'Unknown release action');
  const [product, environment, ...checks] = actions[input.action]!;
  const [repoId, workflow] = repositories[product]!;
  const repo = 'werg/' + product;
  // The members each answer is read for; every one that matters is compared below.
  type Answers = {
    keys: { keys: (JsonWebKey & { kid?: string })[] };
    branch: { protected?: unknown; commit: { sha: string } };
    jobs: { total_count?: unknown; jobs: { name?: unknown; run_attempt: number; head_sha?: unknown; conclusion?: unknown }[] };
    compare: { status?: unknown };
  };
  const get = async <K extends keyof Answers>(kind: K, url: string): Promise<Answers[K]> => {
    const headers = new Headers({ 'User-Agent': 'Tendriller-Releases', Accept: 'application/json' });
    // Public REST reads use the host's OAuth app quota. The separate signing
    // key endpoint gets no client credentials, even when both share a fetcher.
    if (kind !== 'keys') {
      need(new URL(url).origin === 'https://api.github.com', 'Unexpected GitHub API origin');
      const { GITHUB_CLIENT_ID: id, GITHUB_CLIENT_SECRET: secret } = app;
      need(id && secret, 'Configure the GitHub OAuth app before enabling releases');
      headers.set('Authorization', 'Basic ' + btoa(id + ':' + secret));
    }
    const res = await request(url, {
      // Workers return redirects in manual mode. The res.ok check below rejects every 3xx.
      redirect: 'manual',
      headers,
    });
    need(res.ok, 'Cannot verify GitHub evidence: ' + kind + ' HTTP ' + res.status);
    return (await res.json()) as Answers[K];
  };
  const parts = token.split('.');
  need(parts.length === 3 && token.length <= 16384, 'Missing workflow proof');
  const [header, payload, signature] = parts as [string, string, string];
  const h = decode(header);
  need(h.alg === 'RS256' && typeof h.kid === 'string', 'Wrong signing algorithm');
  const keys = await get('keys', issuer + '/.well-known/jwks');
  const jwk = keys.keys.find(k => k.kid === h.kid && k.kty === 'RSA');
  need(jwk, 'Unknown workflow key');
  const key = await crypto.subtle.importKey('jwk', jwk!, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, [
    'verify',
  ]);
  need(
    await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      key,
      bytes(signature),
      new TextEncoder().encode(header + '.' + payload)
    ),
    'Invalid workflow proof'
  );
  const c = decode(payload);
  const ref = 'refs/heads/main';
  need(
    c.iss === issuer &&
      c.aud === audience(base, input) &&
      Number.isSafeInteger(c.exp) &&
      c.exp * 1000 > now &&
      Number.isSafeInteger(c.nbf) &&
      c.nbf * 1000 <= now &&
      c.iat * 1000 >= now - 600000 &&
      c.iat * 1000 <= now + 30000 &&
      c.repository === repo &&
      c.repository_id === repoId &&
      c.repository_owner_id === '603348' &&
      c.ref === ref &&
      c.workflow_ref === repo + '/.github/workflows/' + workflow + '@' + ref &&
      c.workflow_sha === c.sha &&
      c.environment === environment &&
      ['push', 'workflow_dispatch'].includes(c.event_name) &&
      /^[a-f0-9]{40}$/.test(c.sha) &&
      /^\d+$/.test(c.run_id) &&
      /^\d+$/.test(c.run_attempt),
    'Unexpected workflow identity'
  );
  const api = 'https://api.github.com/repos/' + repo;
  const [branch, jobs] = await Promise.all([
    get('branch', api + '/branches/main'),
    get('jobs', api + '/actions/runs/' + c.run_id + '/jobs?filter=latest&per_page=100'),
  ]);
  need(branch.protected === true, 'Protected main has changed');
  if (branch.commit.sha !== c.sha) {
    // Allow recording a verified release commit that remains an ancestor of protected main
    // (when newer commits landed on main during the build); reject diverged/force-pushed commits.
    const compare = await get('compare', api + '/compare/' + c.sha + '...' + branch.commit.sha);
    need(compare.status === 'ahead' || compare.status === 'identical', 'Protected main has changed');
  }
  need(jobs.total_count === jobs.jobs.length, 'Incomplete job list');
  for (const name of checks) {
    const matches = jobs.jobs.filter(job => job.name === name);
    const job = matches[0];
    need(
      matches.length === 1 &&
        job !== undefined &&
        job.run_attempt <= Number(c.run_attempt) &&
        job.head_sha === c.sha &&
        job.conclusion === 'success',
      'Required check incomplete: ' + name
    );
  }
  return { sha: c.sha as string, run: String(c.run_id), attempt: Number(c.run_attempt), product };
}

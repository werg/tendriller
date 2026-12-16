import { actions, audience, repositories, type Submission } from '../../contract/release-plan.mjs';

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
  request = fetch,
  now = Date.now()
) {
  need(Object.hasOwn(actions, input.action), 'Unknown release action');
  const [product, environment, ...checks] = actions[input.action]!;
  const [repoId, workflow] = repositories[product]!;
  const repo = 'werg/' + product;
  const get = async (url: string) => {
    const res = await request(url, {
      // Workers return redirects in manual mode. The res.ok check below rejects every 3xx.
      redirect: 'manual',
      headers: { 'User-Agent': 'Tendriller-Releases', Accept: 'application/json' },
    });
    need(res.ok, 'Cannot verify GitHub evidence');
    return (await res.json()) as any;
  };
  const parts = token.split('.');
  need(parts.length === 3 && token.length <= 16384, 'Missing workflow proof');
  const [header, payload, signature] = parts as [string, string, string];
  const h = decode(header);
  need(h.alg === 'RS256' && typeof h.kid === 'string', 'Wrong signing algorithm');
  const keys = await get(issuer + '/.well-known/jwks');
  const jwk = keys.keys.find((k: JsonWebKey & { kid: string }) => k.kid === h.kid && k.kty === 'RSA');
  need(jwk, 'Unknown workflow key');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, [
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
    get(api + '/branches/main'),
    get(api + '/actions/runs/' + c.run_id + '/jobs?filter=latest&per_page=100'),
  ]);
  need(branch.protected === true && branch.commit.sha === c.sha, 'Protected main has changed');
  need(jobs.total_count === jobs.jobs.length, 'Incomplete job list');
  for (const name of checks) {
    const matches = jobs.jobs.filter((job: { name: string }) => job.name === name);
    need(
      matches.length === 1 &&
        matches[0].run_attempt <= Number(c.run_attempt) &&
        matches[0].head_sha === c.sha &&
        matches[0].conclusion === 'success',
      'Required check incomplete: ' + name
    );
  }
  return { sha: c.sha as string, run: String(c.run_id), attempt: Number(c.run_attempt), product };
}

// Unidirectional signed release recording: each repository builds, verifies, and
// publishes/deploys independently, then records its verified release on its
// Chronolog release log. No circular pre-deploy gating or cross-repo waiting.
import { digest, releaseEntries } from './release-manifest.ts';
import type { ReleaseEntry } from './release-manifest.ts';

export type Entry = ReleaseEntry;

export interface Submission {
  action: string;
  text: string;
  revision: number;
}

export interface Candidate {
  entries: Entry[];
  source: string;
  version: string;
  digest: string;
  run: string;
  revision: number;
}

export interface ReleasePlanState {
  policy: string;
  enabled: boolean;
  revision: number;
  next: number;
  staged: Record<string, Candidate>;
  production: Record<string, Candidate>;
  os: Record<string, Candidate>;
  revoked: Record<string, boolean>;
  registry?: string;
  live?: string;
}

export type State = ReleasePlanState;

export const products = ['chronolog-os', 'chronolog', 'tendriller'] as const;

/** Each product's GitHub repository id, workflow and manifest format. */
export const repositories: Record<string, [string, string, string]> = {
  'chronolog-os': ['1489617468', 'publish-wasm-os.yml', 'chronolog-os-release/v1'],
  chronolog: ['1350446872', 'release.yml', 'chronolog-npm-release/v1'],
  tendriller: ['1456933324', 'service.yml', 'tendriller-core-release'],
};

/** Each action's product, stream and the checks it needs. */
export const actions: Record<string, [string, string, ...string[]]> = {
  'record-os': ['chronolog-os', 'release', 'build-and-verify', 'publish-archives', 'verify-registry'],
  'record-chronolog': ['chronolog', 'release', 'publish-packages', 'verify-registry'],
  'record-host-staging': ['tendriller', 'staging', 'Check', 'Public package artifacts'],
  'record-host-production': [
    'tendriller',
    'production',
    'staging',
    'staging_acceptance / acceptance',
    'staging_mcp_qualification / qualify (staging)',
  ],
};

export const hash = (value: unknown): string => digest(JSON.stringify(value));

export function audience(base: string, event: Submission): string {
  return base + '/' + hash([policy, event.revision, event.action, digest(event.text)]);
}

export const policy = hash({ version: 2, repositories, actions });

export const initial = (): ReleasePlanState => ({
  policy,
  enabled: true,
  revision: 1,
  next: 1,
  staged: {},
  production: {},
  os: {},
  revoked: {},
});

function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}

/** A release manifest's entries, source commit, digest and version, checked for `product`. */
export function candidate(text: string, product: string): Omit<Candidate, 'run' | 'revision'> {
  const manifest = JSON.parse(text) as { format?: unknown; source_commit: string };
  const repo = Object.hasOwn(repositories, product) ? repositories[product] : undefined;
  requireThat(repo !== undefined && manifest.format === repo[2], 'Wrong product');
  const entries = releaseEntries(text);
  const first = entries[0];
  requireThat(first !== undefined, 'Release manifest has no entries');
  return { entries, source: manifest.source_commit, digest: digest(text), version: first.version };
}

/**
 * Record one verified release. The same bytes again change nothing (no writes and no proof).
 */
export function advance(
  before: ReleasePlanState,
  event: Submission & { run: string; attempt: number; sha: string; at: number },
): {
  state: ReleasePlanState;
  writes: { product: string; stream: string; value: Candidate }[];
  id: string;
  proof?: Record<string, unknown>;
} {
  const { action, text, run, sha, at } = event;
  requireThat(
    before.enabled && before.policy === policy && event.revision === before.revision,
    'Inactive release policy',
  );
  const spec = Object.hasOwn(actions, action) ? actions[action] : undefined;
  requireThat(spec !== undefined, 'Unknown release action');
  const product = spec[0];
  const repo = repositories[product];
  requireThat(repo !== undefined, 'Unknown release product');
  const item = candidate(text, product);
  requireThat(sha === item.source && /^[0-9]+$/.test(run) && Number.isSafeInteger(at), 'Wrong source or run');
  requireThat(!before.revoked[item.digest], 'Revoked candidate');

  const stream = action === 'record-host-staging' ? 'staging' : 'production';
  const bucket = stream === 'staging' ? 'staged' : 'production';
  const state = structuredClone(before);
  const current = state[bucket][product];

  if (current && BigInt(current.run) > BigInt(run)) throw Error('Superseded run');
  if (current?.source === sha && current.digest !== item.digest) throw Error('Different bytes for the same commit');
  if (current?.digest === item.digest && current.revision === state.revision) {
    return { state: before, writes: [], id: item.digest };
  }
  const firstEntry = item.entries[0];
  requireThat(firstEntry !== undefined, 'Release manifest has no entries');
  if (product === 'chronolog-os') {
    const prior = state.os[firstEntry.key];
    requireThat(!prior || prior.digest === item.digest, 'OS set already published');
  }
  if (product === 'chronolog') {
    requireThat(
      !current || current.version !== item.version || current.digest === item.digest,
      'Package version already published',
    );
  }

  const record: Candidate = { ...item, run, revision: state.revision };
  state[bucket][product] = record;
  if (product === 'chronolog-os') state.os[firstEntry.key] = record;
  if (action === 'record-host-production') state.live = item.digest;
  if (action === 'record-chronolog') state.registry = item.digest;

  const writes = [{ product, stream, value: record }];
  state.next++;
  return {
    state,
    writes,
    id: item.digest,
    proof: {
      action,
      repository: repo[0],
      workflow: repo[1],
      checks: spec.slice(2),
      run,
      attempt: event.attempt,
      sha,
      at,
      digest: item.digest,
      revision: state.revision,
      policy,
      id: item.digest,
      seq: before.next,
    },
  };
}

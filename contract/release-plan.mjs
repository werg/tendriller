// Unidirectional signed release recording: each repository builds, verifies, and
// publishes/deploys independently, then records its verified release on its
// Chronolog release log. No circular pre-deploy gating or cross-repo waiting.
import { digest, releaseEntries } from './release-manifest.mjs';

/** @typedef {import('./release-manifest.mjs').ReleaseEntry} Entry */
/** @typedef {{ action: string, text: string, revision: number }} Submission */
/** @typedef {{ entries: Entry[], source: string, version: string, digest: string, run: string, revision: number }} Candidate */
/**
 * @typedef {{
 *   policy: string,
 *   enabled: boolean,
 *   revision: number,
 *   next: number,
 *   staged: Record<string, Candidate>,
 *   production: Record<string, Candidate>,
 *   os: Record<string, Candidate>,
 *   revoked: Record<string, boolean>,
 *   registry?: string,
 *   live?: string,
 * }} State
 */

export const products = ['chronolog-os', 'chronolog', 'tendriller'];
/** Each product's GitHub repository id, workflow and manifest format. @type {Record<string, [string, string, string]>} */
export const repositories = {
  'chronolog-os': ['1489617468', 'publish-wasm-os.yml', 'chronolog-os-release/v1'],
  chronolog: ['1350446872', 'release.yml', 'chronolog-npm-release/v1'],
  tendriller: ['1456933324', 'service.yml', 'tendriller-core-release'],
};
/** Each action's product, stream and the checks it needs. @type {Record<string, [string, string, ...string[]]>} */
export const actions = {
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
/** @param {unknown} value */
export const hash = (value) => digest(JSON.stringify(value));
/** @param {string} base @param {Submission} event */
export function audience(base, event) {
  return base + '/' + hash([policy, event.revision, event.action, digest(event.text)]);
}
export const policy = hash({ version: 2, repositories, actions });
/** @returns {State} */
export const initial = () => ({
  policy,
  enabled: true,
  revision: 1,
  next: 1,
  staged: {},
  production: {},
  os: {},
  revoked: {},
});
/** @type {(ok: unknown, message: string) => asserts ok} */
const requireThat = (ok, message) => {
  if (!ok) throw Error(message);
};

/** A release manifest's entries, source commit, digest and version, checked for `product`. @param {string} text @param {string} product */
export function candidate(text, product) {
  const manifest = JSON.parse(text);
  requireThat(Object.hasOwn(repositories, product) && manifest.format === repositories[product][2], 'Wrong product');
  const entries = releaseEntries(text);
  return { entries, source: manifest.source_commit, digest: digest(text), version: entries[0].version };
}

/**
 * Record one verified release. The same bytes again change nothing (no writes and no proof).
 * @param {State} before
 * @param {Submission & { run: string, attempt: number, sha: string, at: number }} event
 * @returns {{ state: State, writes: { product: string, stream: string, value: Candidate }[], id: string, proof?: Record<string, unknown> }}
 */
export function advance(before, event) {
  const { action, text, run, sha, at } = event;
  requireThat(
    before.enabled && before.policy === policy && event.revision === before.revision,
    'Inactive release policy'
  );
  requireThat(Object.hasOwn(actions, action), 'Unknown release action');
  const product = actions[action][0];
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
  if (product === 'chronolog-os') {
    const prior = state.os[item.entries[0].key];
    requireThat(!prior || prior.digest === item.digest, 'OS set already published');
  }
  if (product === 'chronolog') {
    requireThat(
      !current || current.version !== item.version || current.digest === item.digest,
      'Package version already published'
    );
  }

  const record = { ...item, run, revision: state.revision };
  state[bucket][product] = record;
  if (product === 'chronolog-os') state.os[item.entries[0].key] = record;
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
      repository: repositories[product][0],
      workflow: repositories[product][1],
      checks: actions[action].slice(2),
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

// Inputs are authenticated by the host. A release decision never follows
// mutable staging URLs or imports a second copy of Git history.
import { digest, releaseEntries, osCatalog, osEntry } from './release-manifest.mjs';

export const products = ['chronolog-os', 'chronolog', 'tendriller'];
export const repositories = {
  'chronolog-os': ['1489617468', 'publish-wasm-os.yml', 'chronolog-os-release/v1'],
  chronolog: ['1350446872', 'release.yml', 'chronolog-npm-release/v1'],
  tendriller: ['1456933324', 'service.yml', 'tendriller-core-release'],
};
export const actions = {
  'stage-os': ['chronolog-os', 'release', 'build-and-verify'],
  'promote-os': ['chronolog-os', 'release', 'verify-registry', 'publish-archives'],
  'stage-chronolog': [
    'chronolog',
    'release',
    'portable-evidence (linux-x64-gnu, ubuntu-24.04)',
    'portable-evidence (darwin-arm64, macos-15)',
    'portable-evidence (win32-x64, windows-latest)',
  ],
  'record-chronolog': ['chronolog', 'release', 'publish-packages', 'verify-registry'],
  'stage-host': [
    'tendriller',
    'staging',
    'Check',
    'Build cache audit',
    'Performance and regression gate',
    'Public package artifacts',
    'Native owner attachment and crash recovery',
    'browser',
    'Resident publication, recovery and signal freshness',
    'network-qualification / network-first-app',
    'sql-starter / Guarded SQL starter from public artifacts',
    'speech-qualification / real-model',
    'publish / publish',
  ],
  'approve-host': [
    'tendriller',
    'production',
    'staging',
    'staging_acceptance / acceptance',
    'staging_mcp_qualification / qualify (staging)',
  ],
  'deploy-host': [
    'tendriller',
    'production',
    'staging',
    'staging_acceptance / acceptance',
    'staging_mcp_qualification / qualify (staging)',
  ],
  'observe-host': [
    'tendriller',
    'production',
    'staging',
    'staging_acceptance / acceptance',
    'staging_mcp_qualification / qualify (staging)',
  ],
};
export const hash = (value) => digest(JSON.stringify(value));
export function audience(base, event) {
  return base + '/' + hash([policy, event.revision, event.action, event.plan ?? null, digest(event.text)]);
}
export const policy = hash({ version: 1, repositories, actions });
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
const requireThat = (ok, message) => {
  if (!ok) throw Error(message);
};

export function candidate(text, product) {
  const manifest = JSON.parse(text);
  requireThat(Object.hasOwn(repositories, product) && manifest.format === repositories[product][2], 'Wrong product');
  const entries = releaseEntries(text);
  return { entries, source: manifest.source_commit, digest: digest(text), version: entries[0].version };
}
export function matches(host, packages) {
  return (
    packages &&
    packages.source === host.chronolog?.source &&
    packages.entries[0].sha256 === host.artifacts.find((a) => a.role === 'session')?.sha256 &&
    packages.entries[1].sha256 === host.chronolog.packSha256
  );
}
export function planId(pins, host, packages, system, revision) {
  return hash([
    'team-release/v1',
    policy,
    revision,
    pins.tendriller,
    host,
    pins.chronolog,
    packages,
    pins['chronolog-os'],
    system,
  ]);
}

export function advance(before, event, pins) {
  const { action, text, plan, run, sha, at } = event;
  requireThat(
    before.enabled && before.policy === policy && event.revision === before.revision,
    'Inactive release policy'
  );
  requireThat(Object.hasOwn(actions, action), 'Unknown release action');
  const product = actions[action][0];
  const item = candidate(text, product);
  requireThat(sha === item.source && /^[0-9]+$/.test(run) && Number.isSafeInteger(at), 'Wrong source or run');
  const state = structuredClone(before);
  const proof = {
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
  };
  const last = state.staged[product];
  requireThat(!state.revoked[item.digest], 'Revoked candidate');
  const writes = [];
  function publish(name, stream, value) {
    if (stream === 'production') state.production[name] = value;
    writes.push({ product: name, stream, value });
  }
  if (action.startsWith('stage-')) {
    if (last && BigInt(last.run) > BigInt(run)) throw Error('Superseded run');
    if (last?.source === sha && last.digest !== item.digest) throw Error('Different bytes for the same commit');
    if (
      last?.digest === item.digest &&
      last.revision === state.revision &&
      (product !== 'tendriller' || state.plan?.id)
    )
      return { state: before, writes, id: product === 'tendriller' ? state.plan.id : item.digest };
    if (product === 'chronolog-os') {
      const prior = state.os[item.entries[0].key];
      requireThat(!prior || prior.digest === item.digest, 'OS set already published');
    }
    if (product === 'chronolog') {
      const current = state.production.chronolog;
      requireThat(
        !current || current.version !== item.version || current.digest === item.digest,
        'Package version already published'
      );
      requireThat(
        !state.plan ||
          ['live', 'abandoned'].includes(state.plan.status) ||
          state.plan.packages === item.digest ||
          state.plan.packages === current?.digest,
        'Another release needs the staged packages'
      );
    }
    if (product === 'tendriller') {
      const manifest = JSON.parse(text);
      const packages = matches(manifest, state.production.chronolog)
        ? state.production.chronolog
        : state.staged.chronolog;
      requireThat(matches(manifest, packages), 'Matching Chronolog packages required');
      const key = osEntry(osCatalog(manifest.os.archives, sha)).key;
      const os = state.os[key];
      requireThat(os && !state.revoked[os.digest] && !state.revoked[packages.digest], 'Approved dependencies required');
      requireThat(
        !state.plan || !['authorized', 'deploying'].includes(state.plan.status),
        'Finish the previous rollout first'
      );
      state.plan = {
        id: planId(pins, item.digest, packages.entries, os.entries[0].sha256, state.revision),
        host: item.digest,
        packages: packages.digest,
        os: os.digest,
        status: 'staged',
        revision: state.revision,
      };
    }
    state.staged[product] = { ...item, run, revision: state.revision };
    publish(product, 'staging', state.staged[product]);
  } else {
    requireThat(last?.digest === item.digest && last.revision === state.revision && plan, 'Staging mismatch');
    if (action === 'record-chronolog') {
      requireThat(
        state.production.chronolog?.digest === item.digest && plan === item.digest,
        'Package set was not authorized'
      );
      if (state.registry === plan) return { state: before, writes, id: plan };
      state.registry = plan;
    } else if (action === 'promote-os') {
      requireThat(plan === item.digest, 'OS digest mismatch');
      if (state.os[item.entries[0].key]) return { state: before, writes, id: plan };
      state.os[item.entries[0].key] = last;
      publish(product, 'production', last);
    } else {
      const p = state.plan;
      requireThat(
        p?.id === plan &&
          p.host === item.digest &&
          p.revision === state.revision &&
          [state.production.chronolog?.digest, state.staged.chronolog?.digest].includes(p.packages) &&
          !state.revoked[p.packages] &&
          !state.revoked[p.os],
        'Plan changed'
      );
      const steps = {
        'approve-host': ['staged', 'authorized'],
        'deploy-host': ['authorized', 'deploying'],
        'observe-host': ['deploying', 'live'],
      };
      const [from, to] = steps[action];
      if (p.status === to) return { state: before, writes, id: plan };
      if (action === 'approve-host' && p.status === 'deploying') return { state: before, writes, id: plan };
      requireThat(p.status === from, 'Unexpected rollout step');
      if (action === 'approve-host' && p.packages !== state.production.chronolog?.digest)
        publish('chronolog', 'production', state.staged.chronolog);
      if (action === 'deploy-host') {
        requireThat(state.registry === p.packages, 'Registry not verified');
        publish('tendriller', 'production', last);
      }
      if (action === 'observe-host') {
        requireThat(event.observed === sha, 'Deployment not observed');
        state.live = p.id;
      }
      p.status = to;
    }
  }
  const id = product === 'tendriller' ? state.plan.id : item.digest;
  state.next++;
  return {
    state,
    writes,
    id,
    proof: { ...proof, id, ...(product === 'tendriller' ? { plan: state.plan } : {}), seq: before.next },
  };
}

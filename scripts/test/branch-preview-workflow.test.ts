import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

interface BranchPreviewScript {
  branchKey(branch: string): string;
  select(args: Record<string, unknown>): Promise<void>;
  current(args: Record<string, unknown>): Promise<boolean>;
  finishCleanup(args: Record<string, unknown>): Promise<void>;
  rotatePreviews(args: Record<string, unknown>): Promise<void>;
}

const require = createRequire(import.meta.url);
const preview = require('../../.github/scripts/branch-preview.cjs') as BranchPreviewScript;

const sha = 'a'.repeat(40);
const newerSha = 'b'.repeat(40);
const branch = 'preview/live-previews';

interface WorkflowRunPayload {
  status: string;
  conclusion: string;
  event: string;
  head_sha: string;
  path: string;
  head_branch: string;
  head_repository: { full_name: string } | null;
}

interface DeploymentRecord {
  id: number;
  environment?: string;
  payload?: { controller?: string; branch?: string };
}

interface FixtureOptions {
  eventName?: string;
  latest?: string | null;
  run?: Partial<WorkflowRunPayload>;
  inputs?: Record<string, unknown>;
  ref?: string;
  refError?: unknown;
}

type CallEntry = [string, ...unknown[]];

function fixture({
  eventName = 'workflow_run',
  latest = sha,
  run = {},
  inputs = {},
  ref = 'refs/heads/main',
  refError,
}: FixtureOptions = {}) {
  const calls: CallEntry[] = [];
  const outputs: Record<string, unknown> = {};
  const context = {
    eventName,
    ref,
    repo: { owner: 'werg', repo: 'tendriller' },
    runId: 42,
    serverUrl: 'https://github.com',
    payload: {
      repository: { default_branch: 'main' },
      ref: branch,
      ref_type: 'branch',
      inputs,
      workflow_run: {
        status: 'completed',
        conclusion: 'success',
        event: 'push',
        head_sha: sha,
        path: '.github/workflows/service.yml',
        head_branch: branch,
        head_repository: { full_name: 'werg/tendriller' },
        ...run,
      },
    },
  };
  const summary = {
    addHeading(value: string) { calls.push(['heading', value]); return this; },
    addRaw(value: string) { calls.push(['summary', value]); return this; },
    addLink(...values: string[]) { calls.push(['link', ...values]); return this; },
    async write() { calls.push(['summaryWrite']); },
  };
  const core = {
    setOutput(name: string, value: unknown) { outputs[name] = value; },
    notice(value: string) { calls.push(['notice', value]); },
    setFailed(value: string) { calls.push(['failed', value]); },
    summary,
  };
  const github = {
    rest: {
      git: {
        async getRef(args: { owner: string; repo: string; ref: string }) {
          calls.push(['getRef', args]);
          if (refError) throw refError;
          if (latest === null) throw Object.assign(new Error('Not found'), { status: 404 });
          return { data: { ref: `refs/${args.ref}`, object: { type: 'commit', sha: latest } } };
        },
      },
      actions: { listWorkflowRuns() {} },
      repos: {
        listDeployments() {},
        async createDeployment(args: unknown) { calls.push(['createDeployment', args]); return { data: { id: 123 } }; },
        async createDeploymentStatus(args: { deployment_id: number; state: string }) { calls.push(['status', args]); },
      },
    },
    async paginate(method: unknown, args: Record<string, unknown>) {
      calls.push(['paginate', args]);
      return method === github.rest.actions.listWorkflowRuns ? github.runs : github.deployments;
    },
    runs: [] as WorkflowRunPayload[],
    deployments: [] as DeploymentRecord[],
  };
  return { github, context, core, calls, outputs };
}

test('successful trusted CI selects exactly its current preview branch commit', async () => {
  const f = fixture();
  await preview.select({ ...f, env: {} });
  assert.equal(f.outputs.action, 'deploy');
  assert.equal(f.outputs.branch, branch);
  assert.equal(f.outputs.sha, sha);
  assert.match(String(f.outputs.environment), /^preview\/[a-f0-9]{12}$/);
  assert.deepEqual(f.calls.find((call) => call[0] === 'getRef')?.[1], { owner: 'werg', repo: 'tendriller', ref: `heads/${branch}` });
});

test('forks and unsuccessful or unsupported CI events never access a privileged branch', async () => {
  const runs: Array<Partial<WorkflowRunPayload>> = [
    { head_repository: { full_name: 'outsider/tendriller' }, event: 'pull_request' },
    { head_repository: null },
    { conclusion: 'failure' },
    { status: 'in_progress' },
    { path: '.github/workflows/other.yml' },
    { event: 'pull_request' },
    { event: 'pull_request_target' },
    { event: 'schedule' },
    { head_sha: 'invalid' },
    { head_branch: 'main' },
  ];
  for (const run of runs) {
    const f = fixture({ run });
    await preview.select({ ...f, env: {} });
    assert.deepEqual(f.outputs, {});
    assert.deepEqual(f.calls, []);
  }
});

test('an old successful run cannot replace a newer preview or recreate a deleted branch', async () => {
  for (const latest of [newerSha, null]) {
    const f = fixture({ latest });
    await preview.select({ ...f, env: {} });
    assert.deepEqual(f.outputs, {});
    assert.equal(f.calls.some((call) => call[0] === 'notice'), true);
  }
});

test('tag deletion and recreated branches do not delete preview resources', async () => {
  const tag = fixture({ eventName: 'delete', latest: null });
  tag.context.payload.ref_type = 'tag';
  await preview.select({ ...tag, env: {} });
  assert.deepEqual(tag.outputs, {});
  assert.deepEqual(tag.calls, []);
  const recreated = fixture({ eventName: 'delete' });
  await preview.select({ ...recreated, env: {} });
  assert.deepEqual(recreated.outputs, {});
});

test('manual deployment requires a passing trusted CI run for the exact branch head', async () => {
  const f = fixture({ eventName: 'workflow_dispatch', inputs: { branch, action: 'deploy' } });
  const good = f.context.payload.workflow_run;
  f.github.runs = [{ ...good, head_sha: newerSha }, { ...good, head_repository: { full_name: 'outsider/tendriller' } }];
  await assert.rejects(preview.select({ ...f, env: {} }), /successful Public service CI run/);
  assert.deepEqual(f.outputs, {});
  f.github.runs.push(good);
  await preview.select({ ...f, env: {} });
  assert.equal(f.outputs.sha, sha);
  const query = f.calls.find((call) => call[0] === 'paginate')?.[1] as Record<string, unknown>;
  assert.equal(query.workflow_id, 'service.yml');
  assert.equal(query.head_sha, sha);
});

test('manual controller cannot run from an arbitrary branch or deploy the default branch', async () => {
  const f = fixture({ eventName: 'workflow_dispatch', ref: `refs/heads/${branch}`, inputs: { branch, action: 'deploy' } });
  await assert.rejects(preview.select({ ...f, env: {} }), /from the default branch/);
  assert.deepEqual(f.calls, []);
  f.context.ref = 'refs/heads/main';
  f.context.payload.inputs.branch = 'main';
  await assert.rejects(preview.select({ ...f, env: {} }), /non-default/);
  assert.deepEqual(f.calls, []);
});

test('API permission and network failures are never treated as a deleted branch', async () => {
  for (const status of [401, 403, 429, 500]) {
    const f = fixture({ eventName: 'delete', refError: Object.assign(new Error('API unavailable'), { status }) });
    await assert.rejects(preview.select({ ...f, env: {} }), /API unavailable/);
    assert.deepEqual(f.outputs, {});
  }
});

test('the last-minute branch check protects both update and deletion races', async () => {
  const updated = fixture({ latest: newerSha });
  assert.equal(await preview.current({ ...updated, action: 'deploy', env: { PREVIEW_BRANCH: branch, PREVIEW_SHA: sha } }), false);
  assert.equal(updated.outputs.current, 'false');
  const recreated = fixture();
  assert.equal(await preview.current({ ...recreated, action: 'delete', env: { PREVIEW_BRANCH: branch } }), false);
  assert.equal(recreated.outputs.current, 'false');
  const deleted = fixture({ latest: null });
  assert.equal(await preview.current({ ...deleted, action: 'delete', env: { PREVIEW_BRANCH: branch } }), true);
});

test('GitHub ref prefix matches cannot masquerade as the requested branch', async () => {
  const f = fixture();
  f.github.rest.git.getRef = async () => ({ data: { ref: `refs/heads/${branch}-other`, object: { type: 'commit', sha } } });
  await assert.rejects(preview.select({ ...f, env: {} }), /exact requested branch/);
});

test('cleanup marks only this controller and branch deployments inactive', async () => {
  const f = fixture();
  f.github.deployments = [
    { id: 1, payload: { controller: 'live-branch-previews', branch } },
    { id: 2, payload: { controller: 'live-branch-previews', branch: 'other-branch' } },
    { id: 3, payload: { controller: 'other-controller', branch } },
    { id: 4 },
  ];
  await preview.finishCleanup({ ...f, env: { PREVIEW_BRANCH: branch, PREVIEW_ENVIRONMENT: 'preview/abc123' } });
  assert.deepEqual(
    f.calls.filter((call) => call[0] === 'status').map((call) => (call[1] as { deployment_id: number }).deployment_id),
    [1],
  );
  assert.equal((f.calls.find((call) => call[0] === 'status')?.[1] as { state: string }).state, 'inactive');
  assert.equal((f.calls.find((call) => call[0] === 'paginate')?.[1] as { environment: string }).environment, 'preview/abc123');
});

test('rotation removes only prior controller previews before marking them inactive', async () => {
  const f = fixture();
  const old = 'preview/older';
  f.github.deployments = [
    { id: 1, environment: `preview/${preview.branchKey(old)}`, payload: { controller: 'live-branch-previews', branch: old } },
    { id: 2, environment: `preview/${preview.branchKey(old)}`, payload: { controller: 'live-branch-previews', branch: old } },
    { id: 3, environment: `preview/${preview.branchKey(branch)}`, payload: { controller: 'live-branch-previews', branch } },
    { id: 4, environment: 'preview/other', payload: { controller: 'other-controller', branch: 'preview/other' } },
  ];
  const removed: string[] = [];
  await preview.rotatePreviews({ ...f, branch, remove: async (name: string) => { removed.push(name); } });
  assert.deepEqual(removed, [old]);
  assert.deepEqual(
    f.calls.filter((call) => call[0] === 'status').map((call) => (call[1] as { deployment_id: number }).deployment_id),
    [1, 2],
  );
  assert.equal((f.calls.find((call) => call[0] === 'paginate')?.[1] as { task: string }).task, 'deploy:preview');
});

test('failed rotation preserves the old deployment record and aborts', async () => {
  const f = fixture();
  const old = 'preview/older';
  f.github.deployments = [{
    id: 1,
    environment: `preview/${preview.branchKey(old)}`,
    payload: { controller: 'live-branch-previews', branch: old },
  }];
  await assert.rejects(preview.rotatePreviews({ ...f, branch, remove: async () => { throw new Error('cleanup failed'); } }), /cleanup failed/);
  assert.equal(f.calls.some((call) => call[0] === 'status'), false);
  f.github.deployments[0].environment = 'preview/not-owned';
  await assert.rejects(preview.rotatePreviews({ ...f, branch, remove: async () => {} }), /unexpected environment/);
});

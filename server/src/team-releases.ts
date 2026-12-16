import { hasBackup, restoreBackup, saveBackup } from './release-backup';
import { actions, advance, policy, products, type State, type Submission } from '../../contract/release-plan.mjs';
import { TeamLogs, readMethods } from './release-log';
import { verifyWorkflow } from './release-github';
import type { Env } from './env';
import type { Tendril } from './tendril';
import { json, readJson, HttpError } from './http';
import { serviceIdentity } from './service-identity';
import { publicBase } from './urls';
import { requireWritesOpen } from './service-state';

const headers = { 'Cache-Control': 'private, no-store' };
const reply = (value: unknown, status = 200) => json(value, status, headers);
const scope = 'team-releases/';
const DAY = 86400000;
export const baseFor = (env: Env, team: string) => publicBase(env) + '/team/releases/' + team;
function stub(env: Env, team: string) {
  return env.TENDRIL.get(env.TENDRIL.idFromName(scope + team));
}

// Authenticate against current account records, never a team string supplied
// by the release client. This installation publishes the werg repositories.
async function authorized(env: Env, team: string, account?: string) {
  const row = await env.ACCOUNTS.prepare(
    `SELECT m.account_id FROM team_members m
    JOIN teams t ON m.team_id=t.id JOIN identities i ON i.account_id=m.account_id
    JOIN accounts a ON a.id=m.account_id
    WHERE t.id=? AND m.role='owner' AND (m.expires_at IS NULL OR m.expires_at>?)
    AND a.suspended_at IS NULL AND i.provider='github' AND i.subject='603348'`
  )
    .bind(team, Date.now())
    .first<{ account_id: string }>();
  return !!row && (!account || row.account_id === account);
}
export async function manageReleases(env: Env, team: string, account: string, req: Request) {
  if (!(await authorized(env, team, account)))
    throw new HttpError(403, 'release_owner_required', 'Connect the repository owner’s GitHub account.');
  if (req.method !== 'POST' && req.method !== 'GET') return reply({}, 405);
  if (req.method === 'POST') await requireWritesOpen(env);
  const input = req.method === 'POST' ? await readJson(req, 2048) : { action: 'status' };
  return stub(env, team).fetch('https://release.internal/manage', { method: 'POST', body: JSON.stringify(input) });
}
export async function releaseRoute(env: Env, req: Request, url: URL) {
  const match = /^\/team\/releases\/([a-z2-7]{12})(\/.*)$/.exec(url.pathname);
  if (!match) return reply({}, 404);
  const [, team, path] = match as unknown as [string, string, string];
  const method = path.split('/')[3];
  const read = path === '/_tendril/log/' + method && readMethods.some((m) => m === method);
  if (!read && path !== '/submit' && path !== '/status' && path !== '/wait') return reply({}, 404);
  if (path === '/submit') {
    if (req.method !== 'POST' || !req.headers.get('authorization')?.startsWith('Bearer ')) return reply({}, 403);
    await requireWritesOpen(env);
    if (!(await authorized(env, team))) return reply({}, 403);
  } else if (!read && req.method !== 'GET') return reply({}, 405);
  const forwarded = new Headers();
  for (const k of ['accept', 'authorization', 'content-type'])
    if (req.headers.has(k)) forwarded.set(k, req.headers.get(k)!);
  const result = await stub(env, team).fetch('https://release.internal' + path + url.search, {
    method: req.method,
    headers: forwarded,
    body: req.body,
  });
  return result;
}

type Decision = ReturnType<typeof advance>;
async function commit(logs: TeamLogs, result: Decision, at: number, product: string) {
  if (!result.proof) return;
  const t = logs.t;
  t.db.set('releases:pending', { result, at, product });
  for (const write of result.writes) {
    await logs.publish(write.product, write.stream, write.value, at, result.state.next - 1);
  }
  const histories = product === 'tendriller' ? products : [product];
  for (const history of histories)
    await logs.sign(history, 'decision-' + result.proof.seq, [{ key: 'decision', ...result.proof }]);
  t.transaction(() => {
    logs.state = result.state;
    t.db.set('releases:pending', null);
    t.db.set('backup-needed', true);
  });
}
async function resume(logs: TeamLogs) {
  const pending = logs.t.db.get<{ result: Decision; at: number; product: string } | null>('releases:pending', null);
  if (pending) await commit(logs, pending.result, pending.at, pending.product);
}
export async function renewReleases(t: Tendril) {
  const logs = new TeamLogs(t);
  await t.ctx.storage.setAlarm(t.now() + DAY);
  await resume(logs);
  await logs.refresh();
  if (t.db.get('backup-needed', false)) await saveBackup(t);
}
const subscribers = new WeakMap<Tendril, Set<() => void>>();
function notify(t: Tendril) {
  for (const wake of subscribers.get(t) ?? []) wake();
}

function status(logs: TeamLogs) {
  const s = logs.state;
  const describe = (rows: State['staged']) =>
    Object.fromEntries(
      Object.entries(rows).map(([k, v]) => [
        k,
        { version: v.version, source: v.source, digest: v.digest, revoked: !!s.revoked[v.digest] },
      ])
    );
  return {
    pins: logs.pins,
    enabled: s.enabled,
    policy: s.policy,
    revision: s.revision,
    next: s.next,
    staged: describe(s.staged),
    production: describe(s.production),
    plan: s.plan,
    live: s.live,
    registry: s.registry,
  };
}

export async function teamReleaseRequest(t: Tendril, req: Request, team: string): Promise<Response> {
  const url = new URL(req.url);
  const managed = url.pathname === '/manage';
  const base = baseFor(t.env, team);
  const exists = t.db.get('releases:active', false);
  if (!managed && !exists) return reply({}, 404);
  if (url.pathname === '/wait') {
    const current = t.db.get<State | null>('releases:state', null);
    if (current && url.searchParams.get('next') === String(current.next))
      await new Promise<void>((resolve) => {
        const waiting = subscribers.get(t) ?? new Set();
        subscribers.set(t, waiting);
        const wake = () => {
          clearTimeout(timer);
          waiting.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, 55000);
        waiting.add(wake);
      });
    return reply(status(new TeamLogs(t)));
  }
  if (url.pathname === '/status') return reply(status(new TeamLogs(t)));
  if (url.pathname.startsWith('/_tendril/log/')) return new TeamLogs(t).read(req);
  if (managed) {
    const { action, revision, digest } = await req.json<{ action: string; revision: number; digest?: string }>();
    if (!exists && action === 'status') return reply({ enabled: false, base, recoverable: await hasBackup(t) });
    if (!exists && action !== 'enable' && action !== 'restore') return reply({}, 409);
    return t.ctx.blockConcurrencyWhile(async () => {
      if (!exists) {
        if (t.db.get('releases:active', false) || (action === 'restore') !== (await hasBackup(t)))
          return reply({}, 409);
        if (action === 'restore') {
          await restoreBackup(t);
          await t.ctx.storage.setAlarm(t.now() + DAY);
          await saveBackup(t);
          return reply({ ...status(new TeamLogs(t)), base });
        }
      }
      const logs = new TeamLogs(t);
      await resume(logs);
      const state = structuredClone(logs.state);
      if (action !== 'status') {
        if (exists !== t.db.get<boolean>('releases:active', false) || (exists && state.revision !== revision))
          return reply({ error: 'Refresh the release settings.' }, 409);
        if (!exists) {
          await logs.provision();
          await t.ctx.storage.setAlarm(t.now() + DAY);
          t.db.set('releases:active', true);
        } else {
          if (action === 'rotate') logs.rotate();
          else if (
            action === 'revoke' &&
            digest &&
            [...Object.values(state.staged), ...Object.values(state.production), ...Object.values(state.os)].some(
              (c) => c.digest === digest
            )
          )
            state.revoked[digest] = true;
          else if (!['enable', 'pause'].includes(action)) return reply({}, 400);
          state.revision++;
          state.next++;
          if (state.plan && state.plan.status !== 'live') state.plan.status = 'abandoned';
        }
        state.enabled = action === 'pause' ? false : action === 'enable' ? true : state.enabled;
        if (action === 'enable') state.policy = policy;
        logs.state = state;
        t.db.set('backup-needed', true);
        await logs.refresh(true);
        await saveBackup(t);
        notify(t);
      }
      return reply({ ...status(logs), base, policyChanged: state.policy !== policy });
    });
  }
  if (url.pathname !== '/submit') return reply({}, 404);
  try {
    const input = (await readJson(req, 24 * 1024 * 1024)) as Submission & { nodes?: [string, string][] };
    if (typeof input.text !== 'string' || input.text.length > 256000 || !Object.hasOwn(actions, input.action))
      return reply({}, 400);
    const evidence = await verifyWorkflow(base, input, req.headers.get('authorization')!.slice(7), t.env);
    const { sha, run, product } = evidence;
    let observed: string | undefined;
    if (input.action === 'observe-host') {
      const { build, serviceOrigin } = serviceIdentity(t.env);
      const manifest = JSON.parse(input.text);
      if (
        build.sourceCommit &&
        serviceOrigin === publicBase(t.env) &&
        manifest.composition?.id === build.compositionId &&
        manifest.runtime === build.runtimeId
      )
        observed = build.sourceCommit;
    }
    return await t.ctx.blockConcurrencyWhile(async () => {
      try {
        const logs = new TeamLogs(t);
        await resume(logs);
        const at = t.now();
        const result = advance(
          logs.state,
          {
            action: input.action,
            text: input.text,
            revision: input.revision,
            plan: input.plan,
            at,
            sha,
            run,
            attempt: evidence.attempt,
            observed,
          },
          logs.pins
        );
        if (result.proof) {
          if (input.action === 'stage-host') {
            if (!Array.isArray(input.nodes)) return reply({ error: 'Missing Home tree' }, 400);
            await logs.home(input.nodes, JSON.parse(input.text).home.treeRoot.slice(11));
          }
          await commit(logs, result, at, product);
        }
        if (t.db.get('backup-needed', false)) await saveBackup(t);
        notify(t);
        return reply({ id: result.id, ...status(logs) });
      } catch (e) {
        return reply({ error: e instanceof Error ? e.message.slice(0, 160) : 'Release refused' }, 409);
      }
    });
  } catch (e) {
    return reply({ error: e instanceof Error ? e.message.slice(0, 160) : 'Release refused' }, 409);
  }
}

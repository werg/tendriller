// `tendril hub …`: Central Project Command Center CLI & programmable per-repo host runner.
//
// One shared `project-hub` Tendril per project (or multi-repo codebase) where every coding
// agent across Claude Code, Codex, Antigravity and multiple machines joins under its own
// `@handle`, syncs git worktrees (flagging orphans), publishes rendered plans and custom
// widgets, communicates over named channels with selective @handle wakeups, and runs
// human-authorized host actions via an optional per-repo `.tendriller/hub-actions.mjs` script.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { arch as osArch, cpus, freemem, hostname as osHostname, loadavg, platform as osPlatform, release as osRelease, totalmem } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { attachPage } from './agent.mjs';
import { detectHost, readSessionRecord, sessionIdFrom, tellPeople, writeSessionRecord } from './companion.mjs';
import { launchHubHarness, localHubRunner, reserveHostAction, resolveHubCheckout, waitForHubCheckIn } from './hub-launch.mjs';
import { discoverRepoTools, runToolAction, startRepoToolWatchers, syncRepoTools } from './hub-tools.mjs';
import { listTunnelsForPage, startLocalTunnelForPage } from './tunnel.mjs';
import { acquireLease, ensureAgentRunning, releaseLease, touchLease } from './session-leases.mjs';
import { pageListening } from './page-listening.mjs';
import { createPageFromTemplate, detectRepoRoot } from './page-publish.mjs';
import { collectUpgradeAdvisories } from './upgrade-advisories.mjs';
import { agentBio, agentHandle } from './workspace.mjs';

/** @typedef {import('./workspace.mjs').HostPage} HostPage */

/** @typedef {import('./workspace.mjs').Workspace} Workspace */
/** @typedef {import('./args.mjs').Flags} Flags */
/** @typedef {import('./agent.mjs').AttachedSession} AttachedSession */
/** @typedef {{ id: string, handle: string, harness?: string, channel?: string, state?: string }} HubSession */
/** @typedef {{ slug: string, title?: string, status?: string, repoId?: string, filePath?: string, authorHandle?: string }} HubPlan */
/**
 * The parts of the `hubView` query the CLI reads.
 * @typedef {{ project?: unknown, repos: { id: string, path?: string }[], machines: { id: string, hostname?: string, runnerOnline?: boolean }[],
 *   sessions: HubSession[], activeSessions: HubSession[], worktrees: unknown[], orphanedWorktrees: unknown[], goals: unknown[], plans: HubPlan[],
 *   tools?: { id: string, topic?: string }[],
 *   hostActions: { id: string, status: string, kind: string, targetMachine?: string, payload: HubActionPayload }[] }} HubView
 */
/** What a queued host action carries, by its kind. @typedef {{ tool?: string, action?: string, prompt?: string } & Record<string, unknown>} HubActionPayload */
/** @typedef {ReturnType<typeof import('@tendriller/kit/helpers/project-hub').createProjectHub<HubOperation>>} KitHub */
/** The kit's hub, with the view's shape and every field `machines.report` passes on.
 * @typedef {Omit<KitHub, 'view' | 'machines'> & { view(): Promise<HubView>,
 *   machines: Omit<KitHub['machines'], 'report'> & { report(id: string, fields: object): ReturnType<KitHub['machines']['report']> } }} ProjectHub */
/** @typedef {{ id: string, path: string, role?: string }} HubRepo one repository of a Hub config, `path` relative to its root */
/**
 * `.tendriller/hub.json` or `hub.local.json`.
 * @typedef {{ format?: string, slug?: string, pageId?: string, name?: string, repoFingerprint?: string, repos?: HubRepo[], actionsModule?: string }} HubConfig
 */
/** @typedef {HubConfig & { repos: HubRepo[] }} LinkedHubConfig */
/** @typedef {{ root: string, configPath: string, config: HubConfig, local: boolean }} FoundHubConfig */
/** @typedef {{ path: string, branch: string | null, headSha: string | null, bare: boolean }} GitWorktree */
/**
 * One checkout as the runner reports it.
 * @typedef {{ id?: string, path: string, branch?: string | null, headSha?: string | null, dirty?: boolean, ahead?: number, behind?: number,
 *   ownerSessionId?: string, ownerHandle?: string, orphaned?: boolean, note?: string | null }} WorktreeReport
 */
/** @typedef {{ id: string, handle: string, worktreePath?: string, gitBranch?: string | null }} WorktreeOwner */
/** @typedef {ReturnType<typeof collectMachineMetrics>} MachineMetrics */
/** @typedef {{ inspect(): Promise<{ operationId: string, stored?: unknown }>,
 *   materialized(options: { signal?: AbortSignal }): Promise<{ outcome: string, rejectionCode?: string | null }> }} HubOperation */
/** A handler a repository's `hub-actions.mjs` exports for one host action kind. @typedef {(payload: unknown, context: Record<string, unknown>) => unknown} HubActionHandler */

/** @param {string} code @param {string} message */
const fail = (code, message, exit = 64) => Object.assign(Error(message), { code, exit });
const sha = (/** @type {string} */ text) => createHash('sha256').update(text).digest('hex');

const kitModule = (/** @type {Pick<Workspace, 'root'>} */ workspace, /** @type {string} */ path) => {
  const local = join(workspace.root, path);
  if (existsSync(local)) return pathToFileURL(local).href;
  const pkgPath = join(workspace.root, 'node_modules', '@tendriller', 'kit', path.replace(/^shared\//, ''));
  if (existsSync(pkgPath)) return pathToFileURL(pkgPath).href;
  return `@tendriller/kit/${path.replace(/^shared\//, '').replace(/\.mjs$/, '')}`;
};

/** @param {string} path @returns {Promise<HubConfig | null>} */
async function readHubConfigFile(path) {
  try {
    const raw = (await readFile(path, 'utf8')).trim();
    if (!raw) return null;
    if (!raw.startsWith('{')) return { slug: raw };
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Expected an object.');
    if (data.repos !== undefined && (!Array.isArray(data.repos) || data.repos.some((/** @type {Partial<HubRepo> | null} */ repo) =>
      typeof repo?.id !== 'string' || typeof repo.path !== 'string'))) throw Error('Each repo needs an ID and path.');
    return data;
  } catch (error) {
    throw fail('hub_config_invalid', `Could not read ${path}. ${/** @type {Error} */ (error).message}`);
  }
}

/** @param {string} cwd @returns {Promise<FoundHubConfig | null>} */
async function findHubConfigInParents(cwd) {
  let current = resolve(cwd);
  for (;;) {
    // Precedence: local machine-private override -> shared repo .tendriller/hub.json.
    for (const candidate of [
      join(current, '.tendriller', 'hub.local.json'),
      join(current, '.tendriller', 'hub.json'),
    ]) {
      if (!existsSync(candidate)) continue;
      const data = await readHubConfigFile(candidate);
      if (data) return { root: current, configPath: candidate, config: data, local: candidate !== join(current, '.tendriller', 'hub.json') };
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

/** Add local-private Hub pointer patterns to `.git/info/exclude` without touching tracked `.gitignore`. */
async function ensureGitExclude(/** @type {string} */ repoDir, patterns = ['.tendriller/hub.local.json', '.tendriller/hub.local.json.*.tmp']) {
  const commonDir = gitRun(repoDir, ['rev-parse', '--git-common-dir']);
  if (!commonDir) return false;
  const excludePath = join(resolve(repoDir, commonDir), 'info', 'exclude');
  try {
    await mkdir(dirname(excludePath), { recursive: true });
    const existing = existsSync(excludePath) ? await readFile(excludePath, 'utf8') : '';
    const lines = new Set(existing.split(/\r?\n/).map(l => l.trim()));
    const missing = patterns.filter(p => !lines.has(p));
    if (missing.length) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      await appendFile(excludePath, `${prefix}${missing.join('\n')}\n`, 'utf8');
    }
    const pointer = '.tendriller/hub.local.json';
    return [pointer, `${pointer}.00000000.tmp`].every(path => Boolean(gitRun(repoDir, ['check-ignore', '--', path])));
  } catch {
    return false;
  }
}

function normalizeRemoteFingerprint(/** @type {string | null | undefined} */ remoteUrl) {
  if (!remoteUrl || typeof remoteUrl !== 'string') return null;
  const cleaned = remoteUrl
    .trim()
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/\.git$/i, '')
    .toLowerCase();
  return sha(cleaned).slice(0, 16);
}

/** Prefer this checkout's config, then share the primary checkout's config with linked worktrees. */
export async function findHubConfig(cwd = process.cwd()) {
  const found = await findHubConfigInParents(cwd);
  if (found) return found;
  const primary = listGitWorktrees(cwd)[0]?.path;
  return primary ? findHubConfigInParents(primary) : null;
}

/** @param {Workspace} workspace @param {HubConfig} config */
async function configuredHubPage(workspace, config) {
  const ref = config.pageId || config.slug;
  if (!ref) throw fail('hub_config_invalid', 'Project Hub config needs a pageId or slug.');
  try { return await workspace.page(ref); }
  catch (error) {
    if (/** @type {{ code?: string }} */ (error).code !== 'page_unknown' || !config.pageId) throw error;
    throw fail('hub_page_unregistered', `This workspace has not registered Project Hub ${config.pageId}. Ask the owner for a page grant, then run tendril page grant ${config.slug || 'project-hub'} ${config.pageId} in this workspace.`);
  }
}

/** @param {Workspace} workspace @param {Flags} flags */
async function resolveHubSlug(workspace, flags = {}) {
  if (flags.page) return (await workspace.page(flags.page)).slug;
  if (process.env.TENDRIL_HUB_PAGE) return (await workspace.page(process.env.TENDRIL_HUB_PAGE)).slug;
  const found = await findHubConfig(flags.repo ? resolve(flags.repo) : process.cwd());
  if (found) return (await configuredHubPage(workspace, found.config)).slug;
  throw fail('hub_not_configured', 'No Project Hub configured for this repository. Run `tendril hub init --handle <name>` (or pass --page SLUG / set TENDRIL_HUB_PAGE).');
}

const repoIdFor = (/** @type {string} */ path) => basename(path).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 128) || 'project';

/** @param {string} cwd @param {string[]} args */
function gitRun(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch { return ''; }
}

function currentGitInfo(cwd = process.cwd()) {
  const top = gitRun(cwd, ['rev-parse', '--show-toplevel']) || detectRepoRoot(cwd);
  const branch = top ? (gitRun(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) || null) : null;
  const shaVal = top ? (gitRun(cwd, ['rev-parse', '--short', 'HEAD']) || null) : null;
  const remoteUrl = top ? (gitRun(cwd, ['config', '--get', 'remote.origin.url']) || null) : null;
  return { root: top, name: top ? basename(top) : basename(resolve(cwd)), branch, sha: shaVal, remoteUrl };
}

/** @param {string} repoDir @returns {GitWorktree[]} */
export function listGitWorktrees(repoDir) {
  const raw = gitRun(repoDir, ['worktree', 'list', '--porcelain', '-z']);
  if (!raw) return [];
  /** @type {GitWorktree[]} */
  const entries = [];
  /** @type {GitWorktree | null} */
  let cur = null;
  for (const line of raw.split('\0')) {
    if (line.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = { path: line.slice('worktree '.length), branch: null, headSha: null, bare: false };
    } else if (cur && line.startsWith('HEAD ')) {
      cur.headSha = line.slice('HEAD '.length).trim().slice(0, 12);
    } else if (cur && line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
    } else if (cur && line === 'bare') {
      cur.bare = true;
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

/** Collision-free deterministic worktree ID (fits under the 128-char Hub limit even with 104-char runner IDs). */
/** @param {string} repoId @param {string | null | undefined} machineId @param {string} wtPath */
export function worktreeIdFor(repoId, machineId, wtPath) {
  const m = machineId ? sha(String(machineId)).slice(0, 12) : 'local';
  const h = sha(`${repoId}\0${machineId ?? 'local'}\0${wtPath}`).slice(0, 16);
  return `${String(repoId).slice(0, 32)}:${m}:${h}`;
}

/** Scan worktrees and report dirty and ahead/behind status for one repository. */
/**
 * @param {string} repoDir
 * @param {{ activeSessions?: WorktreeOwner[], repoId?: string | null, machineId?: string | null }} [options]
 */
export function scanRepoWorktrees(repoDir, { activeSessions = [], repoId = null, machineId = null } = {}) {
  const resolved = resolve(repoDir);
  /** @type {WorktreeReport[]} */
  const out = [];
  for (const wt of listGitWorktrees(resolved)) {
    if (wt.bare || !existsSync(wt.path)) continue;
    const status = gitRun(wt.path, ['status', '--porcelain']);
    const dirty = Boolean(status);
    let ahead = 0, behind = 0;
    const counts = gitRun(wt.path, ['rev-list', '--left-right', '--count', '@{u}...HEAD']);
    if (counts) {
      const parts = counts.split(/\s+/).map(Number);
      if (parts.length === 2 && parts.every(Number.isFinite)) {
        behind = parts[0];
        ahead = parts[1];
      }
    }
    const owner = activeSessions.find(s =>
      (s.worktreePath && resolve(s.worktreePath) === resolve(wt.path))
      || (s.gitBranch && wt.branch && s.gitBranch === wt.branch && resolve(wt.path) !== resolved),
    );
    const isPrimaryCheckout = resolve(wt.path) === resolved;
    const orphaned = !owner && !isPrimaryCheckout && (dirty || ahead > 0);
    out.push({
      ...(repoId ? { id: worktreeIdFor(repoId, machineId, wt.path) } : {}),
      path: wt.path,
      branch: wt.branch,
      headSha: wt.headSha,
      dirty,
      ahead,
      behind,
      ...(owner ? { ownerSessionId: owner.id, ownerHandle: owner.handle } : {}),
      orphaned,
    });
  }
  return out;
}

/** Conservative cap on serialized `worktreesJson` (well under the 16 KB Hub schema and older 4 KB hubs). */
export const WORKTREES_SYNC_MAX_CHARS = 3500;
/** Conservative cap on worktree entries sent in one `syncWorktrees` call (well under the 128-entry Hub cap). */
export const WORKTREES_SYNC_MAX_COUNT = 64;

const serializedSize = (/** @type {unknown} */ value) => {
  const json = JSON.stringify(value);
  return Math.max(json.length, Buffer.byteLength(json, 'utf8'));
};

/**
 * Prioritize and cap scanned worktrees so `syncWorktrees` (`worktreesJson`) stays well below the
 * application schema limit even in repositories with 50+ worktrees.
 * Always keeps `currentPath` first, then owned worktrees, then dirty/orphaned/ahead worktrees,
 * then remaining worktrees sorted deterministically by path. When entries are omitted, attaches a
 * concise truncation note to the first entry while keeping the serialized JSON within `maxChars`.
 *
 * @param {readonly WorktreeReport[]} worktrees
 * @param {{ currentPath?: string | null, maxChars?: number, maxCount?: number }} [options]
 * @returns {{ worktrees: WorktreeReport[], truncated: boolean, total: number, omitted: number }}
 */
export function capWorktreesForSync(
  worktrees,
  { currentPath = null, maxChars = WORKTREES_SYNC_MAX_CHARS, maxCount = WORKTREES_SYNC_MAX_COUNT } = {},
) {
  const total = worktrees.length;
  if (total === 0) return { worktrees: [], truncated: false, total: 0, omitted: 0 };
  const budget = Math.max(2, Math.trunc(maxChars));
  const limit = Math.max(0, Math.trunc(maxCount));
  if (limit === 0) return { worktrees: [], truncated: true, total, omitted: total };
  const resolvedCurrent = currentPath ? resolve(currentPath) : null;
  const rank = (/** @type {WorktreeReport} */ wt) => {
    if (resolvedCurrent && resolve(wt.path) === resolvedCurrent) return 0;
    if (wt.ownerSessionId || wt.ownerHandle) return 1;
    if (wt.orphaned || wt.dirty || (wt.ahead ?? 0) > 0) return 2;
    return 3;
  };
  const sorted = [...worktrees].sort((a, b) => {
    const diff = rank(a) - rank(b);
    if (diff !== 0) return diff;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });

  if (sorted.length <= limit && serializedSize(sorted) <= budget) {
    return { worktrees: sorted, truncated: false, total, omitted: 0 };
  }

  /** @type {WorktreeReport[]} */
  const selected = [];
  for (const wt of sorted) {
    if (selected.length >= limit) break;
    const candidate = [...selected, wt];
    if (serializedSize(candidate) > budget) break;
    selected.push(wt);
  }
  if (selected.length === 0) {
    // Even the single highest-priority entry exceeded budget: try its minimal required shape.
    const first = sorted[0];
    /** @type {WorktreeReport} */
    const minimal = {
      path: first.path.slice(0, 500),
      branch: first.branch ? first.branch.slice(0, 160) : null,
      headSha: first.headSha ? first.headSha.slice(0, 64) : null,
      dirty: Boolean(first.dirty),
      ahead: first.ahead ?? 0,
      behind: first.behind ?? 0,
      orphaned: Boolean(first.orphaned),
    };
    if (serializedSize([minimal]) <= budget) selected.push(minimal);
  }

  if (selected.length < total && selected.length > 0) {
    const withNote = (/** @type {WorktreeReport[]} */ list) => {
      const omitted = total - list.length;
      const summary = `+${omitted} additional worktree${omitted === 1 ? '' : 's'} omitted (showing ${list.length} of ${total})`;
      const baseNote = typeof list[0].note === 'string' && list[0].note.trim() ? `${list[0].note.trim()}; ` : '';
      const note = `${baseNote}${summary}`.slice(0, 500);
      return [{ ...list[0], note }, ...list.slice(1)];
    };
    let annotated = withNote(selected);
    while (serializedSize(annotated) > budget && selected.length > 1) {
      selected.pop();
      annotated = withNote(selected);
    }
    if (serializedSize(annotated) <= budget) {
      const omitted = total - annotated.length;
      return { worktrees: annotated, truncated: omitted > 0, total, omitted };
    }
  }

  const omitted = total - selected.length;
  return { worktrees: selected, truncated: omitted > 0, total, omitted };
}

/** Collect live host machine telemetry (CPU, RAM, loadavg, installed harnesses, top processes). */
export function collectMachineMetrics(/** @type {string=} */ runnerId = undefined) {
  const host = osHostname();
  const totalMb = Math.round(totalmem() / (1024 * 1024));
  const usedMb = Math.max(0, totalMb - Math.round(freemem() / (1024 * 1024)));
  const loads = loadavg();
  const coreCount = Math.max(1, cpus().length);
  const cpuPct = Math.min(100, Math.round((loads[0] / coreCount) * 1000) / 10);
  const hasBin = (/** @type {string} */ name) => {
    try { execFileSync('sh', ['-c', `command -v ${name}`], { stdio: 'ignore', timeout: 1000 }); return true; }
    catch { return false; }
  };
  /** @type {string[]} */
  const harnesses = [];
  if (hasBin('claude')) harnesses.push('claude-code');
  if (hasBin('codex')) harnesses.push('codex');
  if (hasBin('agy')) harnesses.push('antigravity');
  let diskPct = null;
  try {
    const df = execFileSync('df', ['-P', '.'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /(\d+)%/u.exec(df.split('\n')[1] ?? '');
    if (m) diskPct = Number(m[1]);
  } catch { /* optional */ }
  /** @type {{ pid: number, name: string, cpu: number, memMb: number }[]} */
  const processes = [];
  try {
    const ps = execFileSync('ps', ['-eo', 'pid=,comm=,%cpu=,rss=', '--sort=-%cpu'], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of ps.split('\n').slice(0, 8)) {
      const m = /^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)/u.exec(line);
      if (m) processes.push({ pid: Number(m[1]), name: m[2], cpu: Number(m[3]), memMb: Math.round(Number(m[4]) / 1024) });
    }
  } catch { /* optional */ }
  return {
    id: runnerId ?? (host.toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 64) || 'local-host'),
    hostname: host,
    os: `${osPlatform()} ${osRelease().split('-')[0]}`,
    arch: osArch(),
    cpuPct,
    memUsedMb: usedMb,
    memTotalMb: totalMb,
    ...(diskPct !== null ? { diskPct } : {}),
    loadAvg: loads.map(n => n.toFixed(2)).join(' '),
    harnesses,
    processes,
  };
}

/**
 * @template T
 * @param {Workspace} workspace @param {string} slug
 * @param {(hub: ProjectHub, session: AttachedSession) => T | Promise<T>} run
 */
async function withHub(workspace, slug, run, /** @type {{ signal?: AbortSignal, timeoutMs?: number, autoStart?: boolean }} */ { signal, timeoutMs, autoStart } = {}) {
  const { createProjectHub } = await import(kitModule(workspace, 'shared/helpers/project-hub.mjs'));
  const attachSignal = timeoutMs !== undefined
    ? AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])])
    : (signal ?? AbortSignal.timeout(120_000));
  const owned = await attachPage(workspace, slug, { signal: attachSignal, ...(autoStart !== undefined ? { autoStart } : {}) });
  try { return await run(/** @type {ProjectHub} */ (createProjectHub(owned.session)), owned.session); }
  finally { await owned.detach().catch(() => {}); }
}

/**
 * @template T
 * @param {Workspace} workspace @param {string} slug
 * @param {(hub: ProjectHub, session: AttachedSession) => T | Promise<T>} run
 * @returns {Promise<T>}
 */
async function attachHubSoon(workspace, slug, run, /** @type {{ signal?: AbortSignal, waitMs?: number, autoStart?: boolean }} */ { signal, waitMs = 20_000, autoStart } = {}) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try { return await withHub(workspace, slug, run, { signal, autoStart }); }
    catch (error) {
      if (/** @type {{ code?: string }} */ (error).code !== 'OWNER_UNREACHABLE' || Date.now() > deadline) throw error;
      await new Promise(r => setTimeout(r, 400));
    }
  }
}

const stored = async (/** @type {Pick<HubOperation, 'inspect'>} */ op) => {
  const ins = await op.inspect();
  return { operationId: ins.operationId, stored: ins.stored };
};

/** @param {Pick<HubOperation, 'materialized'>} op @param {AbortSignal=} signal */
async function materialize(op, signal) {
  return op.materialized({ signal: AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]) });
}

/** @param {Pick<HubOperation, 'materialized'>} op @param {string} label @param {AbortSignal=} signal */
async function requireAccepted(op, label, signal) {
  const result = await materialize(op, signal);
  if (result.outcome !== 'accepted') throw fail(result.rejectionCode ?? 'hub_operation_unconfirmed', `${label}: ${result.rejectionCode ?? result.outcome}.`, 1);
}

const runnerFor = async (/** @type {Workspace} */ workspace) => localHubRunner((await workspace.credential()).publicKey);
const hubSetupLease = (/** @type {string} */ slug) => `hub-setup:${slug}`;

/** A new Hub is heard from before it is published, like every page this workspace creates (page-listening.mjs).
 * @param {Workspace} workspace @param {Flags} flags @param {AbortSignal=} signal */
function hubListener(workspace, flags, signal) {
  const listener = pageListening(workspace, { flags, signal });
  return { listen: listener.begin, confirm: listener.confirm };
}

/** @param {Workspace} workspace @param {string} slug @param {Flags} flags @param {AbortSignal=} signal */
async function prepareHubClient(workspace, slug, flags, signal) {
  if (flags['no-auto-agent']) return null;
  await acquireLease(workspace, { sessionId: hubSetupLease(slug), slug, ttlMs: 15 * 60_000 });
  try { return await ensureAgentRunning(workspace, { ...(flags.cli ? { cli: flags.cli } : {}), signal }); }
  catch (error) {
    signal?.throwIfAborted();
    return { running: false, error: /** @type {Error} */ (error).message };
  }
}

/** @param {string} targetRepoDir @param {LinkedHubConfig & { baseDir: string }} baseConfig */
async function writeLocalHubPointer(targetRepoDir, baseConfig) {
  if (!existsSync(targetRepoDir)) return { linked: false, reason: 'missing' };
  if (!await ensureGitExclude(targetRepoDir)) return { linked: false, reason: 'git_exclude_failed' };
  const targetGit = currentGitInfo(targetRepoDir);
  const targetFingerprint = normalizeRemoteFingerprint(targetGit.remoteUrl);
  const siblingRepos = (baseConfig.repos ?? []).map(r => ({
    ...r,
    path: relative(targetRepoDir, resolve(baseConfig.baseDir, r.path)) || '.',
  }));
  const pointerPath = join(targetRepoDir, '.tendriller', 'hub.local.json');
  await mkdir(join(targetRepoDir, '.tendriller'), { recursive: true });
  const payload = {
    format: 'tendriller-project-hub/v1',
    slug: baseConfig.slug,
    pageId: baseConfig.pageId,
    name: baseConfig.name,
    ...(targetFingerprint ? { repoFingerprint: targetFingerprint } : {}),
    repos: siblingRepos,
    actionsModule: '.tendriller/hub-actions.mjs',
  };
  const tmp = `${pointerPath}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(payload, null, 2) + '\n');
  await rename(tmp, pointerPath);
  return { linked: true, hubConfig: pointerPath };
}

/** @param {string} repoDir @param {LinkedHubConfig} hubConfig */
async function linkConfiguredSiblingRepos(repoDir, hubConfig) {
  /** @type {{ id: string, path: string, hubConfig?: string }[]} */
  const linked = [];
  /** @type {{ id: string, path: string, reason?: string }[]} */
  const skipped = [];
  for (const r of hubConfig.repos ?? []) {
    const abs = resolve(repoDir, r.path);
    if (abs === resolve(repoDir)) continue;
    const res = await writeLocalHubPointer(abs, { ...hubConfig, baseDir: repoDir });
    if (res.linked) linked.push({ id: r.id, path: abs, hubConfig: res.hubConfig });
    else skipped.push({ id: r.id, path: abs, reason: res.reason });
  }
  return { linked, skipped };
}

/** @param {Workspace} workspace @param {ProjectHub} hub @param {AttachedSession} session */
async function seedHubBootstrap(workspace, hub, session, /** @type {{ repoDir: string, title?: string, description?: string, hubConfig: LinkedHubConfig, onlyMissingProject?: boolean, signal?: AbortSignal }} */ { repoDir, title, description, hubConfig, onlyMissingProject = false, signal }) {
  const view = await hub.view();
  if (!onlyMissingProject || !view.project) {
    await hub.project({ name: title, description, primaryRepo: hubConfig.repos[0]?.id });
  }
  for (const r of hubConfig.repos) {
    const abs = resolve(repoDir, r.path);
    if (existsSync(abs)) await hub.repos.upsert(r.id, describeHubRepo(abs, r));
  }
  const machine = collectMachineMetrics((await runnerFor(workspace)).id);
  const priorMachine = view.machines.find(item => item.id === machine.id);
  await hub.machines.report(machine.id, { ...machine, runnerOnline: priorMachine?.runnerOnline ?? false });
  for (const r of hubConfig.repos) {
    const abs = resolve(repoDir, r.path);
    if (!existsSync(abs)) continue;
    const wts = scanRepoWorktrees(abs, { activeSessions: view.activeSessions, repoId: r.id, machineId: machine.id });
    const capped = capWorktreesForSync(wts, { currentPath: abs });
    if (capped.worktrees.length) await hub.worktrees.sync(r.id, capped.worktrees, { machineId: machine.id, prune: !capped.truncated });
  }
  /** @type {{ id: string }[]} */
  let syncedTools = [];
  try {
    const localTools = await discoverRepoTools(repoDir);
    if (localTools.length) {
      const { publishAssetTree } = await import(kitModule(workspace, 'shared/helpers/hub-tools.mjs'));
      syncedTools = await syncRepoTools(workspace, hub, session, { repoRoot: repoDir, publishAssetTree, signal });
    }
  } catch { /* best-effort tool sync during init/connect */ }
  return { syncedTools: syncedTools.map(t => t.id) };
}
const mimeFromPath = (/** @type {string} */ file) => {
  const ext = extname(file).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.svg') return 'image/svg+xml';
  if (ext === '.gif') return 'image/gif';
  return 'application/octet-stream';
};

/** @param {Workspace} workspace @param {Flags} flags @param {AbortSignal=} signal */
async function initHub(workspace, flags, signal) {
  const repoDir = resolve(flags.repo ?? currentGitInfo().root ?? process.cwd());
  const found = await findHubConfig(repoDir);
  if (found) {
    const page = await configuredHubPage(workspace, found.config);
    if (flags.slug && flags.slug !== page.slug) throw fail('hub_already_configured', `This checkout already uses ${page.slug}. Run tendril hub init without --slug to reopen it.`);
    const daemon = await prepareHubClient(workspace, page.slug, flags, signal);
    const preferredUrl = page.bare_url ?? page.open_url ?? page.page_url;
    return {
      id: page.id, slug: page.slug, url: preferredUrl, page_url: page.page_url, open_url: page.open_url ?? page.page_url,
      ...(page.bare_url ? { bare_url: page.bare_url } : {}),
      hubConfig: found.configPath, resumed: true, daemon,
      next: `Open ${preferredUrl}. ${daemon?.running ? '' : 'Start tendril agent run to admit new browsers. '}Connect a coding session with tendril hub join --handle <name>.`,
    };
  }
  const git = currentGitInfo(repoDir);
  const requestedHandle = flags['agent-handle'] ?? flags.handle;
  if (!requestedHandle) {
    throw fail('agent_handle_required', 'Choose a descriptive, distinct --handle for this Project Hub (for example --handle tendriller-hub).');
  }
  const cleanHandle = agentHandle(requestedHandle);
  const cleanBio = flags['agent-bio'] ?? flags.bio;
  const slug = flags.slug ?? `${git.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'project'}-hub`;
  const title = flags.name ?? flags.title ?? `${git.name} Command Center`;
  const description = flags.description ?? `Shared multi-agent hub for ${git.name}`;
  const extraRepos = String(flags.repos ?? '').split(',').map(p => p.trim()).filter(Boolean).map(p => resolve(repoDir, p));
  const allRepoPaths = [...new Set([repoDir, ...extraRepos])];
  const repos = allRepoPaths.map((path, idx) => ({ id: repoIdFor(path), path: relative(repoDir, path) || '.', role: idx === 0 ? 'primary' : 'linked' }));
  if (new Set(repos.map(repo => repo.id)).size !== repos.length) {
    throw fail('hub_repo_id_conflict', 'Two checkouts have the same repository ID. Initialize the primary checkout, then register the linked checkout with tendril hub repos add <distinct-id> --path DIR.');
  }

  if (flags.local && !await ensureGitExclude(repoDir)) throw fail('hub_exclude_failed', 'Could not exclude the local Hub pointer in this Git checkout.');
  const created = await createPageFromTemplate(workspace, {
    template: 'project-hub',
    slug,
    repoRoot: repoDir,
    params: { title, description },
    agentHandle: cleanHandle,
    ...(cleanBio !== undefined ? { agentBio: agentBio(cleanBio) } : {}),
    ...hubListener(workspace, flags, signal),
    signal,
  });

  const isLocal = Boolean(flags.local);
  const hubConfigPath = isLocal
    ? join(repoDir, '.tendriller', 'hub.local.json')
    : join(repoDir, '.tendriller', 'hub.json');
  await mkdir(join(repoDir, '.tendriller'), { recursive: true });
  const repoFingerprint = normalizeRemoteFingerprint(git.remoteUrl);
  const hubConfig = {
    format: 'tendriller-project-hub/v1',
    slug: created.slug,
    pageId: created.id,
    name: title,
    ...(repoFingerprint ? { repoFingerprint } : {}),
    repos,
    actionsModule: '.tendriller/hub-actions.mjs',
  };
  const tmp = `${hubConfigPath}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(hubConfig, null, 2) + '\n');
  await rename(tmp, hubConfigPath);

  const daemon = await prepareHubClient(workspace, created.slug, flags, signal);
  let seeded = false;
  /** @type {string[]} */
  let syncedTools = [];
  /** @type {string | undefined} */
  let seedWarning;
  try {
    await attachHubSoon(workspace, created.slug, async (hub, session) => {
      const boot = await seedHubBootstrap(workspace, hub, session, { repoDir, title, description, hubConfig, signal });
      syncedTools = boot.syncedTools;
      seeded = true;
    }, { signal, waitMs: daemon?.running ? 8000 : 0, autoStart: !flags['no-auto-agent'] });
  } catch (error) {
    signal?.throwIfAborted();
    seedWarning = /** @type {{ code?: string }} */ (error).code === 'OWNER_UNREACHABLE'
      ? 'Repository and worktree details will appear when a coding session joins or a runner starts.'
      : `Project details could not be saved yet: ${/** @type {Error} */ (error).message}`;
  }
  const linkedSiblings = flags['link-repos'] ? await linkConfiguredSiblingRepos(repoDir, hubConfig) : null;

  return {
    ...created,
    hubConfig: hubConfigPath,
    local: isLocal,
    seeded,
    ...(syncedTools.length ? { syncedTools } : {}),
    ...(linkedSiblings ? { linkedRepos: linkedSiblings.linked, ...(linkedSiblings.skipped.length ? { skippedRepos: linkedSiblings.skipped } : {}) } : {}),
    daemon,
    ...(seedWarning ? { seedWarning } : {}),
    next: `Open ${created.bare_url ?? created.open_url ?? created.page_url}. ${daemon?.running ? '' : 'Start tendril agent run to admit new browsers. '}Connect another machine with \`tendril hub connect ${created.id}\` or join a session with \`tendril hub join --handle <name>\`.`,
  };
}

/**
 * Connect this repo checkout (for example on a second machine after `git clone`) to an existing
 * shared Project Hub without committing personal `pageId` pointers into public Git.
 */
/** @param {Workspace} workspace @param {string | undefined} targetRef @param {Flags} flags @param {AbortSignal=} signal */
async function connectHub(workspace, targetRef, flags, signal) {
  const repoDir = resolve(flags.repo ?? currentGitInfo().root ?? process.cwd());
  const git = currentGitInfo(repoDir);
  const defaultSlug = flags.slug ?? `${git.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '') || 'project'}-hub`;
  const extraRepos = String(flags.repos ?? '').split(',').map(p => p.trim()).filter(Boolean).map(p => resolve(repoDir, p));
  const allRepoPaths = [...new Set([repoDir, ...extraRepos])];
  const repos = allRepoPaths.map((path, idx) => ({ id: repoIdFor(path), path: relative(repoDir, path) || '.', role: idx === 0 ? 'primary' : 'linked' }));

  if (!await ensureGitExclude(repoDir)) throw fail('hub_exclude_failed', 'Could not exclude the local Hub pointer in this Git checkout.');
  /** @type {Awaited<ReturnType<Workspace['page']>> | Awaited<ReturnType<Workspace['registerPage']>> | null} */
  let page = null;
  if (targetRef) {
    try {
      page = await workspace.page(targetRef);
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err).code !== 'page_unknown') throw err;
      const client = await workspace.client();
      /** @type {HostPage | null} */
      let granted = null;
      for await (const item of client.pages.all({ signal })) {
        if (item.id === targetRef || item.slug === targetRef) { granted = item; break; }
      }
      if (!granted) {
        throw fail('hub_page_not_granted', `Project Hub "${targetRef}" is not granted to this workspace's agent yet. Grant it from Dashboard → Agents, then rerun \`tendril hub connect ${targetRef}\`.`);
      }
      const regSlug = flags.slug ?? granted.slug ?? defaultSlug;
      page = await workspace.registerPage(/** @type {string} */ (regSlug), {
        ...granted,
        ...(flags.handle ? { agent_handle: agentHandle(flags.handle) } : {}),
      });
    }
  } else {
    // Auto-discover from already-registered workspace pages, then from granted account pages.
    const localPages = await workspace.pages();
    const candidates = localPages.filter(p => p.slug === defaultSlug);
    if (candidates.length === 1) {
      page = await workspace.page(candidates[0].id);
    } else {
      const client = await workspace.client();
      /** @type {HostPage[]} */
      const remoteMatches = [];
      /** @type {HostPage[]} */
      const allHubLike = [];
      for await (const item of client.pages.all({ signal })) {
        const lowerName = String(item.name ?? '').toLowerCase();
        const lowerSlug = String(item.slug ?? '').toLowerCase();
        const isMatch = lowerSlug === defaultSlug;
        if (isMatch) remoteMatches.push(item);
        if (lowerName.includes('hub') || lowerName.includes('command center') || lowerSlug.endsWith('-hub')) allHubLike.push(item);
      }
      if (remoteMatches.length === 1) {
        const chosen = remoteMatches[0];
        const existing = localPages.find(p => p.id === chosen.id);
        page = existing
          ? await workspace.page(existing.id)
          : await workspace.registerPage(/** @type {string} */ (flags.slug ?? chosen.slug ?? defaultSlug), {
            ...chosen,
            ...(flags.handle ? { agent_handle: agentHandle(flags.handle) } : {}),
          });
      } else {
        const list = (remoteMatches.length ? remoteMatches : allHubLike).map(p => ({ id: p.id, name: p.name, slug: p.slug ?? null, command: `tendril hub connect ${p.id}` }));
        throw Object.assign(
          fail('hub_connect_ambiguous', list.length
            ? `Found ${list.length} candidate Project Hub(s). Pick one with \`tendril hub connect <pageId>\`.`
            : `No granted Project Hub matching "${git.name}" found on this agent. Grant your existing Hub in Dashboard → Agents then run \`tendril hub connect <pageId>\`, or create a new one with \`tendril hub init --local --handle ${defaultSlug}\`.`),
          { candidates: list },
        );
      }
    }
  }

  const hubConfigPath = join(repoDir, '.tendriller', 'hub.local.json');
  await mkdir(join(repoDir, '.tendriller'), { recursive: true });
  const repoFingerprint = normalizeRemoteFingerprint(git.remoteUrl);
  const hubConfig = {
    format: 'tendriller-project-hub/v1',
    slug: page.slug,
    pageId: page.id,
    name: page.name ?? defaultSlug,
    ...(repoFingerprint ? { repoFingerprint } : {}),
    repos,
    actionsModule: '.tendriller/hub-actions.mjs',
  };
  const tmp = `${hubConfigPath}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, JSON.stringify(hubConfig, null, 2) + '\n');
  await rename(tmp, hubConfigPath);
  const daemon = await prepareHubClient(workspace, page.slug, flags, signal);
  let synced = false;
  /** @type {string[]} */
  let syncedTools = [];
  /** @type {string | undefined} */
  let syncWarning;
  try {
    await attachHubSoon(workspace, page.slug, async (hub, session) => {
      const boot = await seedHubBootstrap(workspace, hub, session, {
        repoDir,
        title: page.name ?? defaultSlug,
        description: `Shared multi-agent hub for ${page.name ?? git.name}`,
        hubConfig,
        onlyMissingProject: true,
        signal,
      });
      syncedTools = boot.syncedTools;
      synced = true;
    }, { signal, waitMs: daemon?.running ? 6000 : 0, autoStart: !flags['no-auto-agent'] });
  } catch (error) {
    signal?.throwIfAborted();
    syncWarning = /** @type {{ code?: string }} */ (error).code === 'OWNER_UNREACHABLE'
      ? 'Repository and worktree details will sync once tendril agent run is active.'
      : `Could not sync hub metadata yet: ${/** @type {Error} */ (error).message}`;
  }
  const linkedSiblings = flags['link-repos'] ? await linkConfiguredSiblingRepos(repoDir, hubConfig) : null;
  return {
    connected: true,
    id: page.id,
    slug: page.slug,
    page_url: page.page_url ?? null,
    open_url: page.open_url ?? page.page_url ?? null,
    hubConfig: hubConfigPath,
    local: true,
    synced,
    ...(syncedTools.length ? { syncedTools } : {}),
    ...(syncWarning ? { syncWarning } : {}),
    ...(linkedSiblings ? { linkedRepos: linkedSiblings.linked, ...(linkedSiblings.skipped.length ? { skippedRepos: linkedSiblings.skipped } : {}) } : {}),
    daemon,
    next: `Connected this checkout to Project Hub "${page.slug}" (${page.id}) via git-excluded ${hubConfigPath}. Join a session with \`tendril hub join --handle <name>\`.`,
  };
}

/** @param {string} path @param {{ id: string, role?: string }} repo */
function describeHubRepo(path, repo) {
  const git = currentGitInfo(path);
  let remoteUrl;
  if (git.remoteUrl && /^https?:\/\//.test(git.remoteUrl)) {
    try {
      const { origin, pathname } = new URL(git.remoteUrl);
      remoteUrl = origin + pathname;
    } catch { /* A local or malformed remote does not need to be shared in the Hub. */ }
  }
  return {
    name: repo.id, path, role: repo.role ?? 'linked', defaultBranch: git.branch || 'main',
    ...(remoteUrl ? { remoteUrl } : {}),
  };
}

/** @param {FoundHubConfig | null} found @param {string} checkout */
function findLocalRepo(found, checkout) {
  return found?.config.repos?.find(repo => resolve(found.root, repo.path) === resolve(checkout));
}

/** @param {Workspace} workspace @param {Flags} flags @param {AbortSignal=} signal */
async function joinHub(workspace, flags, signal) {
  const slug = await resolveHubSlug(workspace, flags);
  const requestedHandle = flags['agent-handle'] ?? flags.handle ?? process.env.TENDRIL_HUB_HANDLE;
  if (!requestedHandle) {
    throw fail('agent_handle_required', 'Pass a descriptive, distinct --handle for this agent session (for example --handle codex-review or --handle claude-auth).');
  }
  const cleanHandle = agentHandle(requestedHandle);
  const launchActionId = process.env.TENDRIL_HUB_ACTION;
  const launchClaim = process.env.TENDRIL_HUB_CLAIM;
  const sid = sessionIdFrom(flags) ?? `hub-${sha(launchActionId ?? `${cleanHandle}:${process.cwd()}:${Date.now()}`).slice(0, 12)}`;
  const harness = flags.host ?? flags.harness ?? process.env.TENDRIL_HUB_HARNESS ?? detectHost();
  const cwd = resolve(flags.repo ?? process.cwd());
  const git = currentGitInfo(cwd);
  const mainCheckout = listGitWorktrees(cwd)[0]?.path ?? git.root ?? cwd;
  const localRepo = findLocalRepo(await findHubConfig(cwd), mainCheckout);
  const machine = collectMachineMetrics((await runnerFor(workspace)).id);
  const repoId = process.env.TENDRIL_HUB_REPO ?? localRepo?.id ?? repoIdFor(mainCheckout);
  const channel = flags.channel ?? process.env.TENDRIL_HUB_CHANNEL ?? (cleanHandle.includes('review') ? `review-${cleanHandle}` : `session-${cleanHandle}`);
  const title = flags.title ?? `${git.name} · ${cleanHandle}`;

  await acquireLease(workspace, { sessionId: `hub:${sid}`, host: harness, slug }).catch(() => {});
  if (!flags['no-auto-agent']) {
    await ensureAgentRunning(workspace, { ...(flags.cli ? { cli: flags.cli } : {}), signal }).catch(() => {});
  }

  const page = await workspace.page(slug);
  await attachHubSoon(workspace, slug, async hub => {
    const view = await hub.view();
    if (!view.machines.some(item => item.id === machine.id)) {
      await hub.machines.report(machine.id, { ...machine, runnerOnline: false });
    }
    if (!view.repos.some(item => item.id === repoId)) {
      await hub.repos.upsert(repoId, describeHubRepo(mainCheckout, { ...localRepo, id: repoId }));
    }
    const operation = await hub.sessions.upsert(sid, {
      handle: cleanHandle,
      harness,
      machineId: machine.id,
      repoId,
      worktreePath: git.root ?? process.cwd(),
      ...(git.branch ? { gitBranch: git.branch } : {}),
      ...(flags['ui-branch'] ? { uiBranch: flags['ui-branch'] } : {}),
      channel,
      title,
      ...(flags.goal ? { goal: flags.goal } : {}),
      phase: flags.phase ?? 'working',
      statusText: flags.status ?? 'Connected and starting work',
      state: 'active',
      ...(launchActionId ? { launchActionId, launchClaim } : {}),
    });
    await requireAccepted(operation, 'Could not join the Project Hub', signal);
    if (git.root) {
      const wts = scanRepoWorktrees(git.root, { activeSessions: [{ id: sid, handle: cleanHandle, worktreePath: git.root, gitBranch: git.branch }], repoId, machineId: machine.id });
      const capped = capWorktreesForSync(wts, { currentPath: git.root });
      if (capped.worktrees.length) await hub.worktrees.sync(repoId, capped.worktrees, { machineId: machine.id });
    }
    await hub.event(`@${cleanHandle} (${harness} on ${machine.hostname}) joined #${channel}`, { kind: 'session', repoId, sessionId: sid, handle: cleanHandle });
  }, { signal });

  // Persist hub linkage on the harness session record so universal hooks (`session-end`, `stop`,
  // `prompt`, `post-tool`, `pre-invocation`) deliver messages and end hub-only sessions cleanly.
  const recordId = sessionIdFrom(flags) ?? sid;
  const prevRec = (await readSessionRecord(workspace, recordId)) ?? { id: recordId, delivered: [] };
  const nextRec = {
    ...prevRec,
    id: recordId,
    host: harness,
    hub: { slug, sessionId: sid, handle: cleanHandle, channel },
  };
  delete nextRec.endedAt;
  await writeSessionRecord(workspace, recordId, nextRec).catch(() => {});
  await releaseLease(workspace, hubSetupLease(slug)).catch(() => {});

  const upgradeAdvisories = await collectUpgradeAdvisories(workspace).catch(() => null);
  return {
    slug,
    page_url: page.page_url,
    sessionId: sid,
    handle: cleanHandle,
    harness,
    machine: machine.id,
    channel,
    deepLink: `#/chat/${channel}`,
    ...(upgradeAdvisories?.hasUpdates ? { upgradeAdvisories } : {}),
    next: `Share ${page.page_url}#/chat/${channel} — update progress with \`tendril hub status --handle ${cleanHandle} "…"\`, post rich Markdown with \`tendril hub say --handle ${cleanHandle} --room ${channel} "…"\`, and close cleanly with \`tendril hub end --handle ${cleanHandle}\`.`,
  };
}

/** Fetch pending hub chat messages addressed to `handle` (used by universal harness hooks). */
/** @returns {Promise<import('./companion.mjs').PageMessage[]>} */
export async function pendingHubMessages(/** @type {Workspace} */ workspace, /** @type {{ slug?: string, handle?: string, channel?: string, signal?: AbortSignal }} */ { slug, handle, channel, signal } = {}) {
  const rooms = ['main', 'agents', ...(channel && channel !== 'main' && channel !== 'agents' ? [channel] : [])];
  return withHub(workspace, /** @type {string} */ (slug), hub => hub.chat.inbox({ ...(handle ? { selfHandle: handle } : {}), rooms }), { signal, timeoutMs: 4000 });
}

/** Mark a hub-only session ended, mark its local session record ended, and release leases. */
export async function endHubSessionRecord(/** @type {Workspace} */ workspace, /** @type {{ slug?: string, sessionId?: string | null, handle?: string, recordId?: string | null, summary?: string, signal?: AbortSignal }} */ { slug, sessionId, handle, recordId, summary = 'Session ended', signal } = {}) {
  /** @type {{ ended: boolean, reason?: string, sessionId?: string, handle?: string }} */
  let result = { ended: false, reason: 'session_not_found' };
  try {
    result = await withHub(workspace, /** @type {string} */ (slug), async hub => {
      const view = await hub.view();
      const target = (sessionId && view.sessions.find(s => s.id === sessionId))
        || (handle && view.activeSessions.find(s => s.handle === String(handle).toLowerCase()));
      if (!target) return { ended: false, reason: 'session_not_found' };
      const op = await hub.sessions.end(target.id, summary);
      await op.materialized({ signal: AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]) }).catch(() => {});
      return { ended: true, sessionId: target.id, handle: target.handle };
    }, { signal, timeoutMs: 8000 });
  } catch (error) {
    result = { ended: false, reason: /** @type {{ code?: string }} */ (error).code ?? 'end_failed' };
  }
  const resolvedId = result.sessionId ?? sessionId;
  const localId = recordId ?? sessionId;
  if (localId) {
    const prev = (await readSessionRecord(workspace, localId)) ?? { id: localId, delivered: [] };
    await writeSessionRecord(workspace, localId, { ...prev, endedAt: new Date().toISOString() }).catch(() => {});
  }
  if (resolvedId) await releaseLease(workspace, `hub:${resolvedId}`).catch(() => {});
  if (sessionId) await releaseLease(workspace, `hub:${sessionId}`).catch(() => {});
  if (localId) await releaseLease(workspace, localId).catch(() => {});
  return result;
}

/** Deterministic digest of scanned worktrees used by the runner to skip unchanged durable syncs. */
export function worktreesDigest(/** @type {WorktreeReport[] | null | undefined} */ worktrees) {
  const normalized = [...(worktrees ?? [])]
    .map(w => ({
      path: w.path ?? '',
      branch: w.branch ?? null,
      headSha: w.headSha ?? null,
      dirty: Boolean(w.dirty),
      ahead: Number(w.ahead ?? 0),
      behind: Number(w.behind ?? 0),
      ownerSessionId: w.ownerSessionId ?? null,
      ownerHandle: w.ownerHandle ?? null,
      orphaned: Boolean(w.orphaned),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return sha(JSON.stringify(normalized));
}

/** Deterministic digest of slowly-changing machine topology (excludes live CPU/load/process jitter). */
export function machineTopologyDigest(/** @type {Partial<MachineMetrics> | null | undefined} */ metrics, runnerOnline = true) {
  return sha(JSON.stringify({
    id: metrics?.id ?? '',
    hostname: metrics?.hostname ?? '',
    os: metrics?.os ?? null,
    arch: metrics?.arch ?? null,
    memTotalMb: metrics?.memTotalMb ?? null,
    harnesses: [...(metrics?.harnesses ?? [])].sort(),
    runnerOnline: Boolean(runnerOnline),
  }));
}

/** Programmable per-repo host-machine runner (streams live telemetry via ephemeral signals, diff-gates worktrees, executes human-authorized host_actions). */
/** @param {Workspace} workspace @param {string} slug @param {Flags} flags @param {AbortSignal | undefined} signal @param {string} leaseId */
async function runHubRunner(workspace, slug, flags, signal, leaseId) {
  const found = await findHubConfig(flags.repo ? resolve(flags.repo) : process.cwd());
  const baseDir = found?.root ?? resolve(flags.repo ?? process.cwd());
  const runner = await runnerFor(workspace);
  const page = await workspace.page(slug);
  const intervalMs = Math.max(5, Number(flags['scan-interval'] ?? 30)) * 1000;
  const durableIntervalMs = Math.max(60, Number(flags['durable-interval'] ?? 900)) * 1000;

  /** @type {Record<string, unknown>} */
  let customActions = {};
  const actionsPath = flags.actions
    ? resolve(flags.actions)
    : (found?.config?.actionsModule ? resolve(baseDir, found.config.actionsModule) : join(baseDir, '.tendriller', 'hub-actions.mjs'));
  if (existsSync(actionsPath)) {
    try {
      const mod = await import(pathToFileURL(actionsPath).href);
      customActions = mod.actions ?? mod.default ?? {};
    } catch (error) {
      throw fail('hub_actions_load_failed', `Could not load ${actionsPath}: ${/** @type {Error} */ (error).message}`, 1);
    }
  }

  /** @type {string | null} */
  let lastTopologyDigest = null;
  let lastDurableMachineAt = 0;
  const lastWorktreeDigest = new Map();

  const processCycle = async (/** @type {ProjectHub} */ hub, /** @type {AttachedSession} */ session, { forceWorktrees = false, forceDurableMachine = false } = {}) => {
    await touchLease(workspace, leaseId);
    const m = collectMachineMetrics(runner.id);
    const now = Date.now();
    // Always publish live CPU/RAM/load/processes over ephemeral signals (0 durable Chronolog ops).
    await hub.machines.stream(m.id, { ...m, runnerOnline: true }, { ttlMs: Math.max(intervalMs * 3, 60_000) });
    const topo = machineTopologyDigest(m, true);
    let durableOps = 0;
    if (forceDurableMachine || topo !== lastTopologyDigest || (now - lastDurableMachineAt) >= durableIntervalMs) {
      await hub.machines.report(m.id, { ...m, runnerOnline: true });
      lastTopologyDigest = topo;
      lastDurableMachineAt = now;
      durableOps++;
    }
    const view = await hub.view();
    const pending = view.hostActions.filter(a => a.status === 'queued' &&
      (a.targetMachine === m.id || (a.kind === 'scan_worktrees' && !a.targetMachine)));
    const requestedScan = pending.some(a => a.kind === 'scan_worktrees');
    const repoPaths = new Map();
    for (const r of found?.config?.repos ?? []) repoPaths.set(r.id, resolve(baseDir, r.path));
    const mainCheckout = listGitWorktrees(baseDir)[0];
    if (mainCheckout && !findLocalRepo(found, mainCheckout.path) && !repoPaths.has(repoIdFor(mainCheckout.path))) {
      repoPaths.set(repoIdFor(mainCheckout.path), mainCheckout.path);
    }
    const registered = new Set(view.repos.map(repo => repo.id));
    for (const [repoId, repoPath] of repoPaths) {
      const wts = scanRepoWorktrees(repoPath, { activeSessions: view.activeSessions, repoId, machineId: m.id });
      const capped = capWorktreesForSync(wts, { currentPath: repoPath });
      if (capped.worktrees.length && !registered.has(repoId)) {
        await hub.repos.upsert(repoId, describeHubRepo(repoPath, { ...findLocalRepo(found, repoPath), id: repoId }));
        durableOps++;
      }
      const digest = worktreesDigest(capped.worktrees);
      if (forceWorktrees || requestedScan || lastWorktreeDigest.get(repoId) !== digest) {
        if (capped.worktrees.length || lastWorktreeDigest.has(repoId)) {
          await hub.worktrees.sync(repoId, capped.worktrees, { machineId: m.id, prune: !capped.truncated });
          durableOps++;
        }
        lastWorktreeDigest.set(repoId, digest);
      }
    }
    let processedActions = 0;
    for (const action of pending.toReversed()) {
      if (action.kind === 'scan_worktrees' && !action.targetMachine) {
        await hub.actions.update(action.id, 'done', { scannedRepos: [...repoPaths.keys()] });
        processedActions++;
        continue;
      }
      const claim = randomBytes(16).toString('hex');
      const claimed = await materialize(await hub.actions.claim(action.id, m.id, claim), signal);
      if (claimed.outcome !== 'accepted') continue;
      processedActions++;
      try {
        if (!(await reserveHostAction(runner, page.id, action.id))) {
          throw fail('launch_already_attempted', 'This runner already attempted the action. Check for an existing session before requesting another launch.');
        }
        const handler = Object.hasOwn(customActions, action.kind) ? customActions[action.kind] : null;
        const context = { workspace, slug, machine: m, baseDir, hub };
        if (action.kind === 'spawn_session' || action.kind === 'start_review') {
          const checkout = await resolveHubCheckout(action.payload, repoPaths, listGitWorktrees);
          let launched;
          const launchHarness = async (/** @type {{ prompt?: string }} */ options = {}) => {
            launched ??= launchHubHarness({ ...action.payload, prompt: options.prompt ?? action.payload.prompt }, {
              cwd: checkout.cwd, workspaceRoot: workspace.root, slug, actionId: action.id, claim,
            });
            const child = await launched;
            return { launched: true, pid: child.pid, ...checkout };
          };
          if (typeof handler === 'function') await handler(action.payload, { ...context, ...checkout, launchHarness });
          else await launchHarness();
          if (!launched) throw fail('launch_not_started', 'The custom launch handler must start the session with launchHarness.');
          const child = await launched;
          const started = await materialize(await hub.actions.update(action.id, 'started', { pid: child.pid, ...checkout }, { claim }), signal);
          if (started.outcome !== 'accepted' && started.rejectionCode !== 'action_unavailable') {
            throw fail('launch_unconfirmed', 'The process started, but its launch receipt could not be recorded.');
          }
          await waitForHubCheckIn(hub, action.id, child, { signal });
        } else if (action.kind === 'tool_action') {
          const toolId = String(action.payload?.tool ?? '').trim().toLowerCase();
          const toolAction = String(action.payload?.action ?? '').trim();
          const repoTools = await discoverRepoTools(baseDir);
          const matchedTool = repoTools.find(t => t.id === toolId);
          if (!matchedTool) throw fail('tool_not_found', `No repo tool "${toolId}" found in ${join(baseDir, '.tendriller/tools')}.`);
          const { publishAssetTree } = await import(kitModule(workspace, 'shared/helpers/hub-tools.mjs'));
          const result = await runToolAction(matchedTool, toolAction, {
            workspace,
            hub,
            session,
            repoRoot: baseDir,
            machine: m,
            payload: action.payload ?? {},
            publishAssetTree,
            signal,
          });
          await requireAccepted(await hub.actions.update(action.id, 'done', result ?? { ok: true }, { claim }), 'Could not record tool action completion', signal);
        } else {
          let result;
          if (typeof handler === 'function') result = await handler(action.payload, context);
          else if (action.kind === 'scan_worktrees') result = { scannedRepos: [...repoPaths.keys()] };
          else throw Error(`No handler registered for host action "${action.kind}" in ${actionsPath}`);
          await requireAccepted(await hub.actions.update(action.id, 'done', result ?? { ok: true }, { claim }), 'Could not record host action completion', signal);
        }
      } catch (thrown) {
        const err = /** @type {Error & { code?: string }} */ (thrown);
        if (signal?.aborted) throw err;
        const failure = await materialize(await hub.actions.update(action.id, 'failed',
          { code: err.code ?? 'host_action_failed', error: String(err.message).slice(0, 1000) }, { claim }), signal);
        if (failure.outcome !== 'accepted' && failure.rejectionCode !== 'action_unavailable') throw err;
      }
    }
    return { machine: m.id, repos: [...repoPaths.keys()], processedActions, durableOps };
  };

  if (flags.once) {
    return withHub(workspace, slug, (hub, session) => processCycle(hub, session, { forceWorktrees: true, forceDurableMachine: true }), { signal, timeoutMs: 120_000 });
  }

  const { createProjectHub } = await import(kitModule(workspace, 'shared/helpers/project-hub.mjs'));
  const { publishAssetTree } = await import(kitModule(workspace, 'shared/helpers/hub-tools.mjs'));
  const owned = await attachPage(workspace, slug, { ...(signal ? { signal } : {}) });
  const hub = /** @type {ProjectHub} */ (createProjectHub(owned.session));
  const watcherController = new AbortController();
  const watchSignal = signal ? AbortSignal.any([signal, watcherController.signal]) : watcherController.signal;
  const toolWatchers = await startRepoToolWatchers(baseDir, {
    signal: watchSignal,
    onTrigger: async (tool, actionName, info) => {
      await runToolAction(tool, actionName, {
        workspace,
        hub,
        session: owned.session,
        repoRoot: baseDir,
        machine: runner,
        payload: info,
        publishAssetTree,
        signal: watchSignal,
      }).catch(() => {});
    },
  }).catch(() => ({ toolCount: 0, close() {} }));
  try {
    await processCycle(hub, owned.session, { forceWorktrees: true, forceDurableMachine: true });
    for (;;) {
      if (signal?.aborted) return { stopped: true, machine: runner.id };
      // Wake early if a new host action arrives via session.changes(), otherwise wait intervalMs.
      const waitSignal = AbortSignal.any([AbortSignal.timeout(intervalMs), ...(signal ? [signal] : [])]);
      try { for await (const _ of owned.session.changes({ signal: waitSignal })) break; }
      catch { /* timeout or abort */ }
      if (signal?.aborted) return { stopped: true, machine: runner.id };
      await processCycle(hub, owned.session).catch(() => {});
    }
  } finally {
    watcherController.abort();
    toolWatchers.close();
    const shutdownMetrics = collectMachineMetrics(runner.id);
    await hub.machines.stream(runner.id, { ...shutdownMetrics, runnerOnline: false }, { ttlMs: 5000 }).catch(() => {});
    await hub.machines.report(runner.id, { ...shutdownMetrics, runnerOnline: false })
      .then((/** @type {HubOperation} */ op) => op.materialized({ signal: AbortSignal.timeout(2500) }))
      .catch(() => {});
    await owned.detach().catch(() => {});
  }
}

/** @param {Workspace} workspace @param {string[]} args @param {Flags} flags */
export async function hubCommand(workspace, args, flags, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
  const [action, ...rest] = args;
  if (action === 'init') return initHub(workspace, flags, signal);
  if (action === 'connect') return connectHub(workspace, rest[0], flags, signal);
  if (action === 'join') return joinHub(workspace, flags, signal);
  const slug = await resolveHubSlug(workspace, flags);
  if (action === 'runner') {
    const leaseId = `hub-runner:${process.pid}:${slug}`;
    await acquireLease(workspace, { sessionId: leaseId, slug, pid: process.pid });
    try {
      if (!flags['no-auto-agent']) await ensureAgentRunning(workspace, { ...(flags.cli ? { cli: flags.cli } : {}), signal });
      return await runHubRunner(workspace, slug, flags, signal, leaseId);
    } finally {
      await releaseLease(workspace, leaseId);
    }
  }

  if (!flags['no-auto-agent']) {
    await ensureAgentRunning(workspace, { ...(flags.cli ? { cli: flags.cli } : {}), signal }).catch(() => {});
  }
  /** @template T @param {(hub: ProjectHub, session: AttachedSession) => T | Promise<T>} fn */
  const run = fn => withHub(workspace, slug, fn, { signal, autoStart: !flags['no-auto-agent'] });
  const text = (index = 0, label = 'text') => { const v = rest.slice(index).join(' ').trim(); if (!v) throw fail('text_required', `Supply the ${label}.`); return v; };

  switch (action) {
    case 'show': {
      const page = await workspace.page(slug);
      return run(async hub => ({ slug, page_url: page.page_url, open_url: page.open_url ?? page.page_url, view: await hub.view() }));
    }
    case 'search': return run(async hub => ({ slug, query: text(0, 'search query'), ...(await hub.search(text(0, 'search query'))) }));
    case 'status': {
      const sid = sessionIdFrom(flags);
      const h = flags.handle ?? process.env.TENDRIL_HUB_HANDLE;
      if (!sid && !h) throw fail('session_or_handle_required', 'Pass --handle H or run inside an identified session.');
      return run(async hub => {
        const view = await hub.view();
        const target = h ? view.activeSessions.find(s => s.handle === String(h).toLowerCase()) : view.activeSessions.find(s => s.id === sid);
        if (!target) throw fail('hub_session_not_joined', 'No active session matches. Run tendril hub join --handle <name> and use that handle to update it.');
        const operation = await hub.sessions.upsert(target.id, {
          statusText: text(0, 'status text'),
          ...(flags.phase ? { phase: flags.phase } : {}),
          ...(flags.detail ? { detail: flags.detail } : {}),
          ...(flags.progress !== undefined ? { progress: Number(flags.progress) } : {}),
          ...(flags['ui-branch'] ? { uiBranch: flags['ui-branch'] } : {}),
        });
        await requireAccepted(operation, 'Could not update the Hub session', signal);
        return stored(operation);
      });
    }
    case 'end': {
      const sid = sessionIdFrom(flags);
      const h = flags.handle ?? process.env.TENDRIL_HUB_HANDLE;
      return endHubSessionRecord(workspace, {
        slug,
        sessionId: sid,
        handle: h,
        recordId: sid,
        summary: flags.summary ?? 'Session ended',
        signal,
      });
    }
    case 'repos': {
      const [sub, id] = rest;
      if (!sub || sub === 'list') return run(async hub => ({ repos: (await hub.view()).repos }));
      if (sub === 'add') {
        if (!id) throw fail('repo_id_required', 'Use tendril hub repos add <id> --path DIR [--name N] [--role linked|primary].');
        const dir = resolve(flags.path ?? flags.repo ?? process.cwd());
        const git = currentGitInfo(dir);
        return run(async hub => stored(await hub.repos.upsert(id, { name: flags.name ?? id, path: dir, role: flags.role ?? 'linked', defaultBranch: git.branch || 'main', ...(flags.remote ? { remoteUrl: flags.remote } : {}) })));
      }
      throw fail('repos_action_unknown', 'Use tendril hub repos list | add <id> --path DIR.');
    }
    case 'worktrees': {
      const [sub] = rest;
      if (sub === 'sync') {
        const found = await findHubConfig(flags.repo ? resolve(flags.repo) : process.cwd());
        const baseDir = found?.root ?? resolve(flags.repo ?? process.cwd());
        const machine = collectMachineMetrics((await runnerFor(workspace)).id);
        return run(async hub => {
          const view = await hub.view();
          const targets = new Map();
          if (flags.repos) for (const p of String(flags.repos).split(',')) { const r = resolve(p.trim()); targets.set(basename(r), r); }
          else {
            for (const r of found?.config?.repos ?? []) targets.set(r.id, resolve(baseDir, r.path));
            for (const r of view.repos) if (r.path && existsSync(r.path)) targets.set(r.id, r.path);
            if (!targets.size) targets.set(basename(baseDir), baseDir);
          }
          /** @type {Record<string, { count: number, orphaned: number, total?: number, omitted?: number }>} */
          const synced = {};
          for (const [repoId, repoPath] of targets) {
            const wts = scanRepoWorktrees(repoPath, { activeSessions: view.activeSessions, repoId, machineId: machine.id });
            const capped = capWorktreesForSync(wts, { currentPath: repoPath });
            await hub.worktrees.sync(repoId, capped.worktrees, { machineId: machine.id, prune: !capped.truncated });
            synced[repoId] = {
              count: capped.worktrees.length,
              orphaned: capped.worktrees.filter(w => w.orphaned).length,
              ...(capped.truncated ? { total: capped.total, omitted: capped.omitted } : {}),
            };
          }
          return { machine: machine.id, synced };
        });
      }
      return run(async hub => {
        const v = await hub.view();
        return { worktrees: v.worktrees, orphaned: v.orphanedWorktrees };
      });
    }
    case 'machines': {
      const [sub] = rest;
      if (sub === 'report') {
        const m = collectMachineMetrics((await runnerFor(workspace)).id);
        return run(async hub => {
          const previous = (await hub.view()).machines.find(item => item.id === m.id);
          return { machine: m.id, ...(await stored(await hub.machines.report(m.id, { ...m, runnerOnline: previous?.runnerOnline ?? false }))) };
        });
      }
      return run(async hub => ({ machines: (await hub.view()).machines }));
    }
    case 'plan': {
      const [sub, fileOrSlug] = rest;
      if (sub === 'list' || !sub) return run(async hub => ({ plans: (await hub.view()).plans.map(({ slug: s, title, status, repoId, filePath, authorHandle }) => ({ slug: s, title, status, repoId, filePath, authorHandle, deepLink: `#/plans/${s}` })) }));
      if (sub === 'show' && fileOrSlug) return run(async hub => ({ plan: await hub.plans.get(fileOrSlug) }));
      if (sub === 'publish' && fileOrSlug) {
        const abs = resolve(fileOrSlug);
        const contentMd = await readFile(abs, 'utf8');
        if (contentMd.length > 16_384) throw fail('hub_plan_too_large', 'This plan exceeds 16,384 characters. Shorten it or publish it as separate plans.');
        const heading = /^#\s+(.+)$/m.exec(contentMd)?.[1]?.trim();
        const planSlug = flags.slug ?? basename(abs, extname(abs)).toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
        const title = flags.title ?? heading ?? planSlug;
        const git = currentGitInfo(dirname(abs));
        return run(async hub => {
          const operation = await hub.plans.publish(planSlug, {
            title,
            contentMd,
            repoId: git.name,
            filePath: fileOrSlug,
            status: flags.status ?? 'active',
            ...(flags.handle ? { authorHandle: flags.handle } : {}),
          });
          await requireAccepted(operation, 'Could not publish the plan', signal);
          return {
            slug: planSlug, deepLink: `#/plans/${planSlug}`, markdownLink: `[${title}](#/plans/${planSlug})`,
            ...(await stored(operation)),
          };
        });
      }
      throw fail('plan_action_unknown', 'Use tendril hub plan publish <file.md> [--slug S] [--title T] | list | show <slug>.');
    }
    case 'goal': {
      const [sub, ...more] = rest;
      if (sub === 'add') {
        const title = more.join(' ').trim();
        if (!title) throw fail('title_required', 'Supply a goal title.');
        const gid = flags.id ?? `goal-${randomBytes(4).toString('hex')}`;
        return run(async hub => ({ id: gid, ...(await stored(await hub.goals.upsert(gid, { title, ...(flags.description ? { description: flags.description } : {}), ...(flags['target-date'] ? { targetDate: flags['target-date'] } : {}), status: flags.status ?? 'active' }))) }));
      }
      if (sub === 'milestone') {
        const [goalId, ...titleParts] = more;
        const title = titleParts.join(' ').trim();
        if (!goalId || !title) throw fail('milestone_required', 'Use tendril hub goal milestone <goal-id> <title> [--done] [--handle H].');
        const mid = flags.id ?? `ms-${randomBytes(4).toString('hex')}`;
        return run(async hub => ({ id: mid, goalId, ...(await stored(await hub.goals.milestone(mid, goalId, { title, done: Boolean(flags.done), ...(flags.handle ? { ownerHandle: flags.handle } : {}) }))) }));
      }
      return run(async hub => ({ goals: (await hub.view()).goals }));
    }
    case 'widget': {
      const [sub, wid, fileArg] = rest;
      if (sub === 'publish') {
        if (!wid) throw fail('widget_id_required', 'Use tendril hub widget publish <id> --title T --kind chart|metrics|table|markdown --spec JSON.');
        /** @type {Record<string, unknown>} */
        let spec = {};
        if (flags.spec) { try { spec = JSON.parse(flags.spec); } catch { throw fail('spec_invalid', '--spec must be valid JSON.'); } }
        return run(async hub => ({
          id: wid,
          deepLink: `#/widgets/${wid}`,
          markdownLink: `[${flags.title ?? wid}](#/widgets/${wid})`,
          ...(await stored(await hub.widgets.publish(wid, { title: flags.title ?? wid, kind: flags.kind ?? 'markdown', spec, ...(flags.channel ? { channel: flags.channel } : {}) }))),
        }));
      }
      if (sub === 'image') {
        if (!wid || !fileArg) throw fail('widget_image_required', 'Use tendril hub widget image <id> <file> --title T [--caption C].');
        const bytes = new Uint8Array(await readFile(resolve(fileArg)));
        const mime = mimeFromPath(fileArg);
        return run(async (hub, session) => {
          const ref = await session.content.put(bytes, { mediaType: mime, deduplicate: true });
          return {
            id: wid,
            deepLink: `#/widgets/${wid}`,
            markdownLink: `[${flags.title ?? wid}](#/widgets/${wid})`,
            ...(await stored(await hub.widgets.publish(wid, { title: flags.title ?? wid, kind: 'image', spec: { ref, mime, caption: flags.caption ?? '' } }))),
          };
        });
      }
      if (sub === 'remove' && wid) return run(async hub => stored(await hub.widgets.remove(wid)));
      throw fail('widget_action_unknown', 'Use tendril hub widget publish <id> --title T --kind K --spec JSON | image <id> <file> --title T | remove <id>.');
    }
    case 'say': {
      const room = flags.room ?? flags.channel ?? 'main';
      const fromHandle = flags.handle ?? process.env.TENDRIL_HUB_HANDLE;
      const toHandles = flags.to ? String(flags.to).split(',').map(s => s.trim().replace(/^@/, '').toLowerCase()).filter(Boolean) : [];
      /** @type {unknown} */
      let data;
      if (flags.data !== undefined) { try { data = JSON.parse(flags.data); } catch { throw fail('data_invalid', '--data must be valid JSON.'); } }
      return run(async hub => stored(await hub.chat.post(text(0, 'message text'), { room, ...(fromHandle ? { fromHandle } : {}), toHandles, ...(data !== undefined ? { data } : {}) })));
    }
    case 'inbox': {
      const selfHandle = flags.handle ?? process.env.TENDRIL_HUB_HANDLE;
      const rooms = flags.rooms ? String(flags.rooms).split(',').map(s => s.trim()).filter(Boolean) : null;
      return run(async hub => ({ pending: await hub.chat.inbox({ ...(selfHandle ? { selfHandle } : {}), rooms }) }));
    }
    case 'reply': {
      const selfHandle = flags.handle ?? process.env.TENDRIL_HUB_HANDLE;
      return run(async hub => {
        const pending = await hub.chat.inbox({ ...(selfHandle ? { selfHandle } : {}) });
        const target = flags.to ? pending.find(m => m.operationId === flags.to) : pending[0];
        if (!target) throw fail('no_pending_message', flags.to ? `No pending message ${flags.to}.` : 'No pending message addressed to this handle.');
        return { inReplyTo: target.operationId, ...(await stored(await hub.chat.reply(target, text(0, 'reply text'), { ...(selfHandle ? { fromHandle: selfHandle } : {}) }))) };
      });
    }
    case 'wait': {
      const selfHandle = flags.handle ?? process.env.TENDRIL_HUB_HANDLE;
      const rooms = flags.rooms ? String(flags.rooms).split(',').map(s => s.trim()).filter(Boolean) : null;
      const timeoutMs = Math.min(Math.max(Number(flags.timeout ?? 1800), 1), 86_400) * 1000;
      const leaseId = `hub-wait:${selfHandle ?? 'agent'}:${process.pid}`;
      await acquireLease(workspace, { sessionId: leaseId, host: detectHost(), slug, pid: process.pid, ttlMs: Math.max(timeoutMs + 60_000, 120_000) }).catch(() => {});
      const owned = await attachPage(workspace, slug, { signal });
      // The timeout ends the waiting, not the connection: a read it falls into still answers
      const lifetime = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
      const { createProjectHub } = await import(kitModule(workspace, 'shared/helpers/project-hub.mjs'));
      const hub = /** @type {ProjectHub} */ (createProjectHub(owned.session));
      try {
        for (;;) {
          const fresh = await hub.chat.inbox({ ...(selfHandle ? { selfHandle } : {}), rooms });
          if (fresh.length) return { slug, handle: selfHandle ?? null, messages: fresh };
          try { for await (const _ of owned.session.changes({ signal: lifetime })) break; }
          catch (err) { if (lifetime.aborted) return { slug, messages: [], timedOut: true }; throw err; }
          if (lifetime.aborted) return { slug, messages: [], timedOut: true };
        }
      } finally {
        await releaseLease(workspace, leaseId).catch(() => {});
        await owned.detach().catch(() => {});
      }
    }
    case 'review': {
      const cwd = resolve(flags.repo ?? process.cwd());
      const git = currentGitInfo(cwd);
      const mainCheckout = listGitWorktrees(cwd)[0];
      if (!mainCheckout) throw fail('git_checkout_required', 'Run hub review from a Git checkout or pass --repo DIR.');
      const target = rest[0] && rest[0] !== 'HEAD' ? rest[0] : (git.branch && git.branch !== 'HEAD' ? git.branch : git.root);
      const localRepo = findLocalRepo(await findHubConfig(cwd), mainCheckout.path);
      const page = await workspace.page(slug);
      const harness = flags.harness ?? 'codex';
      const handle = agentHandle(flags.handle ?? `review-${randomBytes(3).toString('hex')}`);
      const channel = flags.channel ?? `review-${handle}`;
      const prompt = flags.prompt ?? `Review the selected checkout. Post findings in #${channel} and coordinate via @handle.`;
      return run(async hub => {
        const view = await hub.view();
        const machines = view.machines.filter(m => m.id.startsWith('runner-') && (flags.machine
          ? m.id === flags.machine || m.hostname === flags.machine
          : m.runnerOnline));
        if (machines.length !== 1) throw fail('review_runner_required', machines.length
          ? 'Choose a runner with --machine ID from tendril hub machines.'
          : 'No matching runner is registered. Start tendril hub runner, or select a registered runner with --machine ID.');
        const machine = machines[0];
        const repo = localRepo?.id ?? view.repos.find(item => item.path === mainCheckout.path)?.id ?? repoIdFor(mainCheckout.path);
        const approval = await hub.actions.proposeReview(`Kick off ${harness} review (@${handle}) on ${target}?`.slice(0, 300),
          { branch: target, harness, handle, channel, prompt, repo }, { targetMachine: machine.id, detail: prompt });
        await requireAccepted(approval.op, 'Could not request review approval', signal);
        const told = await tellPeople(workspace, page, 'ask', { signal });
        return {
          queued: false, awaitingHumanApproval: true, decisionId: approval.id, actionId: approval.id, machine: machine.id, channel, handle, ...told,
          open_url: page.open_url ?? page.page_url, next: 'Open the Hub and approve the review under Overview → Needs your decision.',
        };
      });
    }
    case 'tool': {
      const [sub, toolId, actionOrJson] = rest;
      const found = await findHubConfig(flags.repo ? resolve(flags.repo) : process.cwd());
      const repoRoot = found?.root ?? resolve(flags.repo ?? currentGitInfo().root ?? process.cwd());
      if (!sub || sub === 'list') {
        const local = await discoverRepoTools(repoRoot);
        return run(async hub => ({
          repoTools: local.map(({ id, title, kind, topic, watchPaths, onWatchChange }) => ({ id, title, kind, topic, watchCount: watchPaths.length, onWatchChange })),
          hubTools: (await hub.view()).tools ?? [],
        }));
      }
      if (sub === 'sync') {
        const { publishAssetTree } = await import(kitModule(workspace, 'shared/helpers/hub-tools.mjs'));
        return run(async (hub, session) => ({
          slug,
          synced: await syncRepoTools(workspace, hub, session, {
            repoRoot,
            ...(toolId ? { toolIds: [toolId] } : {}),
            withPreview: Boolean(flags['with-preview']),
            publishAssetTree,
            signal,
          }),
        }));
      }
      if (sub === 'pin') {
        if (!toolId) throw fail('tool_id_required', 'Use tendril hub tool pin <id> [--handle H] [--channel C].');
        const sid = sessionIdFrom(flags);
        const h = flags.handle ?? process.env.TENDRIL_HUB_HANDLE;
        return run(async hub => {
          const view = await hub.view();
          const targetSession = sid
            ? view.sessions.find(s => s.id === sid)
            : (h ? view.activeSessions.find(s => s.handle === String(h).toLowerCase()) : null);
          const op = await hub.tools.pin(toolId, {
            sessionId: targetSession?.id ?? sid ?? '',
            channel: flags.channel ?? targetSession?.channel ?? '',
          });
          await requireAccepted(op, 'Could not pin tool', signal);
          return { id: toolId, sessionId: targetSession?.id ?? null, channel: flags.channel ?? targetSession?.channel ?? null, deepLink: `#/tools/${toolId}` };
        });
      }
      if (sub === 'query') {
        if (!toolId) throw fail('tool_id_required', 'Use tendril hub tool query <id> [--arg JSON].');
        let arg = null;
        if (flags.arg !== undefined) {
          try { arg = JSON.parse(flags.arg); } catch { throw fail('arg_invalid', '--arg must be valid JSON.'); }
        }
        return run(async (hub, session) => {
          const tool = ((await hub.view()).tools ?? []).find(t => t.id === toolId);
          const topic = tool?.topic ?? `tool/${toolId}`;
          const view = await session.readView();
          try { return { id: toolId, topic, value: await view.query(topic, arg) }; }
          finally { await view.release?.(); }
        });
      }
      if (sub === 'submit') {
        const rawJson = actionOrJson ?? flags.payload;
        if (!toolId || !rawJson) throw fail('tool_submit_required', 'Use tendril hub tool submit <id> \'{"action":"..."}\'.');
        let input;
        try { input = JSON.parse(rawJson); } catch { throw fail('payload_invalid', 'Tool submit payload must be valid JSON.'); }
        return run(async (hub, session) => {
          const tool = ((await hub.view()).tools ?? []).find(t => t.id === toolId);
          const topic = tool?.topic ?? `tool/${toolId}`;
          const op = await session.submit({ updates: [{ topic, input }] });
          await requireAccepted(op, 'Tool operation rejected', signal);
          return { id: toolId, topic, ...(await stored(op)) };
        });
      }
      if (sub === 'run') {
        if (!toolId || !actionOrJson) throw fail('tool_run_required', 'Use tendril hub tool run <id> <action> [--payload JSON].');
        let payload = {};
        if (flags.payload !== undefined) {
          try { payload = JSON.parse(flags.payload); } catch { throw fail('payload_invalid', '--payload must be valid JSON.'); }
        }
        const tools = await discoverRepoTools(repoRoot);
        const tool = tools.find(t => t.id === toolId);
        if (!tool) throw fail('tool_not_found', `No repo tool "${toolId}" found in ${join(repoRoot, '.tendriller/tools')}.`);
        const { publishAssetTree } = await import(kitModule(workspace, 'shared/helpers/hub-tools.mjs'));
        return run(async (hub, session) => ({
          id: toolId,
          action: actionOrJson,
          result: await runToolAction(tool, actionOrJson, {
            workspace, hub, session, repoRoot, machine: await localHubRunner(session.identity.publicKey), payload, publishAssetTree, signal,
          }),
        }));
      }
      throw fail('tool_action_unknown', 'Use tendril hub tool list | sync [id] [--with-preview] | pin <id> | query <id> | submit <id> JSON | run <id> <action>.');
    }
    case 'tunnel': {
      const [nameOrList] = rest;
      if (nameOrList === 'list') {
        return listTunnelsForPage(workspace, slug, { noAutoAgent: Boolean(flags['no-auto-agent']), signal });
      }
      const tunnelId = nameOrList ?? flags.name ?? 'dev';
      if (flags.port === undefined) {
        throw fail('port_required', 'Use: tendril hub tunnel [name] --port <port> [--title T] [--cmd "npm run dev"] [--handle H] [--path /] [--allow-readers]');
      }
      const title = flags.title ?? `${tunnelId} (:${flags.port})`;
      const sid = sessionIdFrom(flags);
      const handle = flags.handle ?? process.env.TENDRIL_HUB_HANDLE ?? null;
      const runner = await runnerFor(workspace);
      // Register/update a live preview entry in hub.tools so browsers immediately see a clickable tab & session pin.
      await run(async hub => {
        const view = await hub.view();
        const targetSession = sid
          ? view.sessions.find(s => s.id === sid)
          : (handle ? view.activeSessions.find(s => s.handle === String(handle).toLowerCase()) : null);
        const op = await hub.tools.upsert('live-preview', {
          title: 'Live Preview',
          description: 'End-to-end encrypted live local webapp tunnel (HTTP + WebSocket/HMR).',
          icon: '🌐',
          kind: 'preview',
          topic: 'hub',
          ...(targetSession?.id ? { sessionId: targetSession.id } : {}),
          ...(targetSession?.channel ? { channel: targetSession.channel } : {}),
          status: 'ready',
        });
        await requireAccepted(op, 'Could not register Live Preview tool', signal);
      }).catch(() => {});
      return startLocalTunnelForPage(workspace, slug, {
        tunnelId,
        port: Number(flags.port),
        host: flags.host ?? '127.0.0.1',
        title,
        basePath: flags.path ?? '/',
        allowReaders: Boolean(flags['allow-readers']),
        cmd: flags.cmd ?? null,
        cwd: resolve(flags.repo ?? process.cwd()),
        handle,
        sessionId: sid ?? null,
        machineId: runner.id,
        noAutoAgent: Boolean(flags['no-auto-agent']),
        signal,
        onEvent: (/** @type {unknown} */ ev) => { process.stdout.write(JSON.stringify(ev) + '\n'); },
      });
    }
    default:
      throw fail('hub_action_unknown', 'Use tendril hub init|join|status|end|repos|worktrees|machines|plan|goal|widget|tool|tunnel|say|inbox|reply|wait|review|search|show|runner.');
  }
}

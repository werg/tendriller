#!/usr/bin/env node
// Antigravity SessionStart hook for Tendriller workspaces.
// Fast local check (~5ms, zero network): inspects tendriller.json and
// .tendriller/consumers/antigravity/*/bridge-status.json to alert the resumed
// session if the CLI Language Server changed or unanswered page requests wait.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** What Antigravity passes a hook on stdin. */
interface HookPayload {
  cwd?: unknown;
  workspacePaths?: unknown;
  conversationId?: unknown;
}

/** What consumers/antigravity-bridge.mjs writes about itself. */
interface BridgeStatus {
  pid?: number;
  state?: string;
  conversationId?: string;
  lsAddress?: string;
  pages?: string[];
  pendingCount?: number;
}

interface InspectedBridgeStatus extends BridgeStatus {
  alive: boolean;
  statusPath: string;
}

interface ReleaseChannelSource {
  logId?: string;
  viewName?: string;
  domain?: string;
  authPolicy?: string;
  expectedCadenceMs?: number;
}

interface ChannelAdvisory {
  id: string;
  title?: string;
  action?: string;
  kind?: string;
  severity?: string;
  revoked?: boolean;
  expiresAtMs?: number;
  audiences?: string[];
  match?: Record<string, unknown> | null;
}

/** The release-channel advisories the agent program last verified. */
interface ChannelCache {
  source?: ReleaseChannelSource;
  acknowledged?: string[];
  advisories?: ChannelAdvisory[];
  staleChannels?: Array<{ alias?: string }>;
  cut?: { cutTimeMs?: number };
}

function readStdin(): Promise<string> {
  return new Promise(resolvePromise => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => resolvePromise(data));
    process.stdin.on('error', () => resolvePromise(''));
  });
}

function isPidAlive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException)?.code !== 'ESRCH'; }
}

function findTendrillerRoots(payload: HookPayload): string[] {
  const candidates = new Set<string>();
  if (typeof payload?.cwd === 'string' && payload.cwd) candidates.add(resolve(payload.cwd));
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p) candidates.add(resolve(p));
    }
  }
  return [...candidates].filter(dir => existsSync(join(dir, 'tendriller.json')));
}

function inspectBridgeStatuses(root: string): InspectedBridgeStatus[] {
  const base = join(root, '.tendriller', 'consumers', 'antigravity');
  if (!existsSync(base)) return [];
  const results: InspectedBridgeStatus[] = [];
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const statusPath = join(base, entry.name, 'bridge-status.json');
    if (!existsSync(statusPath)) continue;
    try {
      const parsed = JSON.parse(readFileSync(statusPath, 'utf8')) as BridgeStatus;
      results.push({ ...parsed, alive: isPidAlive(parsed.pid), statusPath });
    } catch { /* ignore unreadable status */ }
  }
  return results;
}

function inspectCachedAdvisories(root: string): string[] {
  const notices: string[] = [];
  const p = join(root, '.tendriller', 'agent', 'channel-advisories.json');
  if (!existsSync(p)) return notices;
  let channelCache: ChannelCache | null = null;
  try { channelCache = JSON.parse(readFileSync(p, 'utf8')) as ChannelCache; } catch { return notices; }
  let configured: ReleaseChannelSource | undefined;
  try {
    const logId = process.env.TENDRIL_RELEASE_CHANNEL_LOG_ID;
    const logUrl = process.env.TENDRIL_RELEASE_CHANNEL_URL;
    if (logId || logUrl) {
      if (!logId || !logUrl) return notices;
      configured = { logId };
    } else {
      configured = (JSON.parse(readFileSync(join(root, 'tendriller.json'), 'utf8')) as { releaseChannel?: ReleaseChannelSource }).releaseChannel;
    }
  } catch { return notices; }
  if (typeof configured?.logId !== 'string' || !channelCache?.source || channelCache.source.logId !== configured.logId ||
      channelCache.source.viewName !== (configured.viewName ?? 'channel/production') ||
      (channelCache.source.domain ?? 'release') !== (configured.domain ?? 'release') ||
      channelCache.source.authPolicy !== (configured.authPolicy ?? 'quorum')) return notices;
  const ack = new Set(Array.isArray(channelCache.acknowledged) ? channelCache.acknowledged : []);
  const now = Date.now();
  const active = (Array.isArray(channelCache.advisories) ? channelCache.advisories : []).filter(
    a => a && !a.revoked && !ack.has(a.id) && (a.expiresAtMs === undefined || !Number.isFinite(a.expiresAtMs) || a.expiresAtMs > now) &&
      (!Array.isArray(a.audiences) || a.audiences.includes('agents') || a.audiences.includes('mcp')) &&
      (!a.match || Object.keys(a.match).length === 0) &&
      (a.kind === 'upgrade' || a.kind === 'security' || a.severity === 'critical' || a.severity === 'warning'),
  );
  if (active.length > 0) {
    const first = active[0];
    notices.push(`Tendriller workspace (${root}): ${active.length} verified release-channel advisor${active.length === 1 ? 'y' : 'ies'} (${first.title ?? first.id}${first.action ? `; next: \`${first.action}\`` : ''}).`);
  }
  const stale = Array.isArray(channelCache.staleChannels) ? [...channelCache.staleChannels] : [];
  const cadence = configured.expectedCadenceMs ?? channelCache.source.expectedCadenceMs;
  if (stale.length === 0 && cadence !== undefined && Number.isFinite(cadence) && now - (channelCache.cut?.cutTimeMs ?? NaN) > cadence) stale.push({ alias: 'release' });
  if (stale.length > 0) {
    notices.push(`Tendriller workspace (${root}): ${stale.length} release channel(s) have no recent verified cut (${stale.map(s => s.alias).join(', ')}). Check mirror/peer connectivity.`);
  }
  return notices;
}

async function main(): Promise<void> {
  const raw = await readStdin();
  let payload: HookPayload = {};
  try { payload = raw.trim() ? (JSON.parse(raw) as HookPayload) : {}; } catch { /* ignore */ }

  const roots = findTendrillerRoots(payload);
  if (!roots.length) {
    process.stdout.write('{}\n');
    return;
  }

  const currentConvId = String(payload.conversationId ?? process.env.ANTIGRAVITY_CONVERSATION_ID ?? '').toLowerCase();
  const currentLs = String(process.env.ANTIGRAVITY_LS_ADDRESS ?? '').trim();
  const notes: string[] = [];

  for (const root of roots) {
    const attachExists = existsSync(join(root, '.tendriller', 'agent', 'attach.json'));
    const statuses = inspectBridgeStatuses(root);
    const matching = statuses.find(s => s.conversationId && s.conversationId.toLowerCase() === currentConvId);
    const pendingTotal = statuses.reduce((acc, s) => acc + (s.pendingCount !== undefined && Number.isSafeInteger(s.pendingCount) ? s.pendingCount : 0), 0);

    if (matching) {
      const lsMismatch = Boolean(currentLs && matching.lsAddress && matching.lsAddress !== currentLs);
      if (!matching.alive || matching.state !== 'running' || lsMismatch) {
        const pages = Array.isArray(matching.pages) && matching.pages.length ? matching.pages.join(',') : '<pages>';
        notes.push(
          `Tendriller workspace (${root}): previous Antigravity bridge for this conversation is ${lsMismatch ? 'bound to an earlier CLI Language Server' : 'not running'} (pending unanswered requests: ${pendingTotal}). ` +
          `Restart it in this session with \`node consumers/antigravity-bridge.mjs --workspace ${JSON.stringify(root)} --pages ${pages} --conversation "$ANTIGRAVITY_CONVERSATION_ID" --mode agentapi\`, or run \`--doctor\` to verify sandbox network rules.`,
        );
      } else if (pendingTotal > 0) {
        notes.push(`Tendriller workspace (${root}): ${pendingTotal} unanswered page request(s) are pending in the active bridge.`);
      }
    } else if (pendingTotal > 0) {
      notes.push(`Tendriller workspace (${root}): ${pendingTotal} unanswered page request(s) recorded by a previous Antigravity bridge. Inspect with \`tendril status\` and \`tendril --page <slug> query agentFeed null\`.`);
    } else if (!attachExists) {
      notes.push(`Tendriller workspace detected at ${root} (native participant not currently attached). Run \`tendril agent run\` if browsers need admission or live agent responses.`);
    }
    notes.push(...inspectCachedAdvisories(root));
  }

  if (!notes.length) {
    process.stdout.write('{}\n');
    return;
  }
  process.stdout.write(JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: notes.join('\n'),
        },
      },
    ],
  }) + '\n');
}

main().catch(() => { process.stdout.write('{}\n'); });

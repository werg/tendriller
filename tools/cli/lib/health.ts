/**
 * Platform-wide health & fault alerting for `tendril agent run`.
 *
 * Observes every structured event emitted by `runAgent` (hub, grants, admission,
 * direct peer links, page open/materialization, broadcasts) so agents are never
 * blind when a running workspace daemon degrades:
 *  - Critical faults (`agent_revoked`, `page_failed`, `session_ended`,
 *    `broadcast_rejected`, `materialization_error`) alert immediately.
 *  - Transient host/peer/network faults debounce across a rolling window
 *    (default 3 faults in 60s) with a 5-minute per-signature cooldown so brief
 *    reconnect blips never spam, while sustained outages alert promptly.
 *  - Persists `.tendriller/agent/health.json` so `tendril status` surfaces active
 *    degradation to any agent or CLI.
 *  - When running inside Google Antigravity (`ANTIGRAVITY_CONVERSATION_ID`),
 *    pushes a direct `agentapi send-message` wake alert (opt out with
 *    `TENDRILLER_NO_HEALTH_ALERTS=1`).
 */
import { execFile, type ExecFileOptions } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

/** What `runAgent` reports; only these fields are read. */
export interface AgentReport {
  slug?: unknown;
  page?: unknown;
  state?: unknown;
  next?: unknown;
  code?: unknown;
  message?: unknown;
  broadcast_rejected?: unknown;
  admission?: unknown;
  error?: unknown;
  materializationError?: unknown;
  database?: unknown;
  peerLinks?: unknown;
  retryInMs?: unknown;
  hub?: unknown;
  setup?: unknown;
  change?: unknown;
}

export interface Fault {
  kind: 'fault';
  severity: 'critical' | 'error' | 'warn';
  code: string;
  page: string | null;
  message: unknown;
}

export interface Healthy {
  kind: 'healthy';
  source: string;
  page: string | null;
}

export interface HealthAlert {
  label: string;
  severity: 'critical' | 'warn';
  signature: string;
  counts: Record<string, number>;
  totalFaults: number;
  pages: string[];
  summary: string;
  recentSamples: unknown[];
  at: number;
}

export interface Recovery {
  label: string;
  source: string;
  page: string | null;
  durationMs: number;
  summary: string;
  at: number;
}

/** `execFile`, or what stands in for it. */
export type Execute = (file: string, args: string[], options: ExecFileOptions, done: () => void) => unknown;

/**
 * Report a page's direct links (the mesh's `app.peers.list()` of `openNativePage`) when their
 * counts change: `{ peerLinks: { direct, neighbours, groups, requested } }` (a link counts once
 * in `direct` and under each reason it is held for). A member without a link is not a fault (the
 * page's log service notarizes and relays for it), so these reports are neutral.
 */
export function peerLinkReporter(
  report: (value: { peerLinks: { direct: number; neighbours: number; groups: number; requested: number } }) => unknown,
) {
  let last = '';
  return (peers: Iterable<{ reasons?: unknown } | null> | null | undefined): void => {
    const counts = { direct: 0, neighbours: 0, groups: 0, requested: 0 };
    for (const info of peers ?? []) {
      counts.direct++;
      const reasons = Array.isArray(info?.reasons) ? info.reasons : [];
      if (reasons.includes('neighbour')) counts.neighbours++;
      if (reasons.some(reason => typeof reason === 'string' && reason.startsWith('group:'))) counts.groups++;
      if (reasons.includes('requested')) counts.requested++;
    }
    const key = JSON.stringify(counts);
    if (key === last) return;
    last = key;
    report({ peerLinks: counts });
  };
}

/** Classify a structured `runAgent` report object into a fault, recovery, or neutral event. */
export function classifyAgentReport(value: unknown): Fault | Healthy | null {
  if (!value || typeof value !== 'object') return null;
  const obj = value as AgentReport;
  const page = typeof obj.slug === 'string'
    ? obj.slug
    : (typeof obj.page === 'string' ? obj.page : null);

  if (obj.state === 'awaiting_owner_init' || obj.state === 'awaiting_initialization') {
    return null;
  }
  if (obj.state === 'agent_revoked') {
    return { kind: 'fault', severity: 'critical', code: 'agent_revoked', page, message: obj.next || 'Agent token revoked or host namespace cut over' };
  }
  if (obj.state === 'page_failed') {
    const code = typeof obj.code === 'string' ? `page_failed:${obj.code}` : 'page_failed';
    return { kind: 'fault', severity: 'critical', code, page, message: obj.message || code };
  }
  if (obj.state === 'session_ended') {
    const code = typeof obj.code === 'string' ? `session_ended:${obj.code}` : 'session_ended';
    return { kind: 'fault', severity: 'critical', code, page, message: code };
  }
  if (obj.broadcast_rejected && typeof obj.broadcast_rejected === 'object') {
    const reason = (obj.broadcast_rejected as { reason?: unknown }).reason || 'invalid';
    return { kind: 'fault', severity: 'critical', code: `broadcast_rejected:${reason}`, page: null, message: JSON.stringify(obj.broadcast_rejected) };
  }
  if (obj.state === 'rescan_failed') {
    return { kind: 'fault', severity: 'warn', code: `rescan_failed:${obj.code || 'unknown'}`, page, message: JSON.stringify(obj) };
  }
  if (obj.state === 'grants_unavailable') {
    return { kind: 'fault', severity: 'warn', code: `grants:${obj.code || 'unavailable'}`, page, message: JSON.stringify(obj) };
  }
  if (obj.admission === 'error' && /unsupported_reducer_runtime/i.test(String(obj.error ?? ''))) {
    // Retrying cannot help: this agent's kit predates the page's pinned runtime. Host rounds for
    // the page are parked (sync-scheduler PERMANENT_BACKOFF) until the agent is upgraded.
    return {
      kind: 'fault',
      severity: 'error',
      code: 'admission:unsupported_reducer_runtime',
      page,
      message: JSON.stringify({ ...obj, next: 'Upgrade this workspace (tendril workspace upgrade) and restart tendril agent run.' }),
    };
  }
  if (obj.admission === 'error') {
    return { kind: 'fault', severity: 'warn', code: `admission:${obj.error || 'error'}`, page, message: JSON.stringify(obj) };
  }
  if (typeof obj.materializationError === 'string' && obj.materializationError) {
    return { kind: 'fault', severity: 'critical', code: 'materialization_error', page, message: obj.materializationError };
  }
  if (obj.database === 'error' || obj.database === 'corrupt') {
    return { kind: 'fault', severity: 'critical', code: `database:${obj.database}`, page, message: JSON.stringify(obj) };
  }
  if (obj.peerLinks) return null;
  if (typeof obj.error === 'string' && obj.error) {
    return { kind: 'fault', severity: 'warn', code: obj.error, page, message: JSON.stringify(obj) };
  }
  const nested = obj.error as { code?: unknown; message?: unknown } | null | undefined;
  if (nested && typeof nested === 'object' && typeof nested.code === 'string') {
    return { kind: 'fault', severity: 'warn', code: nested.code, page, message: nested.message || JSON.stringify(obj) };
  }
  if (obj.hub === 'reconnecting' && Number(obj.retryInMs) >= 8000) {
    return { kind: 'fault', severity: 'warn', code: `hub:reconnecting_${obj.retryInMs}ms`, page: null, message: JSON.stringify(obj) };
  }
  const setup = obj.setup as { state?: unknown; retryInMs?: unknown } | null | undefined;
  if (setup && typeof setup === 'object') {
    if (setup.state === 'connected') return { kind: 'healthy', source: 'setup', page };
    if (setup.state === 'reconnecting' && Number(setup.retryInMs) >= 8000) {
      return { kind: 'fault', severity: 'warn', code: `setup:reconnecting_${setup.retryInMs}ms`, page, message: JSON.stringify(obj) };
    }
  }
  if (obj.state === 'running') return { kind: 'healthy', source: 'page', page };
  if (obj.change === 'materialized') return { kind: 'healthy', source: 'materialized', page };
  if (obj.hub === 'connected') return { kind: 'healthy', source: 'hub', page };
  return null;
}

function writeHealthFile(filePath: string, snapshot: object): void {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch { /* best-effort health snapshot; never crash agent run */ }
}

export interface NotifyAntigravityHealthOptions {
  title?: string;
  body?: string;
  env?: NodeJS.ProcessEnv;
  execute?: Execute;
}

export function notifyAntigravityHealth({
  title,
  body,
  env = process.env,
  execute = execFile,
}: NotifyAntigravityHealthOptions = {}): boolean {
  if (env?.TENDRILLER_NO_HEALTH_ALERTS === '1') return false;
  if (execute === execFile && (env?.NODE_TEST_CONTEXT || env?.VITEST || env?.PLAYWRIGHT_TEST)) return false;
  const conversationId = String(env?.ANTIGRAVITY_CONVERSATION_ID ?? '').trim();
  if (!UUID.test(conversationId)) return false;
  const fromEnv = String(env?.ANTIGRAVITY_AGENTAPI_EXE ?? '').trim();
  const bin = fromEnv && /(?:^|[/\\])agentapi(?:\.exe)?$/iu.test(fromEnv) ? fromEnv : 'agentapi';
  execute(
    bin,
    ['send-message', `--title=${title || 'Tendriller Agent Health Alert'}`, conversationId, body as string],
    {
      shell: false,
      timeout: 15_000,
      maxBuffer: 64 * 1024,
    },
    () => {},
  );
  return true;
}

export interface AgentHealthTrackerOptions {
  label?: string;
  workspaceRoot?: string;
  healthFilePath?: string;
  threshold?: number;
  windowMs?: number;
  cooldownMs?: number;
  minAlertIntervalMs?: number;
  healthyToRecover?: number;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  execute?: Execute;
  onAlert?: (report: HealthAlert) => unknown;
  onRecovered?: (notice: Recovery) => unknown;
}

export function createAgentHealthTracker({
  label = 'tendril agent run',
  workspaceRoot = '',
  healthFilePath = '',
  threshold = 3,
  windowMs = 60_000,
  cooldownMs = 5 * 60_000,
  minAlertIntervalMs = 60_000,
  healthyToRecover = 2,
  now = () => Date.now(),
  env = process.env,
  execute = execFile,
  onAlert,
  onRecovered,
}: AgentHealthTrackerOptions = {}) {
  const events: (Fault & { at: number })[] = [];
  const lastAlertBySignature = new Map<string, number>();
  let lastAnyAlertAt = -Infinity;
  let alerting = false;
  let alertStartedAt = 0;
  let activeAlert: { summary: string; signature: string; severity: string; at: string } | null = null;
  // Recovery is scoped to the page that faulted. A workspace/hub observation
  // is a separate scope (null), never evidence for a specific page.
  const recoveryByPage = new Map<string | null, number>();
  let stopped = false;
  let lastHealthyPersistAt = 0;

  const persist = () => {
    lastHealthyPersistAt = now();
    writeHealthFile(healthFilePath, {
      version: 1,
      state: alerting ? 'degraded' : 'healthy',
      label,
      workspace: workspaceRoot || null,
      updatedAt: new Date(now()).toISOString(),
      activeAlert,
      recentFaults: events.slice(-8).map(({ at, severity, code, page, message }) => ({
        at: new Date(at).toISOString(),
        severity,
        code,
        page,
        message: String(message).slice(0, 260),
      })),
    });
  };

  const defaultAlert = (report: HealthAlert) => {
    const body = [
      `⚠️ ${report.summary}`,
      workspaceRoot ? `Workspace: ${workspaceRoot}` : null,
      report.pages.length ? `Affected page(s): ${report.pages.join(', ')}` : null,
      report.recentSamples.length ? `Recent errors:\n${report.recentSamples.map(s => `  - ${String(s).slice(0, 220)}`).join('\n')}` : null,
      'Run `tendril status` and inspect the agent/host logs; local browser edits remain safe until sync recovers.',
    ].filter(Boolean).join('\n');
    notifyAntigravityHealth({ title: `Tendriller Alert: ${label}`, body, env, execute });
  };
  const defaultRecovered = (notice: Recovery) => {
    notifyAntigravityHealth({
      title: `Tendriller Recovered: ${label}`,
      body: `✅ ${notice.summary}`,
      env,
      execute,
    });
  };

  const emitAlert = onAlert ?? defaultAlert;
  const emitRecovered = onRecovered ?? defaultRecovered;

  const prune = (t: number) => {
    const cutoff = t - windowMs;
    while (events.length && (events[0]?.at ?? Infinity) < cutoff) events.shift();
  };

  const buildReport = (t: number, severity: 'critical' | 'warn'): HealthAlert => {
    const counts: Record<string, number> = {};
    const pages = new Set<string>();
    for (const ev of events) {
      counts[ev.code] = (counts[ev.code] ?? 0) + 1;
      if (ev.page) pages.add(ev.page);
    }
    const signature = Object.keys(counts).sort().join(',');
    const topCodes = Object.entries(counts)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([code, n]) => `${code} (×${n})`)
      .join(', ');
    return {
      label,
      severity,
      signature,
      counts,
      totalFaults: events.length,
      pages: [...pages],
      summary: severity === 'critical'
        ? `${label} hit a critical error: ${topCodes}`
        : `${label} sustained ${events.length} faults in ${Math.round(windowMs / 1000)}s: ${topCodes}`,
      recentSamples: events.slice(-5).map(e => e.message),
      at: t,
    };
  };

  function observe(value: unknown): HealthAlert | Recovery | null {
    if (stopped) return null;
    const parsed = classifyAgentReport(value);
    if (!parsed) return null;
    const t = now();

    if (parsed.kind === 'fault') {
      if (alerting) recoveryByPage.set(parsed.page, 0);
      events.push({ at: t, ...parsed });
      prune(t);
      const immediate = parsed.severity === 'critical';
      if (!immediate && events.length < threshold) { persist(); return null; }

      const report = buildReport(t, immediate ? 'critical' : 'warn');
      const lastSent = lastAlertBySignature.get(report.signature) ?? -Infinity;
      if (t - lastSent < cooldownMs || (!immediate && t - lastAnyAlertAt < (alerting ? cooldownMs : minAlertIntervalMs))) {
        activeAlert = { summary: report.summary, signature: report.signature, severity: report.severity, at: new Date(t).toISOString() };
        persist();
        return null;
      }
      lastAlertBySignature.set(report.signature, t);
      lastAnyAlertAt = t;
      if (!alerting) {
        alerting = true;
        alertStartedAt = t;
        for (const event of events) recoveryByPage.set(event.page, 0);
      }
      activeAlert = { summary: report.summary, signature: report.signature, severity: report.severity, at: new Date(t).toISOString() };
      persist();
      try { emitAlert(report); } catch {}
      return report;
    }

    if (parsed.kind === 'healthy' && !alerting) {
      if (t - lastHealthyPersistAt >= 60_000) persist();
      return null;
    }

    if (parsed.kind === 'healthy' && alerting) {
      const previous = recoveryByPage.get(parsed.page);
      if (previous === undefined) return null;
      if (previous + 1 < healthyToRecover) {
        recoveryByPage.set(parsed.page, previous + 1);
        return null;
      }
      recoveryByPage.delete(parsed.page);
      if (recoveryByPage.size) return null;
      const durationMs = Math.max(0, t - alertStartedAt);
      alerting = false;
      alertStartedAt = 0;
      activeAlert = null;
      events.length = 0;
      lastAlertBySignature.clear();
      persist();
      const notice: Recovery = {
        label,
        source: parsed.source,
        page: parsed.page,
        durationMs,
        summary: `${label} recovered (${parsed.source}${parsed.page ? ` on ${parsed.page}` : ''}) after ${Math.round(durationMs / 1000)}s.`,
        at: t,
      };
      try { emitRecovered(notice); } catch {}
      return notice;
    }
    return null;
  }

  persist();

  return Object.freeze({
    observe,
    stop() { stopped = true; },
    get alerting() { return alerting; },
  });
}

/**
 * Platform-wide health & fault alerting for `tendril agent run`.
 *
 * Observes every structured event emitted by `runAgent` (hub, grants, admission,
 * peer participation, page open/materialization, broadcasts) so agents are never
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
import { execFile } from 'node:child_process';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu;

/** Convert the noisy participation snapshot stream into meaningful log events.
 * A route notice is not an outage. A healthy link can coexist with a distinct
 * discovery/advertise fault that still blocks admissions for another device. */
export function participationReporter(report, now = () => Date.now(), { readStatus, signal, recoveryMs = 1000 } = {}) {
  const seen = new Map(), routeNotices = new Set();
  let lastPhase, lastLegacy, hadFault = false, stableTimer;
  const cancel = () => { clearTimeout(stableTimer); stableTimer = undefined; };
  signal?.addEventListener('abort', cancel, { once: true });
  return status => {
    if (signal?.aborted) return;
    const { phase: connection, routes = [] } = status;
    const at = new Date(now()).toISOString();
    if (status.faults === undefined) {
      const signature = `${connection}:${status.error ?? ''}`;
      if (lastLegacy !== signature) {
        lastLegacy = signature;
        report({ at, connection, ...(status.error ? { error: status.error } : {}) });
      }
      return;
    }
    const faults = status.faults;
    const liveStages = new Set(faults.map(item => item.stage));
    const recovered = seen.size > 0 && !faults.length;
    if (connection !== 'connected' || status.error || faults.length) cancel();
    for (const stage of seen.keys()) if (!liveStages.has(stage)) seen.delete(stage);
    if (!liveStages.has('connect') || connection === 'disconnected' || connection === 'closed') routeNotices.clear();
    let emitted = false;
    for (const fault of faults) {
      const directClosed = fault.stage === 'connect' && fault.code === 'connect:rendezvous_closed';
      // A one-off loss with another live route is not a page outage. After
      // repeated *actual* opens fail, retain a warning about the stranded dial.
      const notice = directClosed && connection === 'connected' && fault.count < 3;
      const signature = `${fault.revision}:${notice}`;
      if (seen.get(fault.stage) === signature) continue;
      seen.set(fault.stage, signature);
      if (notice) {
        const route = routes.includes('relay') ? 'relay' : routes.includes('direct') ? 'direct' : 'unknown';
        if (routeNotices.has(route)) continue;
        routeNotices.add(route);
        report({ at, connection, routeNotice: { path: 'direct', reason: 'rendezvous_closed', activeRoute: route } });
      } else {
        hadFault = true;
        report({ at, connection, transportFault: fault, ...(status.error === fault.code ? { error: fault.code } : {}) });
      }
      emitted = true;
    }
    const phaseChanged = lastPhase !== connection;
    lastPhase = connection;
    if (!emitted && (phaseChanged || recovered)) {
      report({ at, connection, ...(status.error ? { transportPending: status.error } : {}) });
    }
    if (!emitted && hadFault && connection === 'connected' && !status.error && !faults.length && readStatus && !stableTimer) {
      // The first observation comes from the transition and the tracker still
      // requires a second. Re-read the same participant after a quiet interval
      // so an idle page need not wait for unrelated hub or materialization work.
      stableTimer = setTimeout(() => {
        stableTimer = undefined;
        if (signal?.aborted) return;
        let latest;
        try { latest = readStatus(); } catch { return; }
        if (latest?.phase !== 'connected' || latest.error || latest.faults?.length !== 0) return;
        hadFault = false;
        report({ at: new Date(now()).toISOString(), connection: 'connected' });
      }, recoveryMs);
      stableTimer.unref?.();
    }
  };
}

/** Classify a structured `runAgent` report object into a fault, recovery, or neutral event. */
export function classifyAgentReport(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const page = typeof obj.slug === 'string'
    ? obj.slug
    : (typeof obj.page === 'string' ? obj.page : null);

  if (obj.hostStorage && typeof obj.hostStorage === 'object' && obj.hostStorage.state === 'trimmed') {
    const mb = n => Math.round((Number(n) || 0) / 1048576 * 10) / 10;
    return { kind: 'fault', severity: 'critical', code: 'host_history_trimmed', page,
      message: `The host's encrypted mailbox for this page reached its limit (${mb(obj.hostStorage.maxBytes)} MiB) and dropped its ${Number(obj.hostStorage.trimmed) || 0} oldest updates: new devices get older history from an administrator's checkpoint or from a peer that holds it. New updates still reach the host.` };
  }
  if (obj.hostStorage && typeof obj.hostStorage === 'object' && obj.hostStorage.state === 'unavailable') {
    const n = Number(obj.hostStorage.unavailable) || 0;
    return { kind: 'fault', severity: 'warn', code: 'host_history_unavailable', page,
      message: `The host lists ${n} older update${n === 1 ? '' : 's'} of this page it no longer serves (covered by a checkpoint): this device reads them from the checkpoint or from a peer that holds them.` };
  }
  if (obj.hostRefused && typeof obj.hostRefused === 'object' && Number(obj.hostRefused.facts) > 0) {
    const codes = Object.entries(obj.hostRefused.codes ?? {}).map(([code, n]) => `${code}: ${n}`).join(', ');
    const code = Object.keys(obj.hostRefused.codes ?? {}).sort().join('+') || 'refused';
    return { kind: 'fault', severity: 'warn', code: `host_refused:${code}`, page,
      message: `The host refused ${Number(obj.hostRefused.facts)} update${Number(obj.hostRefused.facts) === 1 ? '' : 's'} this agent holds for good (${codes}); \`auth\` means it wrote without the role. They stay local, are not offered again, and are offered again when its role changes.` };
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
    return { kind: 'fault', severity: 'critical', code: `broadcast_rejected:${obj.broadcast_rejected.reason || 'invalid'}`, page: null, message: JSON.stringify(obj.broadcast_rejected) };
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
    return { kind: 'fault', severity: 'error', code: 'admission:unsupported_reducer_runtime', page,
      message: JSON.stringify({ ...obj, next: 'Upgrade this workspace (tendril workspace upgrade) and restart tendril agent run.' }) };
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
  if (obj.routeNotice || obj.transportPending) return null;
  if (typeof obj.transportFault?.code === 'string') {
    const { code, count, firstAt, lastAt, retryInMs, cause } = obj.transportFault;
    return { kind: 'fault', severity: 'warn', code, page,
      message: JSON.stringify({ code, count, firstAt, lastAt, retryInMs, cause, connection: obj.connection }) };
  }
  if (typeof obj.error === 'string' && obj.error) {
    // participation.mjs retains the last `error` across `connecting` retries; only count actual disconnect/error transitions.
    if (obj.connection === 'connecting') return null;
    return { kind: 'fault', severity: 'warn', code: obj.error, page, message: JSON.stringify(obj) };
  }
  if (obj.error && typeof obj.error === 'object' && typeof obj.error.code === 'string') {
    return { kind: 'fault', severity: 'warn', code: obj.error.code, page, message: obj.error.message || JSON.stringify(obj) };
  }
  if (obj.hub === 'reconnecting' && Number(obj.retryInMs) >= 8000) {
    return { kind: 'fault', severity: 'warn', code: `hub:reconnecting_${obj.retryInMs}ms`, page: null, message: JSON.stringify(obj) };
  }
  if (obj.setup && typeof obj.setup === 'object') {
    if (obj.setup.state === 'connected') return { kind: 'healthy', source: 'setup', page };
    if (obj.setup.state === 'reconnecting' && Number(obj.setup.retryInMs) >= 8000) {
      return { kind: 'fault', severity: 'warn', code: `setup:reconnecting_${obj.setup.retryInMs}ms`, page, message: JSON.stringify(obj) };
    }
  }
  if (obj.connection === 'connected') return { kind: 'healthy', source: 'peer', page };
  if (obj.state === 'running') return { kind: 'healthy', source: 'page', page };
  if (obj.change === 'materialized') return { kind: 'healthy', source: 'materialized', page };
  if (obj.hub === 'connected') return { kind: 'healthy', source: 'hub', page };
  return null;
}

function writeHealthFile(filePath, snapshot) {
  if (!filePath) return;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, filePath);
  } catch { /* best-effort health snapshot; never crash agent run */ }
}

export function notifyAntigravityHealth({ title, body, env = process.env, execute = execFile } = {}) {
  if (env?.TENDRILLER_NO_HEALTH_ALERTS === '1') return false;
  if (execute === execFile && (env?.NODE_TEST_CONTEXT || env?.VITEST || env?.PLAYWRIGHT_TEST)) return false;
  const conversationId = String(env?.ANTIGRAVITY_CONVERSATION_ID ?? '').trim();
  if (!UUID.test(conversationId)) return false;
  const fromEnv = String(env?.ANTIGRAVITY_AGENTAPI_EXE ?? '').trim();
  const bin = fromEnv && /(?:^|[/\\])agentapi(?:\.exe)?$/iu.test(fromEnv) ? fromEnv : 'agentapi';
  execute(bin, ['send-message', `--title=${title || 'Tendriller Agent Health Alert'}`, conversationId, body], {
    shell: false,
    timeout: 15_000,
    maxBuffer: 64 * 1024,
  }, () => {});
  return true;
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
} = {}) {
  const events = [];
  const lastAlertBySignature = new Map();
  let lastAnyAlertAt = -Infinity;
  let alerting = false;
  let alertStartedAt = 0;
  let activeAlert = null;
  // Recovery is scoped to the page that faulted. A workspace/hub observation
  // is a separate scope (null), never evidence for a specific page.
  const recoveryByPage = new Map();
  const clientUpgrades = new Map();
  let stopped = false;

  const persist = () => {
    writeHealthFile(healthFilePath, {
      version: 1,
      state: alerting ? 'degraded' : 'healthy',
      label,
      workspace: workspaceRoot || null,
      updatedAt: new Date(now()).toISOString(),
      activeAlert,
      ...(clientUpgrades.size ? { clientUpgrades: [...clientUpgrades.values()] } : {}),
      recentFaults: events.slice(-8).map(({ at, severity, code, page, message }) => ({
        at: new Date(at).toISOString(),
        severity,
        code,
        page,
        message: String(message).slice(0, 260),
      })),
    });
  };

  const defaultAlert = (report) => {
    const body = [
      `⚠️ ${report.summary}`,
      workspaceRoot ? `Workspace: ${workspaceRoot}` : null,
      report.pages.length ? `Affected page(s): ${report.pages.join(', ')}` : null,
      report.recentSamples.length ? `Recent errors:\n${report.recentSamples.map(s => `  - ${String(s).slice(0, 220)}`).join('\n')}` : null,
      'Run `tendril status` and inspect the agent/host logs; local browser edits remain safe until sync recovers.',
    ].filter(Boolean).join('\n');
    notifyAntigravityHealth({ title: `Tendriller Alert: ${label}`, body, env, execute });
  };
  const defaultRecovered = (notice) => {
    notifyAntigravityHealth({
      title: `Tendriller Recovered: ${label}`,
      body: `✅ ${notice.summary}`,
      env,
      execute,
    });
  };

  const emitAlert = onAlert ?? defaultAlert;
  const emitRecovered = onRecovered ?? defaultRecovered;

  const prune = (t) => {
    const cutoff = t - windowMs;
    while (events.length && events[0].at < cutoff) events.shift();
  };

  const buildReport = (t, severity) => {
    const counts = {};
    const pages = new Set();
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

  function observe(value) {
    if (stopped) return null;
    if (value && typeof value === 'object' && Object.hasOwn(value, 'clientUpgradeRecommended')) {
      const page = typeof value.slug === 'string'
        ? value.slug
        : (typeof value.page === 'string' ? value.page : null);
      if (page) {
        const rec = value.clientUpgradeRecommended;
        if (rec && typeof rec === 'object' && typeof rec.current === 'string' && typeof rec.minimum === 'string') {
          const prev = clientUpgrades.get(page);
          if (!prev || prev.current !== rec.current || prev.minimum !== rec.minimum) {
            clientUpgrades.set(page, {
              page,
              current: rec.current,
              minimum: rec.minimum,
              observedAt: new Date(now()).toISOString(),
            });
            persist();
          }
        } else if (clientUpgrades.delete(page)) {
          persist();
        }
      }
    }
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
      const notice = {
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

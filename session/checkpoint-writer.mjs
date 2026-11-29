// Adaptive admin checkpoint writer (docs/design/ADMIN_CHECKPOINTS.md).
//
// After each completed host sync the participation controller calls `evaluate()`. The writer
// weighs what a cold device would pay without a fresh checkpoint (replaying and downloading the
// ops the host's newest checkpoint does not cover, times the page's cold-visit rate) against what
// writing one costs this device (export plus upload), and writes only when the benefit clearly
// wins, or when a backstop size is reached. An idle page runs no sync and so never evaluates.
//
// Storms are avoided without any coordination message: a writer whose rule fires waits a random
// delay that scales with the number of online administrators (the agent waits least, a phone
// most), and any sync reply meanwhile showing a newer host checkpoint (`snapshotOps`, pushed to
// every watcher when the host stores one) cancels the write. The host arbitrates the rest
// (strictly newer, at most one per 5 min); a refusal moves this writer's mark and is never retried.
import { perfCounters } from '@chronolog/peer-session';
import { snapshotTrustOf } from './admission.mjs';

export const CHECKPOINT_DEFAULTS = Object.freeze({
  minOps: 16,
  minIntervalMs: 300_000,
  alpha: 2,
  bwDown: 2 * 1024 * 1024,
  bwUp: 512 * 1024,
  backstopOps: 2000,
  backstopBytes: 8 * 1024 * 1024,
  backstopReplayMs: 2000,
  deviceFactor: 3,
  msPerOp: 2,
  envelopeBytes: 1024,
  maxUploadBytes: 15 * 1024 * 1024,
  dailyBudgetBytes: 64 * 1024 * 1024,
  windowMs: 10_000,
});
/** Expected cold visits per 24 h for the host's bucket (0, 1–3, 4–20, > 20). */
const VISITS = [0, 2, 10, 30];

/**
 * The write rule: `{ write, reason }`. Inputs are this device's local measurements (bytes, ms);
 * `hostOps` is -1 while the host serves no checkpoint.
 */
export function checkpointDecision({ uOps, uBytes, uMs, hostOps, coldBucket = 0, exportMs = 0, uploadBytes, sinceLastMs = Infinity, hostAgeMs = Infinity }, d = CHECKPOINT_DEFAULTS) {
  if (uOps < d.minOps) return { write: false, reason: 'floor' };
  if (sinceLastMs < d.minIntervalMs) return { write: false, reason: 'interval' };
  // The host accepts one checkpoint per page per interval, unless it is `backstopOps` ahead.
  if (hostOps >= 0 && hostAgeMs < d.minIntervalMs && uOps < d.backstopOps) return { write: false, reason: 'host_recent' };
  if (uploadBytes > d.maxUploadBytes) return { write: false, reason: 'too_large' };
  if (hostOps < 0 || uOps >= d.backstopOps || uBytes >= d.backstopBytes || uMs >= d.backstopReplayMs) return { write: true, reason: 'backstop' };
  const visits = Math.max(1, VISITS[coldBucket] ?? 0);
  const benefit = (uMs + 1000 * uBytes / d.bwDown) * visits;
  const cost = exportMs + 1000 * uploadBytes / d.bwUp;
  return benefit >= d.alpha * cost ? { write: true, reason: 'benefit' } : { write: false, reason: 'cost' };
}

/** The wait before writing: agent `U[0, W)`, desktop `U[0, W·n)`, phone `W + U[0, W·n)`. */
export function backoffDelay({ kind, admins, windowMs, random = Math.random }) {
  const n = Math.max(1, admins);
  if (kind === 'agent') return random() * windowMs;
  return (kind === 'phone' ? windowMs : 0) + random() * windowMs * n;
}

/** `agent` (native), `phone` or `desktop`, from the runtime this module runs in. */
export function detectWriterKind(nav = globalThis.navigator) {
  if (typeof process !== 'undefined' && process.versions?.node && !nav?.userAgentData) return 'agent';
  if (nav?.userAgentData && typeof nav.userAgentData.mobile === 'boolean') return nav.userAgentData.mobile ? 'phone' : 'desktop';
  return /Android|iPhone|iPad|iPod|Mobile/u.test(nav?.userAgent ?? '') ? 'phone' : 'desktop';
}

const finite = (value, fallback) => {
  const n = typeof value === 'bigint' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
};

/**
 * One writer per participation controller (one per device: the agent, or a browser's network
 * owner). `upload(bytes)` posts the bundle (`peers.uploadSnapshot`); `sync()` runs one host round
 * (its reply reaches `observe`); `onlineAdmins()` counts the administrators online besides this
 * device (from the discovery directory).
 */
export function createCheckpointWriter({
  session, upload, sync, onlineAdmins = () => 0, kind = detectWriterKind(), signal,
  now = () => Date.now(), random = Math.random, setTimer = setTimeout, clearTimer = clearTimeout,
  counters = perfCounters, defaults = CHECKPOINT_DEFAULTS, onEvent,
} = {}) {
  const d = defaults;
  let hostOps = null, hostEpoch = -1, coldBucket = 0, mark = 0, lastAttemptAt = -Infinity, hostSince = -Infinity;
  let lastBundleBytes = null, lastExportMs = 0, msPerOp = d.msPerOp, envelopeBytes = d.envelopeBytes, sampled = false;
  let perfMark = null, pending = null, evaluating = false, writing = false, closed = false;
  let budget = { day: -1, bytes: 0 }, auditing = false, auditTimer = null;
  const stats = { fired: 0, suppressed: 0, uploads: 0, accepted: 0, rejected: 0, skipped: 0 };
  const emit = (type, detail = {}) => { try { onEvent?.({ type, ...detail }); } catch {} };
  const self = () => session.identity.publicKey;
  const isPrivate = () => session.genesis?.privateLog !== false;
  const held = () => session.factIds?.(isPrivate() ? 'private' : 'public')?.size ?? 0;
  const trust = () => snapshotTrustOf(session.topic?.('$admission'));

  function eligible() {
    const mode = trust();
    if (mode === 'none') return false;
    if (mode === 'administrators' ? !session.isAdministrator?.(self()) : session.status?.canAuthor === false) return false;
    const status = session.status ?? {};
    if (status.snapshot === 'provisional' || status.snapshot === 'trusted' ||
        status.controlSnapshot === 'provisional' || status.controlSnapshot === 'trusted' || status.stuck) return false;
    const history = status.extensions?.history;
    return history === undefined || history === 'current';
  }

  /** Rolling ms per folded op from Chronolog's process-wide materialize timer. */
  function measureReplay(count) {
    const ms = finite(counters?.()?.['kernel.materialize.ms'], null);
    if (ms === null) return;
    if (perfMark && count > perfMark.count && ms >= perfMark.ms) {
      const sample = (ms - perfMark.ms) / (count - perfMark.count);
      if (sample > 0) msPerOp = Math.min(1000, Math.max(0.01, 0.7 * msPerOp + 0.3 * sample));
    }
    perfMark = { ms, count };
  }

  function cancelPending(reason) {
    if (!pending) return;
    clearTimer(pending.timer);
    pending = null;
    stats.suppressed++;
    emit('suppressed', { reason });
  }

  /** Read the checkpoint frontier from a sync reply's meta (`snapshotOps`, `coldVisits`). */
  function observe(meta) {
    if (!meta || typeof meta !== 'object') return;
    const ops = finite(meta.snapshotOps, null);
    if (ops === null) return;
    if (pending && ops > pending.hostOps) cancelPending('newer_checkpoint');
    if (hostOps !== null && ops > hostOps) { mark = Math.max(mark, ops); hostSince = now(); }
    // The host's own store time bounds the checkpoint's age on first sight (clock skew aside).
    const at = finite(meta.snapshotAt, 0);
    if (ops >= 0 && at > 0) hostSince = Math.max(hostSince, Math.min(now(), at));
    hostOps = ops;
    hostEpoch = finite(meta.snapshotEpoch, hostEpoch);
    const bucket = finite(meta.coldVisits, coldBucket);
    coldBucket = bucket >= 0 && bucket <= 3 ? bucket : 0;
  }

  async function sampleEnvelopeBytes() {
    if (sampled || typeof session.exportFacts !== 'function') return;
    sampled = true;
    try {
      const facts = await session.exportFacts();
      const list = (isPrivate() ? facts.encryptedEnvelopes : facts.publicOps) ?? [];
      const recent = list.slice(-200).map(item => item?.byteLength ?? item?.bytes?.byteLength ?? item?.raw?.byteLength ?? 0).filter(n => n > 0);
      if (recent.length) envelopeBytes = recent.reduce((a, b) => a + b, 0) / recent.length;
    } catch {}
  }

  function inputs(count) {
    const covered = Math.max(hostOps ?? 0, mark);
    const uOps = Math.max(0, count - covered);
    const uBytes = uOps * envelopeBytes;
    const uploadBytes = lastBundleBytes ?? (uBytes + count * envelopeBytes / 4);
    const exportMs = lastBundleBytes ? lastExportMs * uploadBytes / Math.max(1, lastBundleBytes) : lastExportMs;
    return { uOps, uBytes, uMs: uOps * msPerOp * d.deviceFactor, hostOps: hostOps ?? -1, coldBucket, exportMs, uploadBytes, sinceLastMs: now() - lastAttemptAt, hostAgeMs: now() - hostSince };
  }

  function windowMs() {
    const latency = lastExportMs + 1000 * (lastBundleBytes ?? 0) / d.bwUp + 1000;
    return Math.max(d.windowMs, 4 * latency);
  }

  const needsAudit = () => session.status?.snapshot === 'trusted' || session.status?.controlSnapshot === 'trusted';

  function maybeAudit() {
    if (closed || signal?.aborted || auditing || auditTimer || kind === 'phone' || !needsAudit() || typeof session.auditSnapshot !== 'function') return;
    if (!session.isAdministrator?.(self())) return;
    auditTimer = setTimer(() => {
      auditTimer = null;
      if (closed || signal?.aborted || !needsAudit()) return;
      auditing = true;
      void Promise.resolve().then(async () => {
        if (kind !== 'agent' && typeof globalThis.navigator?.getBattery === 'function' && !(await globalThis.navigator.getBattery()).charging) return;
        if (closed || signal?.aborted || !needsAudit()) return;
        emit('audit', { result: await session.auditSnapshot() });
      }).catch(() => {}).finally(() => { auditing = false; });
    }, 60_000);
    auditTimer?.unref?.();
  }

  /** Evaluate the rule (after a completed host sync). */
  async function evaluate() {
    if (closed || signal?.aborted || evaluating || writing || pending || hostOps === null) return;
    evaluating = true;
    try {
      maybeAudit();
      if (!eligible()) return;
      const count = held();
      measureReplay(count);
      let input = inputs(count);
      if (input.uOps < d.minOps || input.sinceLastMs < d.minIntervalMs || (input.hostOps >= 0 && input.hostAgeMs < d.minIntervalMs && input.uOps < d.backstopOps)) return;
      await sampleEnvelopeBytes();
      // Sampling yields. A second sync, a newer host frontier, revocation or close may
      // have happened meanwhile; do not create an untracked second backoff timer.
      if (closed || signal?.aborted || writing || pending || hostOps === null || !eligible()) return;
      const currentCount = held();
      input = inputs(currentCount);
      const decision = checkpointDecision(input, d);
      if (!decision.write) {
        if (decision.reason === 'too_large') { stats.skipped++; lastAttemptAt = now(); mark = currentCount; emit('skipped', { reason: 'too_large' }); }
        return;
      }
      stats.fired++;
      const delay = backoffDelay({ kind, admins: 1 + onlineAdmins(), windowMs: windowMs(), random });
      emit('fired', { reason: decision.reason, delay });
      const entry = { hostOps: hostOps ?? -1, timer: null };
      entry.timer = setTimer(() => { if (pending === entry) { pending = null; void write(entry); } }, delay);
      entry.timer?.unref?.();
      pending = entry;
    } finally { evaluating = false; }
  }

  async function write(entry) {
    if (closed || signal?.aborted || writing) return;
    writing = true;
    try {
      // One more round: a rival's checkpoint stored meanwhile shows up here.
      await sync?.().catch(() => {});
      if (closed || signal?.aborted) return;
      if ((hostOps ?? -1) > entry.hostOps) { stats.suppressed++; emit('suppressed', { reason: 'newer_checkpoint' }); return; }
      if (!eligible()) return;
      const count = held();
      const started = now();
      const bundle = await session.exportMaterializedSnapshot();
      if (closed || signal?.aborted || !eligible()) return;
      lastExportMs = Math.max(0, now() - started);
      // Conditional trust or a concurrent materialization can make export unavailable. No
      // upload was attempted, so a later audit must be able to publish these same held facts.
      if (!bundle?.byteLength) return;
      lastAttemptAt = now();
      mark = Math.max(mark, count);
      lastBundleBytes = bundle.byteLength;
      const day = Math.floor(now() / 86_400_000);
      if (budget.day !== day) budget = { day, bytes: 0 };
      if (bundle.byteLength > d.maxUploadBytes || budget.bytes + bundle.byteLength > d.dailyBudgetBytes) {
        stats.skipped++;
        emit('skipped', { reason: bundle.byteLength > d.maxUploadBytes ? 'too_large' : 'budget', bytes: bundle.byteLength });
        return;
      }
      budget.bytes += bundle.byteLength;
      stats.uploads++;
      const res = await upload(bundle).catch(() => null);
      if (res?.stored) {
        stats.accepted++;
        hostOps = finite(res.opCount, count);
        hostSince = now();
        emit('stored', { opCount: hostOps, bytes: bundle.byteLength });
      } else {
        stats.rejected++;
        const current = finite(res?.currentOps, null);
        if (current !== null && current > (hostOps ?? -1)) hostOps = current;
        emit('rejected', { reason: res?.reason ?? 'failed' });
      }
    } catch {} finally { writing = false; }
  }

  function close() {
    closed = true;
    if (pending) { clearTimer(pending.timer); pending = null; }
    if (auditTimer) { clearTimer(auditTimer); auditTimer = null; }
  }

  return Object.freeze({
    observe, evaluate, close,
    get stats() { return { ...stats }; },
    // Read-only diagnostics: a quiet HTTP interval can still have a scheduled write.
    // Audits replay held local facts and do not start a sync or another write.
    get pendingWork() { return { evaluating, scheduled: pending !== null, writing, auditScheduled: auditTimer !== null, auditing }; },
    get pending() { return evaluating || pending !== null || writing || auditTimer !== null || auditing; },
    get hostOps() { return hostOps; },
  });
}

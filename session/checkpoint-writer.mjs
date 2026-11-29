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
// most), and any sync reply meanwhile showing a newer host checkpoint (`snapshotOps` in the
// reply meta of every round) cancels the write. The host arbitrates the rest (strictly newer, at
// most one per 5 min); a refusal moves this writer's mark and is never retried.
//
// A checkpoint belongs to the activity that caused it: a write that becomes due within the
// post-activity tail (`tailMs` after the last completed host sync) runs at once; one due later
// runs right after the next completed sync (`evaluate()`). A page that went quiet before the delay
// ran out makes no request: the write waits for its next activity (the agent usually writes it at
// its next active round). The host does not push when it
// stores one either, so an idle page stays at zero requests.
import { perfCounters } from '@chronolog/peer-session';
import { readSnapshotBundleHeader } from '@chronolog/peer-session/kernel';
import { snapshotTrustOf } from './admission.mjs';
import { readinessOf } from './readiness.mjs';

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
  // Write once the host mailbox holds this share of its cap in envelopes no checkpoint covers:
  // past the cap it evicts, and only covered envelopes can go without loss.
  mailboxFill: 0.5,
  // The post-activity tail: a write that becomes due within this long after the last completed
  // sync still belongs to that activity and runs at once (the network qualification waits 2 s of
  // host quiet before an idle segment); later it waits for the next sync.
  tailMs: 1000,
});
/** Expected cold visits per 24 h for the host's bucket (0, 1–3, 4–20, > 20). */
const VISITS = [0, 2, 10, 30];

/**
 * The write rule: `{ write, reason }`. Inputs are this device's local measurements (bytes, ms);
 * `hostOps` is -1 while the host serves no checkpoint.
 */
export function checkpointDecision({ uOps, uBytes, uMs, hostOps, coldBucket = 0, exportMs = 0, uploadBytes, sinceLastMs = Infinity, hostAgeMs = Infinity, mailboxBytes = 0, mailboxCap = 0 }, d = CHECKPOINT_DEFAULTS) {
  if (uOps < d.minOps) return { write: false, reason: 'floor' };
  if (sinceLastMs < d.minIntervalMs) return { write: false, reason: 'interval' };
  if (uploadBytes > d.maxUploadBytes) return { write: false, reason: 'too_large' };
  // The host mailbox nears its cap with uncovered envelopes (`mailboxBytes` / `mailboxMaxBytes` in
  // the sync meta): a checkpoint makes them evictable. Overrides the host's recent-checkpoint wait.
  if (mailboxCap > 0 && mailboxBytes >= d.mailboxFill * mailboxCap) return { write: true, reason: 'mailbox' };
  // The host accepts one checkpoint per page per interval, unless it is `backstopOps` ahead.
  if (hostOps >= 0 && hostAgeMs < d.minIntervalMs && uOps < d.backstopOps) return { write: false, reason: 'host_recent' };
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
 * owner). `upload(bytes)` posts the bundle (`peers.uploadSnapshot`); `onlineAdmins()` counts the
 * administrators online besides this device (from the discovery directory). The writer runs no
 * host round of its own: every reply the caller's rounds receive reaches `observe`.
 */
export function createCheckpointWriter({
  session, upload, onlineAdmins = () => 0, kind = detectWriterKind(), signal,
  now = () => Date.now(), random = Math.random, setTimer = setTimeout, clearTimer = clearTimeout,
  counters = perfCounters, defaults = CHECKPOINT_DEFAULTS, onEvent,
} = {}) {
  const d = defaults;
  let hostOps = null, hostEpoch = -1, coldBucket = 0, mark = 0, lastAttemptAt = -Infinity, hostSince = -Infinity;
  let lastBundleBytes = null, lastExportMs = 0, msPerOp = d.msPerOp, envelopeBytes = d.envelopeBytes, sampled = false;
  let mailboxBytes = 0, mailboxCap = 0, lastSyncAt = -Infinity;
  let perfMark = null, pending = null, deferred = false, writing = false, budget = { day: -1, bytes: 0 }, audited = false, auditTimer = null;
  const stats = { fired: 0, suppressed: 0, uploads: 0, accepted: 0, rejected: 0, skipped: 0 };
  const emit = (type, detail = {}) => { try { onEvent?.({ type, ...detail }); } catch {} };
  const self = () => session.identity.publicKey;
  const isPrivate = () => session.genesis?.privateLog !== false;
  const held = () => session.factIds?.(isPrivate() ? 'private' : 'public')?.size ?? 0;
  const trust = () => snapshotTrustOf(session.topic?.('$admission'));

  // The session's readiness (`readiness.mjs`): access and settledness from Chronolog's status.
  function eligible() {
    const mode = trust();
    if (mode === 'none') return false;
    const ready = readinessOf(session).value;
    // Verify mode: any device that can author (`status.canAuthor`); administrators mode: administrators only.
    if (mode === 'administrators' ? ready.access !== 'administrator' : !ready.canAuthor) return false;
    // Only a settled revision (no provisional snapshot or control bundle, history current) whose
    // fold is idle: no held envelope still undecryptable, no op waiting on a dependency, no
    // materialization pending, failed or stuck. The bundle's coverage is its folded set, so a
    // checkpoint taken earlier would only cover less and be superseded at once.
    return ready.settled && ready.fold === 'idle';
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
    deferred = false;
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
    mailboxBytes = Math.max(0, finite(meta.mailboxBytes, 0));
    mailboxCap = Math.max(0, finite(meta.mailboxMaxBytes, 0));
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
    return { uOps, uBytes, uMs: uOps * msPerOp * d.deviceFactor, hostOps: hostOps ?? -1, coldBucket, exportMs, uploadBytes, sinceLastMs: now() - lastAttemptAt, hostAgeMs: now() - hostSince, mailboxBytes, mailboxCap };
  }

  function windowMs() {
    const latency = lastExportMs + 1000 * (lastBundleBytes ?? 0) / d.bwUp + 1000;
    return Math.max(d.windowMs, 4 * latency);
  }

  function maybeAudit() {
    if (audited || auditTimer || kind === 'phone' || session.status?.snapshot !== 'trusted' || typeof session.auditSnapshot !== 'function') return;
    if (!session.isAdministrator?.(self())) return;
    auditTimer = setTimer(() => {
      auditTimer = null;
      if (signal?.aborted || session.status?.snapshot !== 'trusted') return;
      const run = () => { audited = true; void Promise.resolve(session.auditSnapshot()).then(result => emit('audit', { result }), () => {}); };
      if (kind === 'agent' || typeof globalThis.navigator?.getBattery !== 'function') return run();
      globalThis.navigator.getBattery().then(battery => { if (battery.charging) run(); }, () => {});
    }, 60_000);
    auditTimer?.unref?.();
  }

  /** Evaluate the rule (after a completed host sync). */
  async function evaluate() {
    if (signal?.aborted || writing || hostOps === null) return;
    lastSyncAt = now();
    // A due write runs here, right after the sync that just completed, inside its activity.
    if (pending?.due) { const entry = pending; pending = null; void write(entry); return; }
    if (pending) return;
    maybeAudit();
    if (!eligible()) return;
    const count = held();
    measureReplay(count);
    let input = inputs(count);
    const mailboxFull = input.mailboxCap > 0 && input.mailboxBytes >= d.mailboxFill * input.mailboxCap;
    if (input.uOps < d.minOps || input.sinceLastMs < d.minIntervalMs || (!mailboxFull && input.hostOps >= 0 && input.hostAgeMs < d.minIntervalMs && input.uOps < d.backstopOps)) return;
    await sampleEnvelopeBytes();
    input = inputs(count);
    const decision = checkpointDecision(input, d);
    if (!decision.write) {
      if (decision.reason === 'too_large') { stats.skipped++; lastAttemptAt = now(); mark = count; emit('skipped', { reason: 'too_large' }); }
      return;
    }
    stats.fired++;
    const delay = backoffDelay({ kind, admins: 1 + onlineAdmins(), windowMs: windowMs(), random });
    emit('fired', { reason: decision.reason, delay });
    const entry = { hostOps: hostOps ?? -1, timer: null, due: false };
    // Due inside the activity's tail: write now. Later: only due, for the next completed sync.
    entry.timer = setTimer(() => {
      if (pending !== entry) return;
      if (now() - lastSyncAt <= d.tailMs) { pending = null; void write(entry); return; }
      entry.due = true; deferred = true; emit('due');
    }, delay);
    entry.timer?.unref?.();
    pending = entry;
  }

  async function write(entry) {
    if (signal?.aborted || writing) return;
    writing = true;
    try {
      deferred = false;
      // The sync that just completed (its meta reached `observe`) shows a rival's newer checkpoint.
      if ((hostOps ?? -1) > entry.hostOps) { stats.suppressed++; emit('suppressed', { reason: 'newer_checkpoint' }); return; }
      if (!eligible()) return;
      const count = held();
      const started = now();
      const bundle = await session.exportMaterializedSnapshot();
      lastExportMs = Math.max(0, now() - started);
      lastAttemptAt = now();
      mark = Math.max(mark, count);
      if (!bundle?.byteLength) return;
      lastBundleBytes = bundle.byteLength;
      // The export's coverage is exactly the folded envelopes: every held one, nothing else (no
      // held-but-unfolded or undecryptable id). Otherwise it is not uploaded.
      if (!await coversHeld(bundle)) { stats.skipped++; emit('skipped', { reason: 'coverage' }); return; }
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

  /** The bundle header's envelope ids equal the held private ids (count, then membership). */
  async function coversHeld(bundle) {
    if (!isPrivate()) return true;
    const header = await readSnapshotBundleHeader(bundle, session.logId).catch(() => null);
    const ids = header?.envelopes?.ids;
    // A bundle whose header names no envelope ids (another format) is not judged here.
    if (!Array.isArray(ids)) return true;
    const heldIds = session.factIds?.('private');
    if (!heldIds || ids.length !== heldIds.size) return false;
    return ids.every(id => heldIds.has(id));
  }

  function close() {
    if (pending) { clearTimer(pending.timer); pending = null; }
    if (auditTimer) { clearTimer(auditTimer); auditTimer = null; }
  }

  return Object.freeze({
    observe, evaluate, close,
    get stats() { return { ...stats }; },
    get pending() { return pending !== null; },
    /** A write is due and waits for the next completed sync (the page went quiet first). */
    get deferred() { return deferred; },
    get hostOps() { return hostOps; },
  });
}

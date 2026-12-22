// Application-owned Node helpers. These use only public session APIs and never
// close the native owner, change its signer, or start a host conversation.
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { hostname as osHostname } from 'node:os';

/** @param {unknown} value */
const canonical = value => JSON.stringify(value, function (_key, item) {
  return item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item;
});

/** @param {unknown} error */
const errorCode = error => /** @type {{ code?: unknown } | null | undefined} */ (error)?.code;

/** @typedef {{ pid: number, token: string, hostname?: string, bootId?: string | null, processStart?: string | null, startedAt?: string }} LockOwner */
/**
 * How a lock's owner is judged; `_lockEnv` replaces any of these in tests.
 * @typedef {object} LockEnv
 * @property {() => number} pid
 * @property {() => string} hostname
 * @property {() => Promise<string | null>} readBootId
 * @property {(pid: number) => Promise<string | null>} readProcessStart
 * @property {(pid: number) => boolean} isPidAlive
 */

async function defaultReadBootId() {
  try {
    const raw = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    return raw || null;
  } catch { return null; }
}

/**
 * Read Linux /proc/<pid>/stat field 22 (starttime in clock ticks since boot).
 * Uniquely identifies a process instance within a boot even if the OS reuses a PID.
 */
/** @param {number} pid */
async function defaultReadProcessStart(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    const raw = await readFile(`/proc/${pid}/stat`, 'utf8');
    const endComm = raw.lastIndexOf(')');
    if (endComm < 0) return null;
    // Fields after ') ' start at field 3 (state); field 22 (starttime) is index 19.
    const fields = raw.slice(endComm + 2).trim().split(/\s+/u);
    return fields[19] && /^\d+$/u.test(fields[19]) ? fields[19] : null;
  } catch { return null; }
}

/** @param {number} pid */
function defaultIsPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ESRCH') return false;
    // EPERM means the process exists under another user -> treat as alive!
    return true;
  }
}

/** @param {string} ownerPath @returns {Promise<LockOwner | null>} */
async function readOwnerWithGrace(ownerPath, graceMs = 150) {
  const deadline = Date.now() + graceMs;
  for (;;) {
    try {
      const parsed = JSON.parse(await readFile(ownerPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.token === 'string' && Number.isSafeInteger(parsed.pid)) {
        return parsed;
      }
      return null;
    } catch (error) {
      if ((errorCode(error) === 'ENOENT' || error instanceof SyntaxError) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 15));
        continue;
      }
      return null;
    }
  }
}

/** @param {LockOwner | null} owner @param {LockEnv} env */
async function classifyStaleOwner(owner, env) {
  if (!owner || typeof owner.token !== 'string' || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    return { stale: false, reason: 'owner_unreadable' };
  }
  const currentHost = env.hostname();
  if (typeof owner.hostname === 'string' && owner.hostname && owner.hostname !== currentHost) {
    return { stale: false, reason: 'different_host' };
  }
  const currentBootId = await env.readBootId();
  if (typeof owner.bootId === 'string' && owner.bootId && currentBootId && owner.bootId !== currentBootId) {
    return { stale: true, reason: 'reboot' };
  }
  const currentPid = env.pid();
  if (owner.pid === currentPid) {
    const currentStart = await env.readProcessStart(currentPid);
    if (typeof owner.processStart === 'string' && owner.processStart && currentStart && owner.processStart !== currentStart) {
      return { stale: true, reason: 'pid_reused' };
    }
    return { stale: false, reason: 'same_process_live' };
  }
  if (!env.isPidAlive(owner.pid)) {
    return { stale: true, reason: 'process_dead' };
  }
  if (typeof owner.processStart === 'string' && owner.processStart) {
    const liveStart = await env.readProcessStart(owner.pid);
    if (liveStart === null) {
      if (!env.isPidAlive(owner.pid)) return { stale: true, reason: 'process_dead' };
      return { stale: false, reason: 'process_start_unverifiable' };
    }
    if (liveStart !== owner.processStart) {
      return { stale: true, reason: 'pid_reused' };
    }
  }
  return { stale: false, reason: 'owner_live' };
}

/**
 * One private writer with atomic checkpoints and safe boot/process-identity stale-lock recovery.
 * Recovers locks left behind by a reboot, crash, or reused PID without touching the checkpoint
 * file (preserving pending/uncertain admissions for explicit reconciliation), while failing closed
 * with AGENT_CONSUMER_LOCKED whenever a live owner or unverifiable lock is present.
 * @template [T=unknown] The value kept.
 * @param {string} path
 * @param {{ scope: unknown, onRecoveredStaleLock?: (recovered: { reason: string, previousOwner: LockOwner | null, checkpointPath: string }) => void, _lockEnv?: Partial<LockEnv> }} options `scope` is JSON naming what the value belongs to; another scope's file is refused.
 * @returns {Promise<ConsumerCheckpoint<T>>}
 */
export async function openConsumerCheckpoint(path, { scope, onRecoveredStaleLock, _lockEnv } = /** @type {{ scope: unknown }} */ ({})) {
  if (typeof path !== 'string' || !path || scope === undefined) throw Error('AGENT_CONSUMER_CHECKPOINT_OPTIONS_INVALID');
  const env = {
    pid: () => process.pid,
    hostname: () => osHostname(),
    readBootId: defaultReadBootId,
    readProcessStart: defaultReadProcessStart,
    isPidAlive: defaultIsPidAlive,
    ...(_lockEnv ?? {}),
  };
  const file = resolve(path), directory = dirname(file), lock = file + '.lock';
  const token = randomUUID(), expectedScope = canonical(scope), savedScope = JSON.parse(expectedScope);
  await mkdir(directory, { recursive: true, mode: 0o700 });

  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock, { mode: 0o700 });
      break;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
      if (attempt >= 2) {
        throw Object.assign(Error('AGENT_CONSUMER_LOCKED: verify the previous worker has stopped before removing its stale .lock directory.'),
          { code: 'AGENT_CONSUMER_LOCKED', checkpointPath: file });
      }
      const existingOwner = await readOwnerWithGrace(resolve(lock, 'owner.json'));
      const verdict = await classifyStaleOwner(existingOwner, env);
      if (!verdict.stale) {
        throw Object.assign(
          Error(`AGENT_CONSUMER_LOCKED: checkpoint is held by an active or unverifiable owner (${verdict.reason}).`),
          { code: 'AGENT_CONSUMER_LOCKED', reason: verdict.reason, checkpointPath: file, ownerPid: existingOwner?.pid ?? null },
        );
      }
      // Race-free atomic takeover: only one contender can rename the stale lock directory.
      const graveyard = `${lock}.stale.${randomUUID()}`;
      try {
        await rename(lock, graveyard);
      } catch (renameErr) {
        if (errorCode(renameErr) === 'ENOENT') continue; // Another contender reclaimed it; retry mkdir once.
        throw Object.assign(
          Error('AGENT_CONSUMER_LOCKED: could not atomically reclaim stale lock directory.'),
          { code: 'AGENT_CONSUMER_LOCKED', checkpointPath: file, cause: renameErr },
        );
      }
      try {
        const movedOwner = JSON.parse(await readFile(resolve(graveyard, 'owner.json'), 'utf8'));
        // A stale verdict is only ever given for an owner that was read
        if (movedOwner.token !== existingOwner?.token) {
          // Unexpected swap: fail loudly rather than hiding a concurrent owner.
          await rename(graveyard, lock).catch(() => {});
          throw Object.assign(Error('AGENT_CONSUMER_LOCKED: lock owner changed during stale-lock recovery.'),
            { code: 'AGENT_CONSUMER_LOCKED', checkpointPath: file });
        }
      } finally {
        await rm(graveyard, { recursive: true, force: true }).catch(() => {});
      }
      try {
        onRecoveredStaleLock?.({ reason: verdict.reason, previousOwner: existingOwner, checkpointPath: file });
      } catch { /* diagnostic callback must not break recovery */ }
    }
  }

  /** @type {T | null} */
  let current = null;
  let closed = false, tail = Promise.resolve();
  try {
    const myPid = env.pid();
    const [bootId, processStart] = await Promise.all([env.readBootId(), env.readProcessStart(myPid)]);
    const ownerPayload = JSON.stringify({
      pid: myPid,
      token,
      hostname: env.hostname(),
      bootId,
      processStart,
      startedAt: new Date().toISOString(),
    });
    const ownerTmp = resolve(lock, `owner.${randomUUID()}.tmp`);
    await writeFile(ownerTmp, ownerPayload, { mode: 0o600 });
    await rename(ownerTmp, resolve(lock, 'owner.json'));
    try {
      const envelope = JSON.parse(await readFile(file, 'utf8'));
      if (envelope.version !== 1 || canonical(envelope.scope) !== expectedScope || !Object.hasOwn(envelope, 'value')) {
        throw Error('AGENT_CONSUMER_CHECKPOINT_SCOPE_MISMATCH');
      }
      current = envelope.value;
    } catch (error) { if (errorCode(error) !== 'ENOENT') throw error; }
  } catch (error) { await rm(lock, { recursive: true, force: true }); throw error; }

  return Object.freeze({
    read() { return structuredClone(current); },
    /** @param {T} value */
    save(value) {
      if (closed) return Promise.reject(Error('AGENT_CONSUMER_CHECKPOINT_CLOSED'));
      // Capture the bytes before yielding; caller mutation cannot change a pending save.
      const bytes = JSON.stringify({ version: 1, scope: savedScope, value }) + '\n';
      const next = JSON.parse(bytes).value;
      const saved = tail.then(async () => {
        const temporary = file + '.' + randomUUID() + '.tmp';
        let handle;
        try {
          handle = await open(temporary, 'wx', 0o600);
          await handle.writeFile(bytes);
          await handle.sync();
          await handle.close(); handle = undefined;
          await rename(temporary, file);
          // Persist the rename as well as file contents on supported Unix filesystems.
          const parent = await open(directory, 'r');
          try { await parent.sync(); } finally { await parent.close(); }
          current = next;
        } finally { await handle?.close(); await rm(temporary, { force: true }); }
      });
      // Preserve write ordering and make a failed write stop further writes in this run.
      tail = saved;
      void tail.catch(() => {});
      return saved;
    },
    async close() {
      if (closed) return;
      closed = true;
      try { await tail; }
      finally {
        const owner = JSON.parse(await readFile(resolve(lock, 'owner.json'), 'utf8'));
        if (owner.token !== token) throw Error('AGENT_CONSUMER_LOCK_REPLACED');
        await rm(lock, { recursive: true });
      }
    },
  });
}

const staleCursor = (/** @type {unknown} */ error) => errorCode(error) === 'EVENT_CURSOR_STALE'
  || /EVENT_CURSOR_STALE/u.test(/** @type {{ message?: string } | null | undefined} */ (error)?.message ?? '');
const stale = () => Object.assign(Error('EVENT_CURSOR_STALE: the feed changed before this cursor'), { code: 'EVENT_CURSOR_STALE' });
const FEED_BATCH = 64;

/** @typedef {import('./retained-feed.mjs').RetainedEvent} RetainedEvent */
/** @typedef {{ events: RetainedEvent[], cursor: string, hasMore: boolean }} FeedBatch */
/** A captured view of the page: what `session.readView()` answers with. @typedef {{ query: (topic: string, request: { query: string, arguments: unknown }) => unknown }} FeedView */
/** @typedef {{ call: (method: string, args: unknown[]) => unknown }} ConsumerExtensions */
/**
 * What consuming events needs of a page session.
 * @typedef {object} ConsumerSession
 * @property {AbortSignal} [signal]
 * @property {(options: { signal: AbortSignal }) => AsyncIterable<unknown>} changes
 * @property {() => Promise<FeedView & { release: () => unknown }>} readView
 */
/**
 * @template T
 * @typedef {object} ConsumerCheckpoint
 * @property {() => T | null} read A copy of the saved value.
 * @property {(value: T) => Promise<void>} save
 * @property {() => Promise<void>} close
 */

/**
 * One batch of a topic's retained feed (`tendriller/retained-feed`, the topic's `feed` query)
 * after `cursor`. A cursor is `<position>:<id of the event before it>`; when the event at that
 * place is no longer the one the cursor saw (a late operation with an earlier author time was
 * folded in before it), the read fails with `EVENT_CURSOR_STALE`.
 * @param {FeedView} view
 * @param {string} topic
 * @param {string} [cursor] From an earlier batch; absent reads from the start.
 * @returns {Promise<FeedBatch>}
 */
export async function readFeedEvents(view, topic, cursor) {
  const read = async (/** @type {number} */ from, /** @type {number} */ limit) => /** @type {{ events: RetainedEvent[], hasMore: boolean }} */ (
    await view.query(topic, { query: 'feed', arguments: { cursor: String(from), limit } }));
  if (cursor === undefined) {
    const batch = await read(0, FEED_BATCH);
    return feedBatch(batch.events, 0, '', batch.hasMore);
  }
  const place = /^(0|[1-9][0-9]{0,15}):([^\s]{0,256})$/u.exec(String(cursor));
  if (!place) throw Object.assign(Error('EVENT_CURSOR_INVALID: not a feed cursor'), { code: 'EVENT_CURSOR_INVALID' });
  const at = Number(place[1]), last = place[2];
  if (at === 0) {
    if (last !== '') throw stale();
    const batch = await read(0, FEED_BATCH);
    return feedBatch(batch.events, 0, '', batch.hasMore);
  }
  // Read the event before the cursor too: it must still be the one the cursor saw
  const batch = await read(at - 1, FEED_BATCH + 1);
  if (batch.events[0]?.id !== last) throw stale();
  return feedBatch(batch.events.slice(1), at, last, batch.hasMore);
}
/** @param {RetainedEvent[]} events @param {number} at @param {string} last @param {boolean} hasMore @returns {FeedBatch} */
function feedBatch(events, at, last, hasMore) {
  const end = events.length ? events[events.length - 1].id : last;
  return { events, cursor: `${at + events.length}:${end}`, hasMore };
}

/**
 * The topic that carries the page's conversation: the one bound with an `agentTopic` config
 * (`agentPipe`). Most pages name it `agent/message`; a project hub or a session page keeps its
 * messages in its own topic. Its events are named `agent/message` everywhere.
 * @param {{ extensions?: ConsumerExtensions | null }} session
 * @returns {Promise<string>}
 */
export async function conversationTopic(session) {
  const bound = /** @type {{ topics?: Record<string, { config?: { agentTopic?: string } }> } | null | undefined} */ (await session.extensions?.call('log.bindings', []));
  const topics = bound?.topics ?? {};
  if (Object.hasOwn(topics, 'agent/message')) return 'agent/message';
  return Object.keys(topics).find(name => topics[name]?.config?.agentTopic === name) ?? 'agent/message';
}

/**
 * Consume the events a topic's reducer retained (`tendriller/retained-feed`): `topics` names
 * that one topic (its `feed` query carries every event it emitted, whatever their event topics).
 * The saved cursor advances only after the caller durably handles an entire batch.
 * The page log orders operations by their author time, so a late operation with an earlier
 * time can land before events already read; the cursor then fails with `EVENT_CURSOR_STALE`.
 * That is not an error to skip over: the consumer reads the feed again from its start and the
 * adapter reconciles by stable request references and its own durable records (`commitBatch`
 * must be idempotent for work it already handled). The old cursor is never translated, and
 * `onCursorReset` lets the adapter retain evidence of the reset.
 * @param {ConsumerSession} session
 * @param {object} options
 * @param {readonly string[]} options.topics Exactly one.
 * @param {() => string | undefined | Promise<string | undefined>} options.loadCursor
 * @param {(batch: FeedBatch, context: { signal: AbortSignal }) => unknown} options.commitBatch
 * @param {AbortSignal} [options.signal]
 * @param {(context: { signal: AbortSignal }) => unknown} [options.onReady]
 * @param {(reset: { previousCursor: string | undefined, signal: AbortSignal }) => unknown} [options.onCursorReset]
 */
export async function consumeNativeEvents(session, {
  topics, loadCursor, commitBatch, signal, onReady, onCursorReset,
}) {
  if (!Array.isArray(topics) || topics.length !== 1 || typeof topics[0] !== 'string' || !topics[0]
    || typeof loadCursor !== 'function' || typeof commitBatch !== 'function') throw Error('AGENT_CONSUMER_OPTIONS_INVALID');
  const stopped = new AbortController();
  const lifetime = AbortSignal.any([session.signal, stopped.signal, signal].filter(value => value !== undefined));
  const [feedTopic] = topics;
  // `changes()` sends no initial notification. Subscribe before the first
  // coherent read so a change during or after it wakes the next pass.
  const iterator = session.changes({ signal: lifetime })[Symbol.asyncIterator]();
  let pending = iterator.next(), ready = false;
  pending.catch(() => {});
  try {
    let cursor = await loadCursor();
    lifetime.throwIfAborted();
    for (;;) {
      for (;;) {
        lifetime.throwIfAborted();
        const view = await session.readView();
        /** @type {FeedBatch | undefined} */
        let batch;
        let reset = false;
        try {
          lifetime.throwIfAborted();
          batch = await readFeedEvents(view, feedTopic, cursor);
        } catch (error) {
          if (cursor === undefined || !staleCursor(error)) throw error;
          reset = true;
        } finally { await view.release(); }
        if (reset || !batch) {
          const previous = cursor;
          cursor = undefined;
          await onCursorReset?.({ previousCursor: previous, signal: lifetime });
          continue;
        }
        // A handler may wait on a model or an external service. Never pin a
        // captured view across that work.
        lifetime.throwIfAborted();
        if (batch.hasMore && batch.cursor === cursor) throw Error('AGENT_CONSUMER_CURSOR_STALLED');
        if (!ready) { await onReady?.({ signal: lifetime }); ready = true; lifetime.throwIfAborted(); }
        await commitBatch(batch, { signal: lifetime });
        lifetime.throwIfAborted();
        cursor = batch.cursor;
        if (!batch.hasMore) break;
      }
      const step = await pending;
      lifetime.throwIfAborted(); // Cancellation may end the stream instead of rejecting it.
      if (step.done) throw Error('AGENT_CONSUMER_STREAM_ENDED: inspect the owner before restarting.');
      pending = iterator.next();
      pending.catch(() => {});
    }
  } finally {
    stopped.abort();
    await iterator.return?.().catch(() => {});
  }
}

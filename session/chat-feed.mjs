// Page chat over an application backend: one declared command (`agentMessage`), one declared
// feed query (`agentFeed`) re-read on every materialized change, and one content path.
// It consumes only the public application contract and imports no Chronolog code, so the
// browser runtime renders the chat without carrying application logic of its own.
//
// Sends are exactly-once by operation ID. The intent (operation ID + exact payload) is kept
// before the command is attempted, so an uncertain reply or a reload resubmits the original
// work. `operations.retry(operationId)` answers whether the signed operation is already stored
// (and re-announces it); only when it is not does the same command run again under the same ID.

import { missingReducerBindings } from './reducer-bindings.mjs';

/** @typedef {import('../contract/application.mjs').ApplicationBackend} ApplicationBackend */
/** @typedef {import('./chat-feed-types.mjs').ChatAction} ChatAction */
/** @typedef {import('./chat-feed-types.mjs').ChatUnavailableReason} ChatUnavailableReason */
/** @typedef {import('./chat-feed-types.mjs').ChatReadiness} ChatReadiness */
/** @typedef {import('./chat-feed-types.mjs').ChatFeedRef} ChatFeedRef */
/** @typedef {import('./chat-feed-types.mjs').ChatFeedEntry} ChatFeedEntry */
/** @typedef {import('./chat-feed-types.mjs').ChatRoomControl} ChatRoomControl */
/** @typedef {import('./chat-feed-types.mjs').ChatFeedSnapshot} ChatFeedSnapshot */
/** @typedef {import('./chat-feed-types.mjs').ChatPendingSend} ChatPendingSend */
/** @typedef {import('./chat-feed-types.mjs').ChatSendResult} ChatSendResult */
/** @typedef {import('./chat-feed-types.mjs').ChatFeedStorage} ChatFeedStorage */
/** @typedef {import('./chat-feed-types.mjs').ChatFeed} ChatFeed */

export const CHAT_COMMAND = 'agentMessage';
export const CHAT_RECEIPT_COMMAND = 'agentReceipt';
export const CHAT_FEED_QUERY = 'agentFeed';
/**
 * The conversation's other commands: reactions, a person's decision on an ask, a room's hush.
 * @type {readonly ['agentReaction', 'agentDecide', 'agentRoom']}
 */
export const CHAT_ACTIONS = Object.freeze(['agentReaction', 'agentDecide', 'agentRoom']);
/**
 * The topics the chat command writes and the feed reads; each needs an effective reducer binding.
 * @type {readonly ['agent/message']}
 */
export const CHAT_TOPICS = Object.freeze(['agent/message']);

/** @typedef {import('./log-primitives.mjs').Caught} Caught */
const codeOf = (/** @type {Caught} */ error) => String(error?.code ?? error?.message ?? '');
const randomId = () => (typeof crypto?.randomUUID === 'function'
  ? crypto.randomUUID()
  : `msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

/** @param {unknown} value */
function declaredNames(value) {
  if (Array.isArray(value)) return value.map(item => typeof item === 'string' ? item : String(item?.name ?? '')).filter(Boolean);
  if (value && typeof value === 'object') return Object.keys(value);
  return null;
}

/** @param {ChatFeedStorage | null} storage @param {string | null} key @returns {ChatPendingSend | null} */
function readPending(storage, key) {
  if (!storage || !key) return null;
  try {
    const raw = storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (typeof parsed?.operationId !== 'string' || !parsed.operationId || !parsed.payload || typeof parsed.payload !== 'object') return null;
    return Object.freeze({
      operationId: parsed.operationId,
      payload: parsed.payload,
      createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : Date.now(),
    });
  } catch { return null; }
}

/**
 * Bind the page chat to an application backend.
 * `storage`/`key` (e.g. `sessionStorage`) keep the one unconfirmed send across a reload.
 * @param {ApplicationBackend} backend
 * @param {{ readonly storage?: ChatFeedStorage | null, readonly key?: string | null }} [options]
 * @returns {ChatFeed}
 */
export function createChatFeed(backend, { storage = null, key = null } = {}) {
  let pending = readPending(storage, key);
  /** @type {ReturnType<ChatFeed['declared']> | null} */
  let declaredPromise = null;

  const persist = (/** @type {ChatPendingSend | null} */ next) => {
    pending = next ? Object.freeze(next) : null;
    if (!storage || !key) return;
    try {
      if (pending) storage.setItem(key, JSON.stringify(pending));
      else storage.removeItem(key);
    } catch { /* storage unavailable: the intent stays in memory for this document */ }
  };

  const declared = () => declaredPromise ??= (async () => {
    let commands = null, queries = null;
    try {
      const description = typeof backend?.describe === 'function' ? await backend.describe() : null;
      commands = declaredNames(description?.commands);
      queries = declaredNames(description?.queries);
    } catch { /* an undescribed backend is judged by its methods alone */ }
    return Object.freeze({
      send: typeof backend?.command === 'function' && (commands === null || commands.includes(CHAT_COMMAND)),
      feed: typeof backend?.query === 'function' && (queries === null || queries.includes(CHAT_FEED_QUERY)),
      // The standard pipe declares message and receipt commands; composition can target one application owner.
      standardPipe: commands !== null && commands.includes(CHAT_COMMAND) && commands.includes(CHAT_RECEIPT_COMMAND),
      actions: Object.freeze(CHAT_ACTIONS.filter(name => typeof backend?.command === 'function' && (commands === null || commands.includes(name)))),
      requiredTopics: Object.freeze([...new Set([
        backend?.definition?.commands?.[CHAT_COMMAND]?.topic,
        backend?.definition?.commands?.[CHAT_RECEIPT_COMMAND]?.topic,
        backend?.definition?.queries?.[CHAT_FEED_QUERY]?.topic,
      ].filter(topic => typeof topic === 'string'))]),
    });
  })();

  /**
   * Whether this page can take a chat message at all, judged before anyone types: the definition
   * declares the `agentMessage` command and the `agentFeed` query, and the page's log has the
   * declared state owners for the standard pipe (read fresh from a view's topics). A backend that
   * cannot show its topics is judged by its definition alone; the application session still
   * authorizes and executes commands.
   * @returns {Promise<ChatReadiness>}
   */
  async function readiness() {
    const { send, feed, standardPipe, requiredTopics } = await declared();
    if (!send) return Object.freeze({ ready: false, reason: 'command_undeclared', missing: Object.freeze([CHAT_COMMAND]) });
    if (!feed) return Object.freeze({ ready: false, reason: 'feed_undeclared', missing: Object.freeze([CHAT_FEED_QUERY]) });
    const topics = requiredTopics.length ? requiredTopics : standardPipe ? CHAT_TOPICS : [];
    const unbound = topics.length ? await missingReducerBindings(backend, topics) : [];
    return unbound.length
      ? Object.freeze({ ready: false, reason: 'topic_unbound', missing: Object.freeze(unbound) })
      : Object.freeze({ ready: true, reason: null, missing: Object.freeze([]) });
  }

  /** The stored operation for `operationId`, re-announced to peers, or null when none is stored. */
  const stored = async (/** @type {string} */ operationId) => {
    if (typeof backend?.operations?.retry !== 'function') return null;
    try { return (await backend.operations.retry(operationId)) ?? null; }
    catch { return null; }
  };

  /** @returns {Promise<ChatFeedSnapshot | null>} */
  async function read() {
    if (!(await declared()).feed) return null;
    // `declared().feed` says it has a query method
    const result = await /** @type {Required<Pick<ApplicationBackend, 'query'>>} */ (backend).query(CHAT_FEED_QUERY, null);
    const value = result && typeof result === 'object' && 'value' in result ? result.value : result;
    if (!value || typeof value !== 'object' || !Array.isArray(value.messages) || !Array.isArray(value.activity)) return null;
    return Object.freeze({
      messages: value.messages,
      activity: value.activity,
      receipts: value.receipts && typeof value.receipts === 'object' ? value.receipts : {},
      controls: value.controls && typeof value.controls === 'object' ? value.controls : {},
    });
  }

  /**
   * Re-derive the feed after every materialized change (one read in flight; a change during
   * a read schedules exactly one more). Late earlier operations simply produce a new snapshot.
   */
  function watch(/** @type {(snapshot: ChatFeedSnapshot) => void} */ listener, /** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
    let running = false, dirty = false, stopped = false;
    const refresh = async () => {
      if (stopped) return;
      if (running) { dirty = true; return; }
      running = true;
      try {
        do {
          dirty = false;
          let snapshot = null;
          try { snapshot = await read(); } catch { snapshot = null; }
          if (!stopped && snapshot) listener(snapshot);
        } while (dirty && !stopped);
      } finally { running = false; }
    };
    void refresh();
    void (async () => {
      try {
        for await (const _change of backend.changes({ ...(signal ? { signal } : {}) })) {
          if (stopped || signal?.aborted) break;
          await refresh();
        }
      } catch { /* the session closed */ }
    })();
    const stop = () => { stopped = true; };
    signal?.addEventListener('abort', stop, { once: true });
    return Object.freeze({ refresh, stop });
  }

  /** Store an attachment through the one content path; returns its id and opaque reference. */
  async function putAttachment(/** @type {Uint8Array} */ bytes, /** @type {{ mediaType?: string }} */ { mediaType } = {}) {
    if (typeof backend?.content?.put !== 'function') {
      throw Object.assign(new Error('This page session does not support attachments.'), { code: 'CHAT_CONTENT_UNSUPPORTED' });
    }
    const ref = /** @type {{ readonly id?: unknown, readonly hash?: unknown } | null | undefined} */ (await backend.content.put(bytes, { deduplicate: true, ...(mediaType ? { mediaType } : {}) }));
    const contentId = typeof ref?.id === 'string' && ref.id ? ref.id : typeof ref?.hash === 'string' ? ref.hash : null;
    if (!contentId) throw Object.assign(new Error('The stored attachment has no content id.'), { code: 'CHAT_CONTENT_INVALID' });
    return Object.freeze({ contentId, ref });
  }

  /** Read attachment bytes by reference (or content id). */
  async function getAttachment(/** @type {unknown} */ refOrId) {
    if (typeof backend?.content?.get !== 'function') return null;
    return backend.content.get(refOrId);
  }

  /**
   * Send one chat message under `operationId` (generated when omitted). Passing the retained
   * pending operation ID resubmits its exact original payload; an already stored operation is
   * confirmed instead of written twice.
   */
  async function send(/** @type {ChatPendingSend['payload']} */ payload, /** @type {{ operationId?: string }} */ { operationId } = {}) {
    if (!(await declared()).send) {
      throw Object.assign(new Error(`This page does not declare the ${CHAT_COMMAND} chat command.`), { code: 'CHAT_COMMAND_UNDECLARED' });
    }
    const id = operationId ?? randomId();
    const retained = pending?.operationId === id ? pending : null, resuming = retained !== null;
    const intent = retained ?? { operationId: id, payload, createdAt: Date.now() };
    persist(intent);
    if (resuming) {
      const existing = await stored(id);
      if (existing) { persist(null); return Object.freeze({ operationId: id, operation: existing, resumed: true }); }
    }
    try {
      const operation = await /** @type {Required<Pick<ApplicationBackend, 'command'>>} */ (backend).command(CHAT_COMMAND, intent.payload, { operationId: id });
      persist(null);
      return Object.freeze({ operationId: id, operation, resumed: false });
    } catch (error) {
      // The reply was uncertain: the operation may be stored although the call failed.
      const existing = await stored(id);
      if (existing) { persist(null); return Object.freeze({ operationId: id, operation: existing, resumed: true }); }
      throw Object.assign(error instanceof Error ? error : new Error(codeOf(/** @type {Caught} */ (error)) || 'CHAT_SEND_FAILED'), { operationId: id });
    }
  }

  /**
   * Run one of the conversation's other commands (`agentReaction`, `agentDecide`, `agentRoom`) and
   * wait for its outcome: a rejection (a decided ask, a hushed room) is an error with its code.
   */
  async function act(/** @type {ChatAction} */ name, /** @type {Readonly<Record<string, unknown>>} */ input) {
    if (!CHAT_ACTIONS.includes(name)) throw Object.assign(new Error(`${name} is not a conversation command.`), { code: 'CHAT_ACTION_UNKNOWN' });
    if (!(await declared()).actions.includes(name)) {
      throw Object.assign(new Error(`This page does not declare ${name}.`), { code: 'CHAT_COMMAND_UNDECLARED' });
    }
    const operation = await /** @type {Required<Pick<ApplicationBackend, 'command'>>} */ (backend).command(name, input, { operationId: `${name}-${randomId()}` });
    const done = typeof operation?.materialized === 'function' ? await operation.materialized() : null;
    if (done && done.outcome !== 'accepted') {
      throw Object.assign(new Error(done.rejectionCode ?? 'CHAT_ACTION_REJECTED'), { code: done.rejectionCode ?? 'CHAT_ACTION_REJECTED' });
    }
    return operation;
  }

  /** After a reload: confirm a retained send that was stored meanwhile. Returns what is still unsent. */
  async function reconcile() {
    if (!pending) return null;
    if (await stored(pending.operationId)) { persist(null); return null; }
    return pending;
  }

  return Object.freeze({
    declared,
    readiness,
    read,
    watch,
    send,
    act,
    reconcile,
    putAttachment,
    getAttachment,
    get pending() { return pending; },
    discard() { persist(null); },
  });
}

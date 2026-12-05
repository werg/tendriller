// Page chat over an application backend: one declared command (`agentMessage`), one declared
// feed query (`agentFeed`) re-read on every materialized change, and one content path.
// It consumes only the public application contract and imports no Chronolog code, so the
// browser runtime renders the chat without carrying application logic of its own.
//
// Sends are exactly-once by operation ID. The intent (operation ID + exact payload) is kept
// before the command is attempted, so an uncertain reply or a reload resubmits the original
// work. `operations.retry(operationId)` answers whether the signed operation is already stored
// (and re-announces it); only when it is not does the same command run again under the same ID.

export const CHAT_COMMAND = 'agentMessage';
export const CHAT_RECEIPT_COMMAND = 'agentReceipt';
export const CHAT_FEED_QUERY = 'agentFeed';
/** The topics the chat command writes and the feed reads; each needs an effective reducer binding. */
export const CHAT_TOPICS = Object.freeze(['agent/message', 'agent/receipt']);

const codeOf = error => String(error?.code ?? error?.message ?? '');
const randomId = () => (typeof crypto?.randomUUID === 'function'
  ? crypto.randomUUID()
  : `msg-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`);

function declaredNames(value) {
  if (Array.isArray(value)) return value.map(item => typeof item === 'string' ? item : String(item?.name ?? '')).filter(Boolean);
  if (value && typeof value === 'object') return Object.keys(value);
  return null;
}

async function readableChatBindings(backend) {
  // A local view keeps all registry reads at one revision. Portable backends may only expose topic().
  let view;
  try { view = await backend?.readView?.(); } catch { /* use the backend if there is no readable view */ }
  try {
    const reader = typeof view?.topic === 'function' ? view : backend;
    if (typeof reader?.topic !== 'function') return null;
    const publicTopics = (await reader.topic('$reducers'))?.topics;
    if (!publicTopics || typeof publicTopics !== 'object') return null;
    const bound = new Set(Object.keys(publicTopics));
    const complete = () => CHAT_TOPICS.every(topic => bound.has(topic));
    if (complete() || backend.genesis?.privateLog === false) return bound;

    // Private application bindings do not appear in the public control registry.
    // Read only the registries already available to this participant; do not request new keys.
    let inaccessible = false;
    let keys;
    try { keys = await reader.topic('$keys'); } catch { inaccessible = true; }
    for (const group of new Set(['default', ...Object.keys(keys?.groups ?? {})])) {
      try {
        const topics = (await reader.topic(`chronolog.reducers.${group}`))?.topics;
        if (topics && typeof topics === 'object') for (const topic of Object.keys(topics)) bound.add(topic);
      } catch { inaccessible = true; }
      if (complete()) return bound;
    }
    return inaccessible ? null : bound;
  } catch { return null; }
  finally {
    try { await view?.release?.(); } catch { /* an already-released view needs no further cleanup */ }
  }
}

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
 */
export function createChatFeed(backend, { storage = null, key = null } = {}) {
  let pending = readPending(storage, key);
  let declaredPromise = null;

  const persist = next => {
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
      // The standard request pipe declares both commands and writes the two chat topics.
      standardPipe: commands !== null && commands.includes(CHAT_COMMAND) && commands.includes(CHAT_RECEIPT_COMMAND),
    });
  })();

  /**
   * Whether this page can take a chat message at all, judged before anyone types: the definition
   * declares the `agentMessage` command and the `agentFeed` query, and the public or encrypted
   * application registry binds both chat topics for the standard pipe. Bindings are read fresh
   * (a publication can add them live). A backend that cannot show the bindings is judged by its
   * definition alone; the application session still authorizes and executes commands.
   */
  async function readiness() {
    const { send, feed, standardPipe } = await declared();
    if (!send) return Object.freeze({ ready: false, reason: 'command_undeclared', missing: Object.freeze([CHAT_COMMAND]) });
    if (!feed) return Object.freeze({ ready: false, reason: 'feed_undeclared', missing: Object.freeze([CHAT_FEED_QUERY]) });
    // A page that maps the chat onto its own topics (declaring only agentMessage) is judged by its definition alone.
    const bound = standardPipe ? await readableChatBindings(backend) : null;
    const unbound = bound ? CHAT_TOPICS.filter(topic => !bound.has(topic)) : [];
    return unbound.length
      ? Object.freeze({ ready: false, reason: 'topic_unbound', missing: Object.freeze(unbound) })
      : Object.freeze({ ready: true, reason: null, missing: Object.freeze([]) });
  }

  /** The stored operation for `operationId`, re-announced to peers, or null when none is stored. */
  const stored = async operationId => {
    if (typeof backend?.operations?.retry !== 'function') return null;
    try { return (await backend.operations.retry(operationId)) ?? null; }
    catch { return null; }
  };

  async function read() {
    if (!(await declared()).feed) return null;
    const result = await backend.query(CHAT_FEED_QUERY, null);
    const value = result && typeof result === 'object' && 'value' in result ? result.value : result;
    if (!value || typeof value !== 'object' || !Array.isArray(value.messages) || !Array.isArray(value.activity)) return null;
    return Object.freeze({
      messages: value.messages,
      activity: value.activity,
      receipts: value.receipts && typeof value.receipts === 'object' ? value.receipts : {},
    });
  }

  /**
   * Re-derive the feed after every materialized change (one read in flight; a change during
   * a read schedules exactly one more). Late earlier operations simply produce a new snapshot.
   */
  function watch(listener, { signal } = {}) {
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
  async function putAttachment(bytes, { mediaType } = {}) {
    if (typeof backend?.content?.put !== 'function') {
      throw Object.assign(new Error('This page session does not support attachments.'), { code: 'CHAT_CONTENT_UNSUPPORTED' });
    }
    const visibility = backend.genesis?.privateLog === false ? 'public' : 'private';
    const ref = await backend.content.put(bytes, { visibility, deduplicate: true, ...(mediaType ? { mediaType } : {}) });
    const contentId = typeof ref?.id === 'string' && ref.id ? ref.id : typeof ref?.hash === 'string' ? ref.hash : null;
    if (!contentId) throw Object.assign(new Error('The stored attachment has no content id.'), { code: 'CHAT_CONTENT_INVALID' });
    return Object.freeze({ contentId, ref });
  }

  /** Read attachment bytes by reference (or content id). */
  async function getAttachment(refOrId) {
    if (typeof backend?.content?.get !== 'function') return null;
    return backend.content.get(refOrId);
  }

  /**
   * Send one chat message under `operationId` (generated when omitted). Passing the retained
   * pending operation ID resubmits its exact original payload; an already stored operation is
   * confirmed instead of written twice.
   */
  async function send(payload, { operationId } = {}) {
    if (!(await declared()).send) {
      throw Object.assign(new Error(`This page does not declare the ${CHAT_COMMAND} chat command.`), { code: 'CHAT_COMMAND_UNDECLARED' });
    }
    const id = operationId ?? randomId();
    const resuming = pending?.operationId === id;
    const intent = resuming ? pending : { operationId: id, payload, createdAt: Date.now() };
    persist(intent);
    if (resuming) {
      const existing = await stored(id);
      if (existing) { persist(null); return Object.freeze({ operationId: id, operation: existing, resumed: true }); }
    }
    try {
      const operation = await backend.command(CHAT_COMMAND, intent.payload, { operationId: id });
      persist(null);
      return Object.freeze({ operationId: id, operation, resumed: false });
    } catch (error) {
      // The reply was uncertain: the operation may be stored although the call failed.
      const existing = await stored(id);
      if (existing) { persist(null); return Object.freeze({ operationId: id, operation: existing, resumed: true }); }
      throw Object.assign(error instanceof Error ? error : new Error(codeOf(error) || 'CHAT_SEND_FAILED'), { operationId: id });
    }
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
    reconcile,
    putAttachment,
    getAttachment,
    get pending() { return pending; },
    discard() { persist(null); },
  });
}

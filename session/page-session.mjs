// The session a page's code sees: the Worker's log application session (a `RemoteLogApplication`
// over the tab's port, or the session itself natively) with what page helpers read beside it —
// `identity.publicKey`, live signals, and a status whose `extensions.history` says whether the device has caught
// up with the page (`awaiting-admission`, `catching-up`, `current`, `unknown`).

import { pagePresence } from './presence.mjs';

/** How far this device has caught up with the page, for zero-record copy and sync badges. */
export function pageHistory(session, status = session.status) {
  if (!session.isMember()) return 'awaiting-admission';
  if (status.lastSyncAtMs !== null && status.lastSyncAtMs !== undefined) return 'current';
  return status.online ? 'catching-up' : 'unknown';
}

// A write the service could not take for want of a key (Chronolog's `syncWithHost` rejection): the
// write stays pending until a member seals this device the key
const KEY_WAIT = /^(?:MISSING_GROUP_KEY|AWAITING_GROUP_KEY|EPOCH_KEY_MISSING)\b/u;

/**
 * Whether this device lacks the current key of a group it holds. Natively the page session is the
 * log application itself, which knows; a remote session (a tab's, an attached terminal's) has only
 * the status, and answers false here.
 */
function missingGroupKey(session) {
  const log = session.session;
  const authority = log?.authority;
  if (!authority || typeof log.getGroupKey !== 'function' || typeof session.holdsGroup !== 'function') return false;
  for (const [group, g] of authority.latest().registers.groups) {
    if (g.currentEpoch > 0 && session.holdsGroup(group) && log.getGroupKey(group, g.currentEpoch)?.epoch !== g.currentEpoch) return true;
  }
  return false;
}

/** `status` with the page fields: history, key state, peers (the log service is the only one). */
export function pageStatus(session, status = session.status) {
  const member = session.isMember();
  // A member waits for a key (a passkey, the host's courier or a member online seals it) while it
  // stopped at a fact it holds no key for, while a write of its own waits for one, or while it
  // lacks the current key of a group it holds: a member that is admitted is not yet one that can
  // read and write
  const ready = member && !status.awaitingKeys && !KEY_WAIT.test(status.syncError ?? '') && !missingGroupKey(session);
  return Object.freeze({
    ...status,
    keyState: ready ? 'ready' : 'missing-keys',
    canAuthorData: status.canAuthor,
    // The page's log service is its one peer: counted while the session reaches it
    connectedPeers: status.online ? 1 : 0,
    extensions: Object.freeze({ history: pageHistory(session, status) }),
  });
}

/** Change notices as an async iterable, until `signal` aborts or the session closes. */
export function changeStream(session, { signal } = {}) {
  return {
    async *[Symbol.asyncIterator]() {
      const queue = [];
      let wake = null;
      const stop = session.onChange(change => { queue.push(change); wake?.(); });
      const end = () => wake?.();
      signal?.addEventListener('abort', end, { once: true });
      session.signal?.addEventListener('abort', end, { once: true });
      try {
        for (;;) {
          while (queue.length) yield queue.shift();
          if (signal?.aborted || session.signal?.aborted) return;
          await new Promise(resolve => { wake = resolve; });
          wake = null;
        }
      } finally {
        stop();
        signal?.removeEventListener('abort', end);
        session.signal?.removeEventListener('abort', end);
      }
    },
  };
}

/**
 * Signals for a session that has none: sends refuse with `signal_unavailable`,
 * subscriptions stay quiet until they end. A log session relays live signals through its log
 * service (`session.signals`).
 */
export function unavailableSignals(session) {
  const refused = () => Object.assign(Error('Live signals are not available on this page yet'), { name: 'SignalError', code: 'signal_unavailable' });
  return Object.freeze({
    available: false,
    delivery: 'none',
    async send() { throw refused(); },
    async join() { throw refused(); },
    subscribe({ signal } = {}) {
      return {
        async *[Symbol.asyncIterator]() {
          if (signal?.aborted || session.signal?.aborted) return;
          await new Promise(resolve => {
            signal?.addEventListener('abort', resolve, { once: true });
            session.signal?.addEventListener('abort', resolve, { once: true });
          });
        },
      };
    },
  });
}

/** An application definition's interface: its id, version, and commands and queries by name. */
export function describeDefinition(definition) {
  const list = entries => Object.keys(entries ?? {}).sort().map(name => ({
    name, description: entries[name]?.description ?? '', input: entries[name]?.input ?? {},
  }));
  return { id: definition?.id ?? null, version: definition?.version ?? null, commands: list(definition?.commands), queries: list(definition?.queries) };
}

/**
 * Wrap a log application session (or its port client) as the page's session. `applicationId`
 * is the page's configured application identity (the runtime selects the backend by it); it
 * defaults to the log's id. `definition` (the app's commands and queries) answers `describe()`.
 */
export function pageSession(session, { applicationId = session.applicationId, definition = null, extensions = session.extensions ?? null } = {}) {
  const identity = Object.freeze({ publicKey: session.publicKeyHex });
  const describe = async () => {
    if (definition === null) throw Object.assign(Error('This page has no application definition: its commands and queries are not declared'), { code: 'APPLICATION_DEFINITION_MISSING' });
    return describeDefinition(definition);
  };
  // A log's signals are scoped to the log: a received signal names the page's application
  // identity as its scope, as a page helper checks. `join(topic)` joins the topic's group (the
  // mesh links its members to each other) and resolves to its leave, natively and in a tab alike.
  const signals = session.signals ? Object.freeze({
    available: session.signals.available,
    get delivery() { return session.signals.delivery; },
    send: (topic, payload, options) => session.signals.send(topic, payload, options),
    join: async topic => session.signals.join(topic),
    subscribe: options => {
      const source = session.signals.subscribe(options);
      return { async *[Symbol.asyncIterator]() { for await (const signal of source) yield { ...signal, scope: applicationId }; } };
    },
  }) : unavailableSignals(session);
  const presence = pagePresence(session);
  const methods = new Map();
  // The page's key groups, as its owner serves them (`groups.*`): who reads a topic, and whether this device does
  const groups = extensions?.call ? Object.freeze({
    status: () => extensions.call('groups.status', []),
    visibility: target => extensions.call('groups.visibility', [typeof target === 'object' && target?.group ? { group: target.group } : target]),
  }) : undefined;
  // Verified observations between pages (session/log-observations.mjs), as the page's owner serves
  // them: packets travel as text, verdicts are this device's own
  const call = (name, args) => extensions.call(name, args);
  const observations = extensions?.call ? Object.freeze({
    exports: () => call('observations.exports', []),
    defineExport: spec => call('observations.defineExport', [spec]),
    withdrawExport: name => call('observations.withdrawExport', [name]),
    share: (name, options = {}) => call('observations.share', [name, options]),
    verify: packet => call('observations.verify', [packet]),
    receive: packet => call('observations.receive', [packet]),
    connect: connection => call('observations.connect', [connection]),
    disconnect: name => call('observations.disconnect', [name]),
    connections: () => call('observations.connections', []),
    get: name => call('observations.get', [name]),
    evidence: () => call('observations.evidence', []),
    follow: name => call('observations.follow', [name]),
    /** Hear when this device's evidence or connections change (`() => void`); returns the stop. */
    onChange: listener => extensions.subscribe?.(message => { if (message?.topic === 'observations') listener(); }) ?? (() => {}),
  }) : undefined;
  const outbox = extensions?.call ? Object.freeze({
    install: domain => call('outbox.install', [domain]),
    send: (name, target, options = {}) => call('outbox.send', [name, target, options]),
    deliveries: target => call('outbox.deliveries', [target]),
  }) : undefined;
  // A write's inspection names the page's application identity, as the session does (the log
  // reports its own id): page helpers check that a write belongs to the session they read
  const scope = inspection => (inspection && typeof inspection === 'object' ? { ...inspection, applicationId } : inspection);
  const scoped = operation => (operation && typeof operation.inspect === 'function'
    ? new Proxy(operation, { get(op, key) { const v = Reflect.get(op, key, op); return key === 'inspect' ? async () => scope(await v.call(op)) : typeof v === 'function' ? v.bind(op) : v; } })
    : operation);
  const operations = {
    get: async id => scoped(await session.operations.get(id)),
    retry: async id => scoped(await session.operations.retry(id)),
    subscribe: params => {
      const source = session.operations.subscribe(params);
      return { async *[Symbol.asyncIterator]() { for await (const inspection of source) yield scope(inspection); } };
    },
  };
  // A new listener hears the current status first: status events come only on change (the service
  // pushes notices of new facts, nothing polls), so a page attaching to a ready session would wait forever.
  const onStatus = listener => {
    let live = true;
    const stop = session.onStatus(status => { if (live) listener(pageStatus(session, status)); });
    queueMicrotask(() => { if (live) listener(pageStatus(session)); });
    return () => { live = false; stop?.(); };
  };
  return new Proxy(session, {
    get(target, property) {
      if (property === 'identity') return identity;
      if (property === 'applicationId') return applicationId;
      if (property === 'operations') return operations;
      if (property === 'signals') return signals;
      // The page's one presence: this device's state in sections, merged (session/presence.mjs)
      if (property === 'presence') return presence;
      if (property === 'extensions' && extensions) return extensions;
      if (property === 'groups' && groups) return groups;
      if (property === 'observations' && observations) return observations;
      if (property === 'outbox' && outbox) return outbox;
      if (property === 'changes') return (options = {}) => changeStream(target, options);
      if (property === 'status') return pageStatus(target);
      if (property === 'onStatus') return onStatus;
      if (property === 'describe') return describe;
      if (methods.has(property)) return methods.get(property);
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      const bound = value.bind(target);
      methods.set(property, bound);
      return bound;
    },
  });
}

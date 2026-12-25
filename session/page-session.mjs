// The session a page's code sees: the Worker's log application session (a `RemoteLogApplication`
// over the tab's port, or the session itself natively) with what page helpers read beside it —
// `identity.publicKey`, live signals, and a status whose `extensions.history` says whether the device has caught
// up with the page (`awaiting-admission`, `catching-up`, `current`, `unknown`).

import { withStops } from '../contract/page-stops.mjs';
import { pagePresence } from './presence.mjs';
import { followRefusedWrites } from './refused-writes.mjs';

/** The page's own (default) domain, on every page log (`pageLogDomains`, session/log-page.mjs). */
const PAGE_DOMAIN = 'app';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('@chronolog/peer-session/log-service').RemoteLogApplication} RemoteLogApplication */
/** @typedef {import('@chronolog/peer-session/log-service').LogApplicationStatus} LogApplicationStatus */
/** @typedef {import('@chronolog/peer-session').ApplicationDefinition} ApplicationDefinition */
/** @typedef {import('./log-observations.mjs').ObservationMethods} ObservationMethods */
/** @typedef {import('./presence.mjs').PagePresence} PagePresence */
/** @typedef {Parameters<LogApplicationSession['onChange']>[0]} ChangeListener */
/** @typedef {Parameters<ChangeListener>[0]} LogChange */
/** @typedef {LogApplicationSession | RemoteLogApplication} LogSession The page's log application session: the session itself natively, its port client in a tab. */
/**
 * Chronolog's session status with the page fields (`pageStatus`): history, key state, direct peers.
 * @typedef {LogApplicationStatus & {
 *   readonly keyState: 'ready' | 'missing-keys',
 *   readonly canAuthorData: boolean,
 *   readonly connectedPeers: number,
 *   readonly extensions: { readonly history: 'awaiting-admission' | 'current' | 'catching-up' | 'unknown' },
 * }} PageStatus
 */
/** A holder of a key group, as another holder sees it. @typedef {{ readonly publicKey: string, readonly accountId: string | null, readonly self: boolean, readonly agent: boolean, readonly owner: boolean, readonly label: string | null }} GroupHolder */
/**
 * Who reads a topic: everyone on the page, or a group's holders (named to a holder only).
 * @typedef {{ readonly target: unknown, readonly everyone: boolean, readonly public?: boolean, readonly group?: string, readonly canRead: boolean, readonly label: string | null, readonly policy?: unknown, readonly members: readonly GroupHolder[] }} GroupVisibility
 */
/**
 * The page's key groups, as its owner serves them (session/log-admission.mjs `groups.*`).
 * @typedef {object} PageGroups
 * @property {() => Promise<unknown>} status
 * @property {(target: string | { readonly group?: string } | null | undefined) => Promise<GroupVisibility>} visibility Who reads a topic or a group.
 */
/**
 * Verified observations between pages (session/log-observations.mjs), as the page's owner serves them.
 * @typedef {object} PageObservations
 * @property {() => ReturnType<ObservationMethods['observations.exports']>} exports
 * @property {ObservationMethods['observations.defineExport']} defineExport
 * @property {ObservationMethods['observations.withdrawExport']} withdrawExport
 * @property {ObservationMethods['observations.share']} share
 * @property {ObservationMethods['observations.verify']} verify
 * @property {ObservationMethods['observations.receive']} receive
 * @property {ObservationMethods['observations.connect']} connect
 * @property {ObservationMethods['observations.disconnect']} disconnect
 * @property {ObservationMethods['observations.connections']} connections
 * @property {ObservationMethods['observations.get']} get
 * @property {ObservationMethods['observations.evidence']} evidence
 * @property {ObservationMethods['observations.follow']} follow
 * @property {(listener: () => void) => () => void} onChange Hear when this device's evidence or connections change; returns the stop.
 */
/**
 * @typedef {object} PageOutbox
 * @property {ObservationMethods['outbox.install']} install
 * @property {ObservationMethods['outbox.send']} send
 * @property {ObservationMethods['outbox.deliveries']} deliveries
 */
/** @typedef {{ call(name: string, args?: readonly unknown[]): Promise<unknown>, subscribe?(listener: (message: unknown) => void): () => void }} PageExtensions The owner methods beside the session. */
/** @typedef {ReturnType<LogApplicationSession['signals']['subscribe']> extends AsyncIterable<infer T> ? T : never} LogSignal */
/**
 * A log's live signals: each received one names the page's application identity as its `scope`.
 * @typedef {object} PageSignals
 * @property {boolean} available
 * @property {'relay' | 'peers' | 'none'} delivery
 * @property {RemoteLogApplication['signals']['send']} send
 * @property {(topic: string) => Promise<() => void>} join Joins the topic's group; resolves to its leave.
 * @property {(options?: Parameters<RemoteLogApplication['signals']['subscribe']>[0]) => AsyncIterable<LogSignal & { readonly scope: string }>} subscribe
 */
/** @typedef {{ readonly id: string | null, readonly version: string | null, readonly commands: DefinitionEntry[], readonly queries: DefinitionEntry[] }} DefinitionDescription */
/** @typedef {{ readonly name: string, readonly description: string, readonly input: unknown }} DefinitionEntry */
/**
 * What a page session serves in place of, or beside, the log session's own.
 * @typedef {object} PageSessionFields
 * @property {PageStatus} status
 * @property {(listener: (status: PageStatus) => void) => () => void} onStatus Hears the current status first, then every change.
 * @property {PagePresence} presence The page's one presence (this device's state in sections): not Chronolog's own `presence`.
 * @property {string} applicationId
 * @property {{ readonly publicKey: string }} identity
 * @property {() => Promise<DefinitionDescription>} describe
 * @property {(options?: { signal?: AbortSignal }) => AsyncIterable<LogChange>} changes
 * @property {RemoteLogApplication['operations']} operations
 * @property {import('../contract/page-stops.mjs').PageStops} stopped The commands the page stands still at (contract/page-stops.mjs).
 * @property {PageSignals} signals
 * @property {RemoteLogApplication['extensions']} extensions
 * @property {PageGroups} [groups]
 * @property {PageObservations} [observations]
 * @property {PageOutbox} [outbox]
 * @property {import('./refused-writes.mjs').RefusedWrites} refusedWrites What this device wrote and the page refused, until it was told.
 */
/**
 * The page's session: log application session `S` with the page's fields.
 * @template {LogSession} [S=RemoteLogApplication]
 * @typedef {Omit<S, keyof PageSessionFields> & Readonly<PageSessionFields>} PageSession
 */

/**
 * How far this device has caught up with the page, for zero-record copy and sync badges. Before the
 * first sync, a browser that says it is offline makes it `unknown`: Chronolog's `status.online` is
 * whether the session means to sync, and it keeps trying (a host on this machine still answers).
 * @param {Pick<LogSession, 'isMember' | 'status'>} session
 * @param {Pick<LogApplicationStatus, 'lastSyncAtMs' | 'online'>} [status]
 * @returns {PageStatus['extensions']['history']}
 */
export function pageHistory(session, status = session.status) {
  if (!session.isMember()) return 'awaiting-admission';
  if (status.lastSyncAtMs !== null && status.lastSyncAtMs !== undefined) return 'current';
  return status.online && globalThis.navigator?.onLine !== false ? 'catching-up' : 'unknown';
}

/**
 * The devices this session is linked to directly (Chronolog's peer mesh, `session.peers.list()`):
 * one per device however many of its sessions (tabs) are linked. The log service is not a peer;
 * whether the session reaches it is `status.online`.
 * @param {{ readonly peers?: { list?(): readonly { readonly peer: string }[] } }} session
 */
export function directPeers(session) {
  try {
    const links = session.peers?.list?.();
    return Array.isArray(links) ? new Set(links.map(link => link?.peer).filter(peer => typeof peer === 'string')).size : 0;
  } catch { return 0; }
}

/**
 * `status` with the page fields: history, key state, direct peers.
 * @param {Pick<LogSession, 'isMember' | 'status' | 'peers'>} session
 * @param {LogApplicationStatus} [status]
 * @returns {PageStatus}
 */
export function pageStatus(session, status = session.status) {
  const member = session.isMember();
  // A member waits for a key (a passkey, the host's courier or a member online seals it) while
  // Chronolog names one it misses (`missingKeys`, so `awaitingKeys`): a fact it stopped reading at,
  // the current key of a group it holds, or the key a write of its own waits for. A member that is
  // admitted is not yet one that can read and write. A remote session's status says the same
  const ready = (member || status.canAuthor) && !status.awaitingKeys;
  return Object.freeze({
    ...status,
    keyState: ready ? 'ready' : 'missing-keys',
    canAuthorData: status.canAuthor,
    // Devices linked directly. Reaching the host is `online`; a page is reachable when either holds
    connectedPeers: directPeers(session),
    extensions: Object.freeze({ history: pageHistory(session, status) }),
  });
}

/**
 * Change notices as an async iterable, until `signal` aborts or the session closes.
 * @param {{ onChange(listener: ChangeListener): () => void, readonly signal?: AbortSignal }} session
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {AsyncIterable<LogChange>}
 */
export function changeStream(session, { signal } = {}) {
  return {
    async *[Symbol.asyncIterator]() {
      /** @type {LogChange[]} */
      const queue = [];
      let /** @type {((value?: unknown) => void) | null} */ wake = null;
      const stop = session.onChange(change => { queue.push(change); wake?.(); });
      const end = () => wake?.();
      signal?.addEventListener('abort', end, { once: true });
      session.signal?.addEventListener('abort', end, { once: true });
      try {
        for (;;) {
          for (let change; (change = queue.shift());) yield change;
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
 * @param {{ readonly signal?: AbortSignal }} session
 * @returns {PageSignals}
 */
export function unavailableSignals(session) {
  const refused = () => Object.assign(Error('Live signals are not available on this page yet'), { name: 'SignalError', code: 'signal_unavailable' });
  return Object.freeze({
    available: false,
    delivery: 'none',
    async send() { throw refused(); },
    async join() { throw refused(); },
    subscribe(/** @type {{ signal?: AbortSignal }} */ { signal } = {}) {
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

/**
 * An application definition's interface: its id, version, and commands and queries by name.
 * @param {Partial<Pick<ApplicationDefinition, 'id' | 'version' | 'commands' | 'queries'>> | null | undefined} definition
 * @returns {DefinitionDescription}
 */
export function describeDefinition(definition) {
  const list = (/** @type {Readonly<Record<string, { readonly description?: string, readonly input?: unknown }>>} */ entries = {}) => Object.keys(entries).sort().map(name => ({
    name, description: entries[name]?.description ?? '', input: entries[name]?.input ?? {},
  }));
  return { id: definition?.id ?? null, version: definition?.version ?? null, commands: list(definition?.commands), queries: list(definition?.queries) };
}

/**
 * Wrap a log application session (or its port client) as the page's session. `applicationId`
 * is the page's configured application identity (the runtime selects the backend by it); it
 * defaults to the log's id. `definition` (the app's commands and queries) answers `describe()`.
 * @template {LogSession} S
 * @param {S} log
 * @param {{ applicationId?: string, definition?: Parameters<typeof describeDefinition>[0], extensions?: PageExtensions | null, id?: string }} [options]
 * @returns {PageSession<S>}
 */
export function pageSession(log, { applicationId = log.applicationId, definition = null, extensions = /** @type {{ readonly extensions?: PageExtensions }} */ (log).extensions ?? null, id = undefined } = {}) {
  // No write of the page waits for ever behind a command it stopped at
  const session = withStops(log);
  const rawId = typeof id === 'string' && id ? id : /** @type {{ readonly id?: unknown }} */ (session).id;
  const sessionId = typeof rawId === 'string' && rawId ? rawId : null;
  const identity = Object.freeze({ publicKey: session.publicKeyHex, ...(sessionId ? { id: sessionId } : {}) });
  const describe = async () => {
    if (definition === null) throw Object.assign(Error('This page has no application definition: its commands and queries are not declared'), { code: 'APPLICATION_DEFINITION_MISSING' });
    return describeDefinition(definition);
  };
  // A log's signals are scoped to the log: a received signal names the page's application
  // identity as its scope, as a page helper checks. `join(topic)` joins the topic's group (the
  // mesh links its members to each other) and resolves to its leave, natively and in a tab alike.
  /** @type {PageSignals} */
  const signals = session.signals ? Object.freeze({
    available: session.signals.available,
    get delivery() { return session.signals.delivery; },
    send: (/** @type {string} */ topic, /** @type {unknown} */ payload, /** @type {Parameters<PageSignals['send']>[2]} */ options) => session.signals.send(topic, payload, options),
    join: async (/** @type {string} */ topic) => session.signals.join(topic),
    subscribe: (/** @type {Parameters<PageSignals['subscribe']>[0]} */ options) => {
      const source = session.signals.subscribe(options);
      return { async *[Symbol.asyncIterator]() { for await (const signal of source) yield { ...signal, scope: applicationId }; } };
    },
  }) : unavailableSignals(session);
  const presence = pagePresence(sessionId ? { presence: session.presence, id: sessionId, publicKeyHex: session.publicKeyHex, identity } : session);
  // Content put with no visibility is as open as the page's own domain. The log session alone would
  // seal it: on a public page under no key (`CONTENT_KEY_MISSING`), or under some declared group's.
  // Naming a key group seals it to that group, naming a domain follows that domain.
  const logContent = /** @type {LogApplicationSession['content']} a tab's `put` takes whole bytes only */ (session.content);
  const content = logContent && Object.freeze(Object.create(logContent, {
    put: {
      enumerable: true,
      value: (/** @type {Parameters<typeof logContent.put>[0]} */ input, /** @type {Parameters<typeof logContent.put>[1]} */ options = {}) =>
        logContent.put(input, [options.visibility, options.group, options.domain].every(named => named === undefined) ? { ...options, domain: PAGE_DOMAIN } : options),
    },
  }));
  /** @type {Map<PropertyKey, Function>} */
  const methods = new Map();
  // The page's key groups, as its owner serves them (`groups.*`): who reads a topic, and whether this device does
  /** @type {PageGroups | undefined} */
  const groups = extensions?.call ? Object.freeze({
    status: () => extensions.call('groups.status', []),
    visibility: (/** @type {Parameters<PageGroups['visibility']>[0]} */ target) => /** @type {Promise<GroupVisibility>} */ (extensions.call('groups.visibility', [typeof target === 'object' && target?.group ? { group: target.group } : target])),
  }) : undefined;
  // Verified observations between pages (session/log-observations.mjs), as the page's owner serves
  // them: packets travel as text, verdicts are this device's own
  /**
   * @template {keyof ObservationMethods} M
   * @param {M} name @param {Parameters<ObservationMethods[M]>} args
   * @returns {ReturnType<ObservationMethods[M]>}
   */
  const call = (name, args) => /** @type {ReturnType<ObservationMethods[M]>} */ (/** @type {PageExtensions} */ (extensions).call(name, args));
  /** @type {PageObservations | undefined} */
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
    onChange: listener => extensions.subscribe?.(message => { if (/** @type {{ topic?: unknown } | null} */ (message)?.topic === 'observations') listener(); }) ?? (() => {}),
  }) : undefined;
  /** @type {PageOutbox | undefined} */
  const outbox = extensions?.call ? Object.freeze({
    install: domain => call('outbox.install', [domain]),
    send: (name, target, options = {}) => call('outbox.send', [name, target, options]),
    deliveries: target => call('outbox.deliveries', [target]),
  }) : undefined;
  const { refusedWrites, noted } = followRefusedWrites(session, extensions);
  // A write's inspection names the page's application identity, as the session does (the log
  // reports its own id): page helpers check that a write belongs to the session they read
  const scope = (/** @type {import('@chronolog/peer-session').LogOperationInspection} */ inspection) => (inspection && typeof inspection === 'object' ? { ...inspection, applicationId } : inspection);
  /** @template {import('@chronolog/peer-session/log-service').RemoteLogOperation | null} O @param {O} operation @returns {O} */
  const scoped = operation => (operation && typeof operation.inspect === 'function'
    ? new Proxy(operation, { get(op, key) { const v = /** @type {unknown} */ (Reflect.get(op, key, op)); return key === 'inspect' ? async () => scope(await operation.inspect()) : typeof v === 'function' ? v.bind(op) : v; } })
    : operation);
  /** @type {PageSession['operations']} */
  const operations = {
    get: async id => noted(scoped(await session.operations.get(id))),
    retry: async id => noted(scoped(await session.operations.retry(id))),
    subscribe: params => {
      const source = session.operations.subscribe(params);
      return { async *[Symbol.asyncIterator]() { for await (const inspection of source) yield scope(inspection); } };
    },
  };
  // A new listener hears the current status first: status events come only on change (the service
  // pushes notices of new facts, nothing polls), so a page attaching to a ready session would wait forever.
  const onStatus = (/** @type {(status: PageStatus) => void} */ listener) => {
    let live = true;
    const stop = session.onStatus(status => { if (live) listener(pageStatus(session, status)); });
    // A link opening or closing changes `connectedPeers`
    let stopPeers = null;
    try { stopPeers = session.peers?.onChange?.(() => { if (live) listener(pageStatus(session)); }) ?? null; } catch { stopPeers = null; }
    queueMicrotask(() => { if (live) listener(pageStatus(session)); });
    return () => { live = false; stop?.(); stopPeers?.(); };
  };
  /** @type {ProxyHandler<S>} */
  const handler = {
    get(target, property) {
      if (property === 'id' && sessionId) return sessionId;
      if (property === 'identity') return identity;
      if (property === 'applicationId') return applicationId;
      if (property === 'operations') return operations;
      if (property === 'signals') return signals;
      // The page's one presence: this device's state in sections, merged (session/presence.mjs)
      if (property === 'presence') return presence;
      if (property === 'content') return content;
      if (property === 'extensions' && extensions) return extensions;
      if (property === 'groups' && groups) return groups;
      if (property === 'observations' && observations) return observations;
      if (property === 'outbox' && outbox) return outbox;
      if (property === 'changes') return (options = {}) => changeStream(target, options);
      if (property === 'status') return pageStatus(target);
      if (property === 'onStatus') return onStatus;
      if (property === 'describe') return describe;
      if (property === 'refusedWrites') return refusedWrites;
      if (methods.has(property)) return methods.get(property);
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      const bound = property === 'submit' || property === 'write'
        ? async (/** @type {unknown[]} */ ...args) => noted(await value.apply(target, args)) : value.bind(target);
      methods.set(property, bound);
      return bound;
    },
    // `'extensions' in session` says what reading it does
    has: (target, property) => Reflect.has(target, property) || handler.get?.(target, property, target) !== undefined,
  };
  return /** @type {PageSession<S>} */ (/** @type {unknown} */ (new Proxy(session, handler)));
}

// The session a page's code sees: the Worker's log application session (a `RemoteLogApplication`
// over the tab's port, or the session itself natively) with what page helpers read beside it —
// `identity.publicKey`, live signals, and a status whose `extensions.history` says whether the device has caught
// up with the page (`awaiting-admission`, `catching-up`, `current`, `unknown`).

import {
  defineQuery,
  type ApplicationCommand,
  type ApplicationDefinition,
  type ApplicationDescription,
  type ApplicationInput,
  type ApplicationInputSchema,
  type ApplicationQuery,
} from '@chronolog/peer-session/browser';
import type { LogOperationInspection } from '@chronolog/peer-session';
import type { LogApplicationStatus, RemoteLogApplication, RemoteLogOperation } from '@chronolog/peer-session/log-service';
import { withStops, type PageStops } from '../contract/page-stops.ts';
import { principalIdOf } from '../contract/principal.ts';
import type { LogApplicationSession } from './log-primitives.ts';
import type { PageShown } from './log-shown.ts';
import type { PageExtensionMethods, TypedPageExtensions } from './page-extensions-types.d.mts';
import { pagePresence, type PagePresence } from './presence.ts';
import { followRefusedWrites, type RefusedWrites } from './refused-writes.ts';

export type {
  LogApplicationSession,
  RemoteLogApplication,
  LogApplicationStatus,
  ApplicationDefinition,
  PagePresence,
  PageExtensionMethods,
  TypedPageExtensions,
};

/** Input type of command `K` declared on application definition `D`. */
export type CommandInputOf<
  D extends ApplicationDefinition,
  K extends keyof D['commands'] & string,
> = D['commands'][K] extends ApplicationCommand<infer Input> ? Input : unknown;

/** Input type of query `K` declared on application definition `D`. */
export type QueryInputOf<
  D extends ApplicationDefinition,
  K extends keyof D['queries'] & string,
> = D['queries'][K] extends ApplicationQuery<infer Input, unknown> ? Input : unknown;

/** Result type of query `K` declared on application definition `D`. */
export type QueryResultOf<
  D extends ApplicationDefinition,
  K extends keyof D['queries'] & string,
> = D['queries'][K] extends ApplicationQuery<unknown, infer Result> ? Result : unknown;

/**
 * Curried helper wrapping `defineQuery` so callers can specify the query's `Result` type without
 * repeating the `input` schema type parameter:
 * `typedQuery<MyResult>()({ description: '...', topic: '...', query: '...', input: ... })`.
 */
export function typedQuery<Result>(): <const S extends ApplicationInputSchema>(options: {
  readonly description: string;
  readonly input: S;
  readonly topic: string;
  readonly query: string;
}) => ApplicationQuery<ApplicationInput<S>, Result> {
  return <const S extends ApplicationInputSchema>(options: {
    readonly description: string;
    readonly input: S;
    readonly topic: string;
    readonly query: string;
  }) => defineQuery<S, Result>(options);
}

/** The page's own (default) domain, on every page log (`pageLogDomains`, session/log-page.ts). */
const PAGE_DOMAIN = 'app';

export type ChangeListener = Parameters<LogApplicationSession['onChange']>[0];
export type LogChange = Parameters<ChangeListener>[0];
/** The page's log application session: the session itself natively, its port client in a tab. */
export type LogSession = LogApplicationSession | RemoteLogApplication;

/** Chronolog's session status with the page fields (`pageStatus`): history, key state, direct peers. */
export interface PageStatus extends LogApplicationStatus {
  readonly keyState: 'ready' | 'missing-keys';
  readonly canAuthorData: boolean;
  readonly connectedPeers: number;
  readonly extensions: { readonly history: 'awaiting-admission' | 'current' | 'catching-up' | 'unknown' };
}

/** A holder of a key group, as another holder sees it. */
export interface GroupHolder {
  readonly principalId: string;
  readonly publicKey: string;
  readonly accountId: string | null;
  readonly self: boolean;
  readonly agent: boolean;
  readonly owner: boolean;
  readonly label: string | null;
}

/** Who reads a topic: everyone on the page, or a group's holders (named to a holder only). */
export interface GroupVisibility {
  readonly target: unknown;
  readonly everyone: boolean;
  readonly public?: boolean;
  readonly group?: string;
  readonly canRead: boolean;
  readonly label: string | null;
  readonly policy?: unknown;
  readonly members: readonly GroupHolder[];
}

/** The page's key groups, as its owner serves them (session/log-admission.ts `groups.*`). */
export interface PageGroups {
  status(): Promise<unknown>;
  /** Who reads a topic or a group. */
  visibility(target: string | { readonly group?: string } | null | undefined): Promise<GroupVisibility>;
}

/** The owner methods beside the session. */
export type PageExtensions = TypedPageExtensions;

/** Untyped/mock extension shape accepted by `pageSession({ extensions })` alongside `TypedPageExtensions`. */
export interface PageExtensionsInput {
  call(name: string, args?: readonly unknown[]): Promise<unknown>;
  subscribe?(listener: (message: unknown) => void): () => void;
}

export type LogSignal = ReturnType<LogApplicationSession['signals']['subscribe']> extends AsyncIterable<infer T> ? T : never;

/** A log's live signals: each received one names the page's application identity as its `scope`. */
export interface PageSignals {
  readonly available: boolean;
  readonly delivery: 'relay' | 'peers' | 'none';
  readonly send: RemoteLogApplication['signals']['send'];
  /** Joins the topic's group; resolves to its leave. */
  join(topic: string): Promise<() => void>;
  subscribe(options?: Parameters<RemoteLogApplication['signals']['subscribe']>[0]): AsyncIterable<LogSignal & { readonly scope: string }>;
}

export type DefinitionEntry = ApplicationDescription['commands'][number];
export type DefinitionDescription = ApplicationDescription;

/** What a page session serves in place of, or beside, the log session's own. */
export interface PageSessionFields {
  readonly status: PageStatus;
  /** Hears the current status first, then every change. */
  onStatus(listener: (status: PageStatus) => void): () => void;
  /** The page's one presence (this device's state in sections): not Chronolog's own `presence`. */
  readonly presence: PagePresence;
  readonly applicationId: string;
  readonly publicKeyHex: LogApplicationSession['publicKeyHex'];
  readonly identity: { readonly id: string; readonly principalId: string; readonly publicKey: string };
  describe(): Promise<DefinitionDescription>;
  changes(options?: { signal?: AbortSignal }): AsyncIterable<LogChange>;
  readonly operations: RemoteLogApplication['operations'];
  /** The commands the page stands still at (contract/page-stops.ts). */
  readonly stopped: PageStops;
  readonly signals: PageSignals;
  readonly extensions: TypedPageExtensions & Pick<RemoteLogApplication['extensions'], 'subscribe'>;
  readonly groups?: PageGroups;
  readonly show: PageShown['show'];
  readonly setSource: PageShown['setSource'];
  readonly sources: PageShown['sources'];
  /** What this device wrote and the page refused, until it was told. */
  readonly refusedWrites: RefusedWrites;
}

/** The page's session: log application session `S` with the page's fields. */
export type PageSession<S extends LogSession = RemoteLogApplication> = Omit<S, keyof PageSessionFields> & Readonly<PageSessionFields>;

export interface PageSessionOptions {
  applicationId?: string;
  definition?: Partial<Pick<ApplicationDefinition, 'id' | 'version' | 'commands' | 'queries'>> | null;
  extensions?: PageExtensions | PageExtensionsInput | null;
  id?: string;
}

/**
 * Whether this device waits to be let in. Somebody who only visits a page that anyone may read is no
 * member of it either, and waits for nobody: Chronolog says where it may not read (`status.standing`).
 */
const waitsOutside = (
  session: Pick<LogSession, 'isMember'>,
  status: Pick<LogApplicationStatus, 'standing'>,
): boolean => !session.isMember() && Boolean(status.standing);

/**
 * How far this device has caught up with the page, for zero-record copy and sync badges. Before the
 * first sync, a browser that says it is offline makes it `unknown`: Chronolog's `status.online` is
 * whether the session means to sync, and it keeps trying (a host on this machine still answers).
 */
export function pageHistory(
  session: Pick<LogSession, 'isMember' | 'status'>,
  status: Pick<LogApplicationStatus, 'lastSyncAtMs' | 'online' | 'standing'> = session.status,
): PageStatus['extensions']['history'] {
  if (waitsOutside(session, status)) return 'awaiting-admission';
  if (status.lastSyncAtMs !== null && status.lastSyncAtMs !== undefined) return 'current';
  return status.online && globalThis.navigator?.onLine !== false ? 'catching-up' : 'unknown';
}

/**
 * The devices this session is linked to directly (Chronolog's peer mesh, `session.peers.list()`):
 * one per device however many of its sessions (tabs) are linked. The log service is not a peer;
 * whether the session reaches it is `status.online`.
 */
export function directPeers(session: { readonly peers?: { list?(): readonly { readonly peer: string }[] } }): number {
  try {
    const links = session.peers?.list?.();
    return Array.isArray(links) ? new Set(links.map(link => link?.peer).filter((peer): peer is string => typeof peer === 'string')).size : 0;
  } catch { return 0; }
}

/** `status` with the page fields: history, key state, direct peers. */
export function pageStatus(
  session: Pick<LogSession, 'isMember' | 'status' | 'peers'>,
  status: LogApplicationStatus = session.status,
): PageStatus {
  const visits = !session.isMember() && !status.standing && status.lastSyncAtMs !== null && status.lastSyncAtMs !== undefined;
  // A member waits for a key (a passkey, the host's courier or a member online seals it) while
  // Chronolog names one it misses (`missingKeys`, so `awaitingKeys`): a fact it stopped reading at,
  // the current key of a group it holds, or the key a write of its own waits for. A member that is
  // admitted is not yet one that can read and write. A remote session's status says the same
  const ready = (session.isMember() || visits || status.canAuthor) && !status.awaitingKeys;
  return Object.freeze({
    ...status,
    keyState: ready ? 'ready' : 'missing-keys',
    canAuthorData: status.canAuthor,
    // Devices linked directly. Reaching the host is `online`; a page is reachable when either holds
    connectedPeers: directPeers(session),
    extensions: Object.freeze({ history: pageHistory(session, status) }),
  });
}

/** Change notices as an async iterable, until `signal` aborts or the session closes. */
export function changeStream(
  session: { onChange(listener: ChangeListener): () => void; readonly signal?: AbortSignal },
  { signal }: { signal?: AbortSignal } = {},
): AsyncIterable<LogChange> {
  return {
    async *[Symbol.asyncIterator]() {
      const queue: LogChange[] = [];
      let wake: ((value?: unknown) => void) | null = null;
      const stop = session.onChange(change => { queue.push(change); wake?.(); });
      const end = (): void => { wake?.(); };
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
 */
export function unavailableSignals(session: { readonly signal?: AbortSignal }): PageSignals {
  const refused = () => Object.assign(Error('Live signals are not available on this page yet'), { name: 'SignalError', code: 'signal_unavailable' });
  return Object.freeze({
    available: false,
    delivery: 'none',
    async send() { throw refused(); },
    async join() { throw refused(); },
    subscribe({ signal }: { signal?: AbortSignal } = {}) {
      return {
        async *[Symbol.asyncIterator]() {
          if (signal?.aborted || session.signal?.aborted) return;
          await new Promise<void>(resolve => {
            signal?.addEventListener('abort', () => resolve(), { once: true });
            session.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        },
      };
    },
  });
}

/** An application definition's interface: its id, version, and commands and queries by name. */
export function describeDefinition(
  definition: Partial<Pick<ApplicationDefinition, 'id' | 'version' | 'commands' | 'queries'>> | null | undefined,
): DefinitionDescription {
  const list = (entries: Readonly<Record<string, { readonly description?: string; readonly input?: ApplicationInputSchema }>> = {}): DefinitionEntry[] =>
    Object.keys(entries).sort().map(name => ({
      name,
      description: entries[name]?.description ?? '',
      input: entries[name]?.input ?? true,
    }));
  return {
    id: definition?.id ?? '',
    version: definition?.version ?? '',
    commands: list(definition?.commands),
    queries: list(definition?.queries),
  };
}

/**
 * Wrap a log application session (or its port client) as the page's session. `applicationId`
 * is the page's configured application identity (the runtime selects the backend by it); it
 * defaults to the log's id. `definition` (the app's commands and queries) answers `describe()`.
 */
export function pageSession<S extends LogSession>(
  log: S,
  {
    applicationId = log.applicationId,
    definition = null,
    extensions = (log as { readonly extensions?: PageExtensions | PageExtensionsInput }).extensions ?? null,
    id = undefined,
  }: PageSessionOptions = {},
): PageSession<S> {
  const typedExtensions = (extensions ?? null) as PageExtensions | null;
  // No write of the page waits for ever behind a command it stopped at
  const session = withStops(log);
  const rawId = typeof id === 'string' && id ? id : (session as { readonly id?: unknown }).id;
  const sessionId = typeof rawId === 'string' && rawId ? rawId : null;
  const principalId = sessionId ?? principalIdOf(session.publicKeyHex) ?? session.publicKeyHex;
  const identity = Object.freeze({ id: principalId, principalId, publicKey: session.publicKeyHex });
  const describe = async (): Promise<DefinitionDescription> => {
    if (definition === null) throw Object.assign(Error('This page has no application definition: its commands and queries are not declared'), { code: 'APPLICATION_DEFINITION_MISSING' });
    return describeDefinition(definition);
  };
  // A log's signals are scoped to the log: a received signal names the page's application
  // identity as its scope, as a page helper checks. `join(topic)` joins the topic's group (the
  // mesh links its members to each other) and resolves to its leave, natively and in a tab alike.
  const signals: PageSignals = session.signals ? Object.freeze({
    available: session.signals.available,
    get delivery() { return session.signals.delivery; },
    send: (topic: string, payload: unknown, options?: Parameters<PageSignals['send']>[2]) => session.signals.send(topic, payload, options),
    join: async (topic: string) => session.signals.join(topic),
    subscribe: (options?: Parameters<PageSignals['subscribe']>[0]) => {
      const source = session.signals.subscribe(options);
      return { async *[Symbol.asyncIterator]() { for await (const signal of source) yield { ...signal, scope: applicationId }; } };
    },
  }) : unavailableSignals(session);
  const presence = pagePresence(sessionId ? { presence: session.presence, id: sessionId, publicKeyHex: session.publicKeyHex, identity } : session);
  // Content put with no visibility is as open as the page's own domain. The log session alone would
  // seal it: on a public page under no key (`CONTENT_KEY_MISSING`), or under some declared group's.
  // Naming a key group seals it to that group, naming a domain follows that domain.
  const logContent = session.content as LogApplicationSession['content'];
  const content = logContent && Object.freeze(Object.create(logContent, {
    put: {
      enumerable: true,
      value: (input: Parameters<typeof logContent.put>[0], options: Parameters<typeof logContent.put>[1] = {}) =>
        logContent.put(input, [options.visibility, options.group, options.domain].every(named => named === undefined) ? { ...options, domain: PAGE_DOMAIN } : options),
    },
  }));
  const methods = new Map<PropertyKey, (...args: unknown[]) => unknown>();
  // The page's key groups, as its owner serves them (`groups.*`): who reads a topic, and whether this device does
  const groups: PageGroups | undefined = typedExtensions?.call ? Object.freeze({
    status: () => typedExtensions.call('groups.status', []),
    visibility: (target: Parameters<PageGroups['visibility']>[0]) =>
      typedExtensions.call('groups.visibility', [typeof target === 'object' && target?.group ? { group: target.group } : target]) as Promise<GroupVisibility>,
  }) : undefined;
  // Rows for another page to check, and the logs this page goes by, as its owner serves them (session/log-shown.ts)
  const shown: Partial<PageShown> = typedExtensions?.call ? {
    show: (...args) => typedExtensions.call('shown.show', args),
    setSource: (...args) => typedExtensions.call('shown.setSource', args),
    sources: () => typedExtensions.call('shown.sources', []),
  } : {};
  const { refusedWrites, noted } = followRefusedWrites(session, typedExtensions);
  // A write's inspection names the page's application identity, as the session does (the log
  // reports its own id): page helpers check that a write belongs to the session they read
  const scope = (inspection: LogOperationInspection): LogOperationInspection =>
    (inspection && typeof inspection === 'object' ? { ...inspection, applicationId } : inspection);
  const scoped = <O extends RemoteLogOperation | null>(operation: O): O => (operation && typeof operation.inspect === 'function'
    ? new Proxy(operation, {
      get(op, key) {
        const v: unknown = Reflect.get(op, key, op);
        return key === 'inspect' ? async () => scope(await operation.inspect()) : typeof v === 'function' ? v.bind(op) : v;
      },
    })
    : operation);
  const operations: PageSession['operations'] = {
    get: async id => noted(scoped(await session.operations.get(id))),
    retry: async id => noted(scoped(await session.operations.retry(id))),
    subscribe: params => {
      const source = session.operations.subscribe(params);
      return { async *[Symbol.asyncIterator]() { for await (const inspection of source) yield scope(inspection); } };
    },
  };
  // A new listener hears the current status first: status events come only on change (the service
  // pushes notices of new facts, nothing polls), so a page attaching to a ready session would wait forever.
  const onStatus = (listener: (status: PageStatus) => void): () => void => {
    let live = true;
    const stop = session.onStatus(status => { if (live) listener(pageStatus(session, status)); });
    // A link opening or closing changes `connectedPeers`
    let stopPeers: (() => void) | null = null;
    try { stopPeers = session.peers?.onChange?.(() => { if (live) listener(pageStatus(session)); }) ?? null; } catch { stopPeers = null; }
    queueMicrotask(() => { if (live) listener(pageStatus(session)); });
    return () => { live = false; stop?.(); stopPeers?.(); };
  };
  const handler: ProxyHandler<typeof session> = {
    get(target, property) {
      if (property === 'id' && sessionId) return sessionId;
      if (property === 'identity') return identity;
      if (property === 'applicationId') return applicationId;
      if (property === 'operations') return operations;
      if (property === 'signals') return signals;
      // The page's one presence: this device's state in sections, merged (session/presence.ts)
      if (property === 'presence') return presence;
      if (property === 'content') return content;
      if (property === 'extensions' && typedExtensions) return typedExtensions;
      if (property === 'groups' && groups) return groups;
      if (typeof property === 'string' && Object.hasOwn(shown, property)) return shown[property as keyof PageShown];
      if (property === 'changes') return (options: { signal?: AbortSignal } = {}) => changeStream(target, options);
      if (property === 'status') return pageStatus(target);
      if (property === 'onStatus') return onStatus;
      if (property === 'describe') return describe;
      if (property === 'refusedWrites') return refusedWrites;
      if (methods.has(property)) return methods.get(property);
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      const bound: (...args: unknown[]) => unknown = property === 'submit' || property === 'write'
        ? async (...args: unknown[]) => noted(await value.apply(target, args))
        : value.bind(target);
      methods.set(property, bound);
      return bound;
    },
    // `'extensions' in session` says what reading it does
    has: (target, property) => Reflect.has(target, property) || handler.get?.(target, property, target) !== undefined,
  };
  return new Proxy(session, handler) as unknown as PageSession<S>;
}

import type { Caught as BaseCaught } from './index-types.d.mts';
// Request-driven portable adapter. The embedding host supplies authorization and
// a cross-isolate storage-owner lock; an isolate-local promise queue is not one.
export type {
  ServerlessBytes,
  ServerlessStorageWriteOptions,
  ServerlessStorageEntry,
  ServerlessStorageCondition,
  ServerlessStorageMutation,
  TransactionalStorageBackend,
  TransactionalBytesStore,
  ServerlessOwnerLock,
  ServerlessOperationFact,
  ServerlessSessionInspection,
  ServerlessOperationHandle,
  ServerlessOperationFacts,
  ServerlessSubmission,
  ServerlessCommandResult,
  ServerlessOwnedSession,
  ServerlessHostAdapterOptions,
  ServerlessHostAdapter,
} from './serverless-types.d.mts';
import type {
  ServerlessCommandResult,
  ServerlessHostAdapter,
  ServerlessHostAdapterOptions,
  ServerlessOperationFact,
  ServerlessOperationFacts,
  ServerlessOperationHandle,
  ServerlessOwnedSession,
  ServerlessSessionInspection,
  ServerlessStorageCondition,
  ServerlessStorageEntry,
  ServerlessStorageWriteOptions,
  TransactionalBytesStore,
  TransactionalStorageBackend,
} from './serverless-types.d.mts';

/** A coded error: `status` answers the HTTP request. */
interface CodedError extends Error {
  code?: string;
  status?: number;
  cleanupErrors?: readonly { readonly code: string; readonly message: string }[];
  inspection?: ServerlessSessionInspection;
}

/** What a caught value may carry. */
type Caught = (NonNullable<BaseCaught> & Partial<CodedError>) | null | undefined;

/** One command of a request, after `commandInput`. */
interface CommandInput {
  readonly command: string;
  readonly input: unknown;
  readonly operationId: string;
  readonly wait?: ServerlessOperationFact;
}

interface BoundaryScope {
  signal: AbortSignal;
  abort(reason?: unknown): void;
  dispose(): void;
}

const fail = (code: string, message: string, status = 500): CodedError => Object.assign(new Error(message), { code, status });
const errorInfo = (cause: unknown) => {
  const error = cause as Caught;
  return { code: error?.code ?? 'serverless_error', message: error?.message ?? 'Serverless execution failed.' };
};
const bounded = (limit: number | undefined, fallback: number, maximum: number): number => {
  const value = limit ?? fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) throw fail('SERVERLESS_LIMIT_INVALID', 'Invalid request limit.');
  return value;
};

function boundary(parent: AbortSignal | undefined, timeoutMs: number): BoundaryScope {
  const controller = new AbortController();
  const abort = () => controller.abort(parent?.reason);
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => controller.abort(fail('serverless_deadline', 'Request deadline expired; inspect original operation IDs.', 504)), timeoutMs);
  return {
    signal: controller.signal,
    abort: (reason?: unknown) => controller.abort(reason),
    dispose() { clearTimeout(timer); parent?.removeEventListener('abort', abort); },
  };
}

function until<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(
      value => { signal.removeEventListener('abort', abort); resolve(value); },
      error => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

const bytes = (value: unknown): Uint8Array => {
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (!(value instanceof Uint8Array)) throw fail('SERVERLESS_STORAGE_INVALID', 'Storage values must be byte arrays.');
  return Uint8Array.from(value);
};

const storageKey = (value: unknown): string => {
  if (typeof value !== 'string') throw fail('SERVERLESS_STORAGE_INVALID', 'Storage keys must be strings.');
  return value;
};

const storageOptions = (options: unknown): ServerlessStorageWriteOptions | undefined => {
  if (options === undefined) return undefined;
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw fail('SERVERLESS_STORAGE_INVALID', 'Invalid storage write options.');
  }
  const value = options as ServerlessStorageWriteOptions;
  if (Object.keys(value).some(key => key !== 'durability') ||
      (value.durability !== undefined && !['strict', 'relaxed'].includes(value.durability))) {
    throw fail('SERVERLESS_STORAGE_INVALID', 'Invalid storage write options.');
  }
  return value.durability === undefined ? {} : { durability: value.durability };
};

const storageKeys = (value: unknown): string[] => {
  if (!Array.isArray(value)) throw fail('SERVERLESS_STORAGE_INVALID', 'Storage keys must be an array.');
  return value.map(storageKey);
};

const storageEntries = (value: unknown): ServerlessStorageEntry[] => {
  if (!Array.isArray(value)) throw fail('SERVERLESS_STORAGE_INVALID', 'Storage entries must be an array.');
  return value.map((entry: { key?: unknown; value?: unknown } | null | undefined) => ({
    key: storageKey(entry?.key),
    value: bytes(entry?.value),
  }));
};

// Capture at invocation, before an owner lock or backend transaction can queue the write.
function storageArguments(name: string, args: readonly unknown[]): unknown[] {
  if (name === 'get') return [storageKey(args[0])];
  if (name === 'put') return [storageKey(args[0]), bytes(args[1]), storageOptions(args[2])];
  if (name === 'delete') return [storageKey(args[0]), storageOptions(args[1])];
  if (name === 'getMany') return [storageKeys(args[0])];
  if (name === 'deleteMany') return [storageKeys(args[0]), storageOptions(args[1])];
  if (name === 'putMany') return [storageEntries(args[0]), storageOptions(args[1])];
  if (name === 'compareAndSwap') return [storageKey(args[0]), args[1] === null ? null : bytes(args[1]), bytes(args[2]), storageOptions(args[3])];
  if (name === 'conditionalBatch') {
    const [guard, changes, options] = args;
    const condition = guard as Partial<ServerlessStorageCondition> | null | undefined;
    if (!Array.isArray(changes)) throw fail('SERVERLESS_STORAGE_INVALID', 'Conditional mutations must be an array.');
    if (changes.length > 128) throw fail('BYTES_STORE_BATCH_LIMIT', 'Conditional batches support at most 128 mutations.');
    const captured = changes.map((change: { key?: unknown; value?: unknown } | null | undefined) => ({
      key: storageKey(change?.key),
      value: change?.value === null ? null : bytes(change?.value),
    }));
    if (new Set(captured.map(change => change.key)).size !== captured.length) {
      throw fail('BYTES_STORE_DUPLICATE_KEY', 'Conditional batch mutation keys must be unique.');
    }
    return [
      { key: storageKey(condition?.key), expected: condition?.expected === null ? null : bytes(condition?.expected) },
      captured,
      storageOptions(options),
    ];
  }
  return name === 'keys' ? [storageKey(args[0] === undefined ? '' : args[0])] : [];
}

const comparison = async (promise: Promise<boolean>): Promise<boolean> => {
  const result = await promise;
  if (typeof result !== 'boolean') throw fail('SERVERLESS_STORAGE_INVALID', 'Atomic storage comparisons must return a boolean.');
  return result;
};

/** The store over `backend`: optional methods exist only when it can provide them. */
function storageOperations(given: TransactionalStorageBackend): TransactionalBytesStore {
  // Every optional method below is called only where its `typeof` check passed
  const backend = given as Required<TransactionalStorageBackend>;
  if (!backend || typeof backend.get !== 'function' || typeof backend.put !== 'function') {
    throw fail('SERVERLESS_STORAGE_INVALID', 'Supply get(key), put(key, bytes) and the storage capabilities the session requires.');
  }
  const operations: { -readonly [K in keyof TransactionalBytesStore]: TransactionalBytesStore[K] } = {
    async get(key) {
      const value = await backend.get(key);
      return value == null ? null : bytes(value);
    },
    async put(key, value, options) {
      await backend.put(key, value, options);
    },
  };
  const lists = typeof backend.list === 'function';
  const keys = typeof backend.keys === 'function';
  const entries = typeof backend.entries === 'function';
  if (lists || keys || entries) {
    const readEntries = async (): Promise<ServerlessStorageEntry[]> => {
      if (entries) return storageEntries(await backend.entries()).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      const listed = lists ? await backend.list() : await backend.keys();
      // A backend Map already contains one snapshot; never reread its rows.
      if (listed instanceof Map) {
        return storageEntries([...listed].map(([key, value]) => ({ key, value }))).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      }
      const out: ServerlessStorageEntry[] = [];
      for (const key of storageKeys(listed).sort()) {
        const value = await backend.get(key);
        if (value != null) out.push({ key, value: bytes(value) });
      }
      return out;
    };
    operations.entries = readEntries;
    operations.keys = async (prefix = '') => {
      let listed: unknown;
      if (keys) listed = await backend.keys(prefix);
      else if (lists) {
        const snapshot = await backend.list();
        listed = snapshot instanceof Map ? [...snapshot.keys()] : snapshot;
      } else {
        listed = (await readEntries()).map(entry => entry.key);
      }
      return storageKeys(listed).filter(key => key.startsWith(prefix)).sort();
    };
  }
  if (typeof backend.getMany === 'function') {
    operations.getMany = async ks => {
      const values = await backend.getMany(ks);
      if (!Array.isArray(values) || values.length !== ks.length) {
        throw fail('SERVERLESS_STORAGE_INVALID', 'getMany must return one value for each key.');
      }
      return values.map(value => (value == null ? null : bytes(value)));
    };
  }
  if (typeof backend.putMany === 'function') operations.putMany = async (es, options) => { await backend.putMany(es, options); };
  if (typeof backend.delete === 'function') operations.delete = async (key, options) => { await backend.delete(key, options); };
  if (typeof backend.deleteMany === 'function') operations.deleteMany = async (ks, options) => { await backend.deleteMany(ks, options); };
  // Only the backend can provide an atomic boundary across writers and process failure.
  if (typeof backend.compareAndSwap === 'function') {
    operations.compareAndSwap = (key, expected, next, options) => comparison(backend.compareAndSwap(key, expected, next, options));
  }
  if (typeof backend.conditionalBatch === 'function') {
    operations.conditionalBatch = (condition, changes, options) => comparison(backend.conditionalBatch(condition, changes, options));
  }
  return operations;
}

type StoreMethodEntry = [string, (...args: unknown[]) => Promise<unknown>];
const methodsOf = (operations: TransactionalBytesStore): StoreMethodEntry[] => Object.entries(operations) as StoreMethodEntry[];
const storeOf = (methods: StoreMethodEntry[]): TransactionalBytesStore => Object.freeze(Object.fromEntries(methods)) as unknown as TransactionalBytesStore;
const rawBytesStore = (operations: TransactionalBytesStore): TransactionalBytesStore =>
  storeOf(methodsOf(operations).map(([name, invoke]) => [name, async (...args: unknown[]) => invoke(...storageArguments(name, args))]));

/** Raw byte-store wrapper. Its caller holds the owner lock for the entire operation.
 * Atomic methods exist only when the backend implements them; a lock is not a transaction.
 */
export function createTransactionalBytesStore(backend: TransactionalStorageBackend): TransactionalBytesStore {
  return rawBytesStore(storageOperations(backend));
}

const FACTS: readonly ServerlessOperationFact[] = Object.freeze(['stored', 'materialized', 'finalized']);
const WAIT_CODES: ReadonlySet<string | undefined> = new Set(['serverless_deadline', 'OPERATION_WAIT_TIMEOUT']);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** Explicit plain-data projection. A session handle, session or owner is never serialized. */
function project(inspection: ServerlessSessionInspection | null | undefined): ServerlessOperationFacts {
  if (!inspection || typeof inspection !== 'object') {
    throw fail('SERVERLESS_SESSION_INVALID', 'The session returned an invalid operation inspection.');
  }
  const done = inspection.materialized;
  return {
    applicationId: text(inspection.applicationId),
    author: text(inspection.author),
    authorTimestampMs: text(inspection.authorTimestampMs),
    opId: text(inspection.opId),
    operationId: text(inspection.operationId),
    stored: inspection.stored === true,
    pending: text(inspection.pending),
    materialized: done
      ? {
          outcome: text(done.outcome),
          rejectionCode: text(done.rejectionCode),
          revision: done.revision
            ? { digest: text(done.revision.digest), stateRoot: text(done.revision.stateRoot), evidence: text(done.revision.evidence) }
            : null,
        }
      : null,
    finalized: inspection.finalized === true,
    excluded: inspection.excluded === true,
  };
}

const handleOf = (value: ServerlessOperationHandle | null | undefined): ServerlessOperationHandle => {
  if (!value || typeof value.inspect !== 'function') {
    throw fail('SERVERLESS_SESSION_INVALID', 'The session must return operation handles with inspect().');
  }
  return value;
};

const waitValid = (wait: unknown): wait is ServerlessOperationFact | undefined =>
  wait === undefined || FACTS.includes(wait as ServerlessOperationFact);

/** Waits for one independent fact. `stored` (the default) performs no network or materialization wait. */
async function observe(
  handle: ServerlessOperationHandle,
  wait: ServerlessOperationFact | undefined,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<ServerlessOperationFacts> {
  if (wait === 'materialized') await handle.materialized({ signal, timeoutMs });
  else if (wait === 'finalized') await handle.finalized({ signal, timeoutMs });
  return project(await handle.inspect());
}

const operationIdValid = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 512 && [...value].every(character => character.charCodeAt(0) >= 32);

const commandInput = (value: unknown): CommandInput => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw fail('invalid_command', 'Supply command, input, original operationId and an optional wait of stored, materialized or finalized. No other fields are accepted.', 400);
  }
  const item = value as CommandInput;
  if (!Object.hasOwn(item, 'input') || typeof item.command !== 'string' || !item.command.length || item.command.length > 128 ||
      !operationIdValid(item.operationId) || !waitValid(item.wait) ||
      Object.keys(item).some(key => !['command', 'input', 'operationId', 'wait'].includes(key))) {
    throw fail('invalid_command', 'Supply command, input, original operationId and an optional wait of stored, materialized or finalized. No other fields are accepted.', 400);
  }
  return item;
};

async function readJson(request: Request, signal: AbortSignal, maximum: number): Promise<Record<string, unknown>> {
  const length = request.headers.get('content-length');
  if (length !== null && (!/^\d+$/u.test(length) || Number(length) > maximum)) {
    throw fail('request_body_limit', 'Request body exceeds its bound.', 413);
  }
  const reader = request.body?.getReader();
  if (!reader) throw fail('invalid_json', 'A JSON object body is required.', 400);
  const chunks: Uint8Array[] = [];
  let size = 0;
  let complete = false;
  try {
    for (;;) {
      const { done, value } = await until(reader.read(), signal);
      if (done) { complete = true; break; }
      size += value.byteLength;
      if (size > maximum) throw fail('request_body_limit', 'Request body exceeds its bound.', 413);
      chunks.push(value);
    }
    const joined = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { joined.set(chunk, offset); offset += chunk.length; }
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(joined)); }
    catch { throw fail('invalid_json', 'A valid JSON object is required.', 400); }
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
      throw fail('invalid_json', 'A JSON object is required.', 400);
    }
    return parsed as Record<string, unknown>;
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createServerlessHostAdapter({
  applicationId,
  storage,
  withLock,
  openSession,
  authorize,
  retainTask,
  timeoutMs: deadlineMs,
  maxBodyBytes: bodyBytes,
}: ServerlessHostAdapterOptions): ServerlessHostAdapter {
  if (typeof applicationId !== 'string' || !/^[a-f0-9]{64}$/u.test(applicationId)) {
    throw fail('SERVERLESS_APP_ID_INVALID', 'Supply a lowercase hex64 applicationId.');
  }
  if (typeof withLock !== 'function') {
    throw fail('SERVERLESS_OWNER_LOCK_REQUIRED', 'Supply a storage-owner lock shared by every isolate using this application.');
  }
  if (typeof authorize !== 'function') {
    throw fail('SERVERLESS_AUTHORIZATION_REQUIRED', 'Supply explicit request authorization.');
  }
  if (typeof retainTask !== 'function') {
    throw fail('SERVERLESS_TASK_RETENTION_REQUIRED', 'Supply an execution-context retainer for physical work through flush and close.');
  }
  if (typeof openSession !== 'function') {
    throw fail('SERVERLESS_OPEN_SESSION_REQUIRED', 'Supply openSession({store,signal}).');
  }
  const timeoutMs = bounded(deadlineMs, 30_000, 120_000);
  const maxBodyBytes = bounded(bodyBytes, 65_536, 1_048_576);
  const operations = storageOperations(storage);
  const rawStore = rawBytesStore(operations);

  const retain = <T>(scope: BoundaryScope, work: () => Promise<T>): Promise<T> => {
    const physical = Promise.resolve().then(() => { scope.signal.throwIfAborted(); return work(); });
    // Register before starting work, not after the response deadline. Observe
    // rejection locally; the retainer holds lifetime without logging app errors.
    try { retainTask(physical.then(() => {}, () => {})); }
    catch (error) {
      scope.abort(error);
      scope.dispose();
      throw fail('SERVERLESS_TASK_RETENTION_FAILED', 'The host could not retain physical execution.');
    }
    return physical;
  };

  async function active<T>(signal: AbortSignal | undefined, run: (owned: ServerlessOwnedSession, signal: AbortSignal) => Promise<T>): Promise<T> {
    const scope = boundary(signal, timeoutMs);
    // Only the response races the deadline. The physical work retains the owner
    // lock until open/run/flush/close settle, including non-cooperative promises.
    const physical = retain(scope, () => withLock(applicationId, async () => {
      scope.signal.throwIfAborted();
      let owned: ServerlessOwnedSession | undefined;
      let result: T | undefined;
      let primary: Caught;
      let failed = false;
      const cleanupErrors: unknown[] = [];
      try {
        owned = await openSession({ store: rawStore, signal: scope.signal });
        if (!owned?.session) throw fail('SERVERLESS_SESSION_INVALID', 'openSession must return {session}.');
        scope.signal.throwIfAborted();
        result = await run(owned, scope.signal);
      } catch (error) {
        failed = true;
        primary = error as Caught;
      }
      if (owned) {
        try { if (typeof owned.flush === 'function') await owned.flush(); } catch (error) { cleanupErrors.push(error); }
        try {
          if (typeof owned.close === 'function') await owned.close();
          else await owned.session?.close?.();
        } catch (error) { cleanupErrors.push(error); }
      }
      if (failed) {
        if (!cleanupErrors.length) throw primary;
        throw Object.assign(
          fail(primary?.code ?? 'serverless_error', primary?.message ?? 'Serverless execution failed.', primary?.status ?? 500),
          { cause: primary, cleanupErrors: cleanupErrors.map(errorInfo) },
        );
      }
      if (cleanupErrors.length) {
        throw Object.assign(
          fail('serverless_cleanup_failed', 'State flush or owned shutdown failed.'),
          { cause: cleanupErrors[0], cleanupErrors: cleanupErrors.map(errorInfo) },
        );
      }
      return result as T;
    }, { signal: scope.signal }));
    try { return await until(physical, scope.signal); }
    finally { scope.dispose(); }
  }

  // Public store access takes the same owner lock; internal session IO uses the
  // raw store under its already-held lock, avoiding recursive lock acquisition.
  const store = storeOf(methodsOf(operations).map(([name, invoke]) => [name, async (...args: unknown[]) => {
    const captured = storageArguments(name, args);
    const scope = boundary(undefined, timeoutMs);
    const physical = retain(scope, () => withLock(applicationId, () => {
      scope.signal.throwIfAborted();
      return invoke(...captured);
    }, { signal: scope.signal }));
    try { return await until(physical, scope.signal); }
    finally { scope.dispose(); }
  }]));

  async function handleRequest(request: Request): Promise<Response> {
    const scope = boundary(request.signal, timeoutMs);
    let batch = false;
    let results: ServerlessCommandResult[] | undefined;
    const respond = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    async function dispatch() {
      const allowed = await authorize(request);
      scope.signal.throwIfAborted();
      if (allowed !== true) throw fail('unauthorized', 'Unauthorized serverless request.', 401);
      const url = new URL(request.url);
      const prefix = `/v1/apps/${applicationId}`;
      if (!url.pathname.startsWith(prefix + '/')) throw fail('not_found', 'Unknown serverless route.', 404);
      const rest = url.pathname.slice(prefix.length);
      if (rest === '/health' && request.method === 'GET') {
        return { ok: true, applicationId, mode: 'serverless-request-driven' };
      }
      if (rest === '/query' && (request.method === 'POST' || request.method === 'GET')) {
        let payload: Record<string, unknown>;
        if (request.method === 'POST') payload = await readJson(request, scope.signal, maxBodyBytes);
        else {
          const encoded = url.searchParams.get('input') ?? 'null';
          if (new TextEncoder().encode(encoded).length > maxBodyBytes) {
            throw fail('request_body_limit', 'Query input exceeds its bound.', 413);
          }
          try { payload = { query: url.searchParams.get('query'), input: JSON.parse(encoded) }; }
          catch { throw fail('invalid_json', 'Invalid query input.', 400); }
        }
        if (typeof payload.query !== 'string' || !payload.query.length || payload.query.length > 128) {
          throw fail('invalid_query', 'Supply a query name.', 400);
        }
        const name = payload.query;
        return active(scope.signal, async ({ session }) => {
          const result = await session.query(name, payload.input ?? null);
          if (!result || result.applicationId !== applicationId || !('revision' in result) || !('value' in result)) {
            throw fail('SERVERLESS_SESSION_INVALID', 'A query must return {applicationId, revision, value} for this application.');
          }
          return { applicationId: result.applicationId, revision: result.revision, value: result.value };
        });
      }
      if ((rest === '/commands' || rest === '/commands/batch') && request.method === 'POST') {
        const body = await readJson(request, scope.signal, maxBodyBytes);
        batch = rest.endsWith('/batch');
        const sent = batch ? body.commands : [body];
        if (!Array.isArray(sent) || sent.length > 64) throw fail('invalid_batch', 'Supply 0..64 commands.', 400);
        const commands = sent.map(commandInput);
        if (new Set(commands.map(item => item.operationId)).size !== commands.length) {
          throw fail('invalid_batch', 'Each batch operationId must be distinct.', 400);
        }
        const progress: ServerlessCommandResult[] = commands.map(item => ({
          operationId: item.operationId,
          command: item.command,
          submission: 'not_submitted',
        }));
        results = progress; // A failure answers with how far each command came
        await active(scope.signal, async ({ session }, signal) => {
          for (const [index, item] of commands.entries()) {
            signal.throwIfAborted();
            const current = progress[index]!;
            // From this boundary onward a failure may hide a durably stored command.
            progress[index] = { ...current, submission: 'uncertain' };
            const handle = handleOf(await session.command(item.command, item.input, { operationId: item.operationId }));
            // Returning means the exact signed intent is durable in the owned store.
            progress[index] = { ...current, submission: 'stored' };
            progress[index] = { ...current, submission: 'stored', operation: project(await handle.inspect()) };
            signal.throwIfAborted();
            progress[index] = { ...current, submission: 'stored', wait: item.wait ?? 'stored', operation: await observe(handle, item.wait, signal, timeoutMs) };
          }
        });
        return batch ? { results: progress, complete: true } : progress[0];
      }
      if (rest.startsWith('/operations/') && request.method === 'GET') {
        let operationId: string;
        try { operationId = decodeURIComponent(rest.slice('/operations/'.length)); }
        catch { throw fail('invalid_operation', 'Invalid operation ID.', 400); }
        if (!operationIdValid(operationId)) throw fail('invalid_operation', 'Invalid operation ID.', 400);
        const wait = url.searchParams.get('wait') ?? undefined;
        if (!waitValid(wait)) throw fail('invalid_wait', 'The wait must be stored, materialized or finalized.', 400);
        const operation = await active(scope.signal, async ({ session }, signal) => {
          const handle = await session.operations.get(operationId);
          if (handle === null || handle === undefined) throw fail('operation_not_found', 'This device has no such operation.', 404);
          return observe(handleOf(handle), wait, signal, timeoutMs);
        });
        return { operationId, operation };
      }
      throw fail('not_found', 'Unknown serverless route.', 404);
    }
    try { return respond(await until(Promise.resolve().then(dispatch), scope.signal)); }
    catch (cause) {
      const error = cause as Caught;
      const detail = { error: errorInfo(error), ...(error?.cleanupErrors ? { cleanupErrors: error.cleanupErrors } : {}) };
      if (results) {
        const uncertain = results.some(item => item.submission === 'uncertain');
        const stored = results.some(item => item.submission === 'stored');
        // A durable stored operation with an unfinished wait is accepted work, not a failure to submit.
        const pendingWait = stored && (WAIT_CODES.has(error?.code) || scope.signal.aborted);
        const status = uncertain || pendingWait ? 202 : Number.isInteger(error?.status) ? error!.status! : error?.code === 'OPERATION_EXCLUDED' ? 409 : 500;
        const body = error?.code === 'OPERATION_EXCLUDED' && error.inspection ? { ...detail, excludedOperation: project(error.inspection) } : detail;
        return respond(batch ? { ...body, results, complete: false } : { ...results[0], ...body }, status);
      }
      return respond(detail, Number.isInteger(error?.status) ? error!.status! : scope.signal.aborted ? 504 : 500);
    } finally { scope.dispose(); }
  }

  return Object.freeze({ applicationId, store, withActiveSession: active, handleRequest });
}

import { summarizeStops, type PageStops, type StopSummary } from '../contract/page-stops.ts';
import { goneInAnswer } from '../contract/limits.ts';
import { transportCauseSummary, type TransportCauseSummary } from './transport-causes.ts';
import { OUTCOME_CODE, specificNextAction } from './diagnostic-actions.ts';
export { transportCauseSummary } from './transport-causes.ts';
export type { TransportCauseSummary };

export type DiagnosticSeverity = 'info' | 'warning' | 'error';
export type DiagnosticState = Readonly<Record<string, string | number | boolean>>;

export interface DiagnosticFinding {
  readonly code: string;
  readonly severity: DiagnosticSeverity;
  readonly scope: Readonly<Record<string, string>>;
  readonly state: DiagnosticState;
  readonly retrySafe: boolean;
  readonly nextAction: string;
  readonly transportCauses?: TransportCauseSummary;
  /** What the attachment lacks for the denied action, when the caller knew its grant (`error.missingCapabilities`). */
  readonly missingCapabilities?: readonly string[];
}

export interface DiagnosticEndpoint {
  readonly ownerInstanceId?: string;
  readonly endpointId?: string;
  readonly endpointIncarnation?: string;
  readonly state?: string;
  readonly evidence?: string;
  readonly contextEvidence?: string;
  readonly identity: Readonly<Record<string, string>>;
  readonly context: Readonly<Record<string, string>>;
  readonly capabilities: readonly string[] | null;
}

export interface DiagnosticDefinition {
  readonly id?: string;
  readonly version?: string;
  readonly commands: readonly string[];
  readonly queries: readonly string[];
}

export interface DiagnosticReport {
  readonly protocol: typeof DIAGNOSTIC_PROTOCOL;
  readonly assessment: 'ready' | 'attention-required' | 'unavailable';
  readonly identity: {
    readonly mode: string;
    readonly applicationId: string | null;
    readonly publicKey: string | null;
    readonly endpoint: DiagnosticEndpoint | null;
  };
  readonly scope: Readonly<Record<string, string>>;
  readonly status: DiagnosticState;
  readonly definition: DiagnosticDefinition | null;
  readonly capabilities: readonly string[] | null;
  readonly endpoints?: readonly (DiagnosticEndpoint | null)[];
  readonly findings: readonly DiagnosticFinding[];
  /** The commands the page stands still at, and who may take each back. */
  readonly stopped: readonly StopSummary[];
}

/**
 * What the report reads of a session: a page session, an attached owner's client (which has an
 * `endpoint` and `endpoints`), or the bare log session (which describes no definition).
 */
export interface DiagnosableSession {
  readonly applicationId?: string;
  readonly identity?: { readonly publicKey?: string | Uint8Array; readonly publicKeyHex?: string };
  readonly status: object;
  readonly stopped?: Pick<PageStops, 'list'>;
  describe?(): unknown;
  readonly endpoint?: object | null;
  readonly refusedWrites?: { list(): Promise<readonly unknown[]> };
  endpoints?(): Promise<readonly (object | null)[]> | readonly (object | null)[];
}

/** The fields of a value to be read one by one, each checked where it is used. */
export type Fields = Readonly<Record<string, unknown>> | null | undefined;

/** Inert, redacted observations. Diagnostics never submit work or activate data. */
export const DIAGNOSTIC_PROTOCOL = 'tendriller.diagnostics.v1';

const actions: Readonly<Record<string, string>> = {
  owner_review_unavailable: 'Check the deployed service version and run tendril team actions after the owner review installation finishes.',
  permission_changed: 'Run the same team command with --check to see whether the owner needs to approve it again.',
  release_owner_required: 'Ask the team owner to link the repository owner’s GitHub account before requesting release setup.',
  OWNER_BUSY: 'Attach to the running owner for this profile; do not open a second signer.',
  OWNER_UNREACHABLE: 'Reconnect the original owner and inspect retained operation references before resubmitting work.',
  ENDPOINT_STALE: 'Reattach this view and inspect its original operations before acting again.',
  OWNER_STORAGE_UNSUPPORTED: 'Use the storage engine’s supported worker mode with the existing profile.',
  OWNER_CAPABILITY_UNAVAILABLE: 'Use a browser with the required ownership primitives or an explicitly enrolled native profile.',
  DEVICE_NOT_ENROLLED: 'Ask an authorized administrator to verify and enroll this exact public signing identity.',
  DELEGATION_REVOKED: 'Obtain a new explicitly approved binding; do not reuse or replace the revoked credential automatically.',
  CAPABILITY_UNAVAILABLE: 'Inspect the approved attachment capabilities and request only the missing authority needed for this action.',
  CONTRACT_INCOMPATIBLE: 'Install the matching public execution/UI composition, then reattach the retained profile.',
  APPLICATION_WORKER_METADATA_INVALID: 'Check for a mixed package/owner composition. Preserve the existing device identity, storage and original signed operation references. Close old app tabs, update native participants and the signed UI to the same qualified public package composition, then reopen the retained profile. Do not reset or clear app data.',
  KEYS_UNAVAILABLE: 'This device stopped reading at a write it holds no key for yet. Open the page on a device that holds the keys (or unlock a passkey) so it seals them to this device; do not generate replacement data keys.',
  DATA_UNAVAILABLE: 'Inspect the original storage failure and retained profile; do not clear or replace its data automatically.',
  READING_WAITS_FOR_CONTENT: 'This page stopped before a change whose content no source could send yet, and shows what came before it. Every sync tries again: reconnect to the host or to a device that holds the content. Do not clear this device’s store or resubmit work.',
  READING_FAILED: 'This device failed while reading a change, so the page shows what came before it. Every sync and every open tries again: reload the page, and if it fails again, `stopped` names the change and who may take that one command back. Do not clear this device’s store or resubmit work.',
  HOST_LOG_MISSING: 'The host no longer holds this page’s log. Keep this device’s store: an administrator device holding the whole verified history gives the host its log back when it next opens the page.',
  HOST_LOG_GONE: 'The page or its log was deleted, so this device no longer syncs. What it holds stays readable here; reload the page to see what the host serves now.',
  WRITES_REFUSED: 'The page refused writes this device made, and nobody has dealt with them yet. List them with `tendril --page PAGE refusals` or the refused_writes tool: each says why and whether sending it again can help. Dismiss one once it is dealt with.',
  SYNC_FAILED: 'This device could not sync with the page log host; local writes stay saved and are sent when it reconnects. Inspect status.syncError if it persists.',
  RECIPIENT_UNAVAILABLE: 'Inspect authorized membership and the selected recipient’s current route before retaining or redirecting the request.',
  RECIPIENT_AMBIGUOUS: 'Select one named recipient or create explicit contribution slots.',
  CLAIM_CONFLICT: 'Inspect the current accepted claim before choosing another task or observing its result.',
  CLAIM_SUPERSEDED: 'Inspect the current claim fence and retain late evidence without repeating an external effect.',
  RESULT_CONTEXT_STALE: 'Review the current materialized task revision before submitting a new result; provisional claims are revisable.',
  CURSOR_RESET_REQUIRED: 'Review snapshot, filter and retention changes before explicitly resetting this consumer.',
  OPERATION_UNCERTAIN: 'Inspect or exactly retry the original signer-scoped operation; do not generate a replacement operation ID.',
  PROVIDER_OFFLINE: 'Reconnect the explicitly selected provider; do not silently choose another signing identity.',
  DELIVERY_EXHAUSTED: 'Inspect the retained delivery receipt and approve any new delivery attempt explicitly.',
  EFFECT_OUTCOME_UNKNOWN: 'Reconcile the original provider idempotency key and receipt before any further dispatch.',
  UNSUPPORTED_REDUCER_RUNTIME: 'This page requires a newer Chronolog deterministic reducer runtime or builtin version than this client provides. Upgrade Tendriller / @chronolog/peer-session before reopening this page; do not reset local data.',
  AUTHORITY_CHECKPOINT_REPLACED: 'A checkpoint of the page’s members and roles, signed by a page admin, did not match the page’s history. This device dropped it, read the history itself and shows only what it checked; nothing was lost and the page keeps working. Tell the page’s admins: one of their devices signed it.',
  HISTORY_UNKNOWN: 'The page log host is not reachable, so this device cannot tell whether it holds the page history. Local saving continues; reconnect to catch up.',
  DIAGNOSTIC_UNAVAILABLE: 'Inspect the original error locally and reconnect the retained owner; no retry safety has been established.',
};

const aliases: Readonly<Record<string, string>> = {
  LOG_GONE: 'HOST_LOG_GONE',
  SESSION_CLOSED: 'OWNER_UNREACHABLE',
  ENDPOINT_CLOSED: 'OWNER_UNREACHABLE',
  ENDPOINT_CAPABILITY_FORBIDDEN: 'CAPABILITY_UNAVAILABLE',
  ENDPOINT_COMMAND_FORBIDDEN: 'CAPABILITY_UNAVAILABLE',
  ENDPOINT_QUERY_FORBIDDEN: 'CAPABILITY_UNAVAILABLE',
  APPLICATION_ATTACHMENT_CAPABILITY_REQUIRED: 'CAPABILITY_UNAVAILABLE',
  SUPERVISOR_BINDING_REVOKED: 'DELEGATION_REVOKED',
  SUPERVISOR_BINDING_UNKNOWN: 'DELEGATION_REVOKED',
};

const scopeKeys = [
  'applicationId', 'publicKey', 'ownerInstanceId', 'endpointId', 'endpointIncarnation',
  'principalId', 'agentBindingId', 'deviceProfileId', 'viewId', 'runId', 'publicationId', 'projectionRevision',
  'interactionId', 'taskId', 'slotId', 'operationId', 'opId', 'author', 'consumerId', 'effectId', 'filterVersion', 'transportAttemptId',
] as const;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined;

/** The named fields of `value` that are short plain text. */
const pick = (value: unknown, keys: readonly string[]): Record<string, string> =>
  Object.fromEntries(keys.flatMap(key => { const found = text((value as Fields)?.[key]); return found === undefined ? [] : [[key, found]]; }));

const capabilitiesOf = (value: unknown): string[] | null =>
  Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(item)))].slice(0, 32) : null;

// A page session's status (`LogApplicationStatus` as `pageStatus` presents it); `syncError` is the
// host's message, so only its presence is reported
const flags = ['online', 'canAuthor', 'awaitingKeys', 'hostMissing', 'canRestoreHost'] as const;

/**
 * Why the page stopped reading (`status.interruptedFolds`), the fault before the wait. A missing
 * key shows as `awaitingKeys`, and a pending derivation is normal.
 */
const readingStopped = (folds: unknown): string | undefined =>
  ['host-fault', 'missing-content'].find(reason => Array.isArray(folds) && folds.some(fold => fold?.reason === reason));

const stateOf = (value: Fields): DiagnosticState => {
  const stoppedReason = readingStopped(value?.interruptedFolds);
  return {
    ...pick(value, ['phase', 'database']),
    ...pick(value?.extensions, ['history']),
    ...Object.fromEntries(flags.flatMap(key => { const flag = value?.[key]; return typeof flag === 'boolean' ? [[key, flag]] : []; })),
    ...(typeof value?.pendingOperations === 'number' && Number.isSafeInteger(value.pendingOperations) && value.pendingOperations >= 0 ? { pendingOperations: value.pendingOperations } : {}),
    // A write waiting for new access keys is pending (`keysUpdating`), not a failed sync
    ...(typeof value?.syncError === 'string' && value.syncError ? (/^(?:EPOCH_EXPIRED|EPOCH_ROTATION_REQUIRED)\b/u.test(value.syncError) ? { keysUpdating: true } : goneInAnswer(value.syncError) ? { hostGone: true } : { syncFailed: true }) : {}),
    ...(stoppedReason ? { readingStopped: stoppedReason } : {}),
    // Chronolog's `wrongRoots` hold states that signers signed wrongly; only their presence is reported
    ...(Array.isArray(value?.wrongRoots) && value.wrongRoots.length > 0 ? { checkpointReplaced: true } : {}),
  };
};

const endpointOf = (value: Fields): DiagnosticEndpoint | null => value ? {
  ...pick(value, ['ownerInstanceId', 'endpointId', 'endpointIncarnation', 'state', 'evidence', 'contextEvidence']),
  identity: pick(value.identity, ['principalId', 'agentBindingId', 'deviceProfileId']),
  context: pick(value.context, ['viewId', 'runId', 'publicationId']),
  capabilities: capabilitiesOf(value.capabilities),
} : null;

/** Preserve the exact underlying code while mapping it to a concrete safe action. */
export function diagnosticFinding(
  failure: unknown,
  { scope = {}, state = {}, severity = 'error' }: { scope?: Fields; state?: Fields; severity?: DiagnosticSeverity } = {},
): DiagnosticFinding {
  const error = failure as { readonly code?: unknown; readonly message?: unknown; readonly missingCapabilities?: unknown } | null | undefined;
  const known = (value: string): boolean => Object.hasOwn(actions, value) || Object.hasOwn(aliases, value) || specificNextAction(value) !== null;
  // Chronolog often raises `Error('CODE')` or `Error('CODE: detail')` (`CODE:detail`) with no `code`
  const leading = typeof error?.message === 'string' ? /^([A-Z][A-Z0-9_]{3,95}):/u.exec(error.message)?.[1] : undefined;
  const candidate = typeof failure === 'string' ? failure : error?.code ??
    (typeof error?.message === 'string' && known(error.message) ? error.message : leading !== undefined && known(leading) ? leading : undefined);
  const code = typeof candidate === 'string' && (/^[A-Za-z][A-Za-z0-9_]{0,95}$/u.test(candidate) || OUTCOME_CODE.test(candidate)) ? candidate : 'DIAGNOSTIC_UNAVAILABLE';
  const mapped = aliases[code] ?? code;
  const transportCauses = transportCauseSummary(error);
  // An attachment that lacks authority names exactly what it lacks (`error.missingCapabilities`, set by the
  // caller that knows the attachment's grant) and how to obtain it. Only validated capability names reach the output.
  const missing = mapped === 'CAPABILITY_UNAVAILABLE' ? capabilitiesOf(error?.missingCapabilities) : null;
  return {
    code,
    severity,
    scope: pick(scope, scopeKeys),
    state: stateOf(state),
    ...(transportCauses ? { transportCauses } : {}),
    ...(missing?.length ? { missingCapabilities: missing } : {}),
    retrySafe: ['OWNER_BUSY', 'SYNC_FAILED'].includes(mapped),
    nextAction: missing?.length
      ? missingCapabilityAction(missing)
      : actions[mapped] ?? specificNextAction(mapped) ?? actions.DIAGNOSTIC_UNAVAILABLE ?? 'Inspect the original error locally and reconnect the retained owner; no retry safety has been established.',
  };
}

/** The action for an attachment missing named capabilities; attachments are never elevated silently. */
const missingCapabilityAction = (names: readonly string[]): string => {
  const list = names.map(name => `"${name}"`).join(', ');
  return `This attachment was not granted ${names.length > 1 ? 'one of the capabilities' : 'the capability'} ${list} that this action needs. Ask whoever runs the owner for a binding whose policy lists it (supervisor.createBinding({ id, policy: { capabilities: [..., ${list}] } })) and attach with that binding; a retained binding is never elevated in place.`;
};

/**
 * A page session's status, explained: one finding with a next action per condition. Reads the
 * session's status, its description, its refused writes and (on an attached owner) its endpoints; makes no host call
 * and activates nothing.
 */
export async function diagnosePageSession(
  session: DiagnosableSession,
  { mode = 'own', signal }: { mode?: 'attach' | 'own' | 'independent'; signal?: AbortSignal } = {},
): Promise<DiagnosticReport> {
  signal?.throwIfAborted();
  const endpoint = endpointOf(session.endpoint as Fields);
  const scope = pick({
    applicationId: session.applicationId,
    publicKey: session.identity?.publicKeyHex ?? session.identity?.publicKey,
    ...endpoint,
    ...endpoint?.identity,
    ...endpoint?.context,
  }, scopeKeys);
  const findings: DiagnosticFinding[] = [];
  let status: DiagnosticState = {};
  let definition: DiagnosticDefinition | null = null;
  let endpoints: (DiagnosticEndpoint | null)[] | undefined;
  const add = (code: unknown, severity: DiagnosticSeverity = 'error'): void => {
    findings.push(diagnosticFinding(code, { scope: { ...scope, ...status }, state: status, severity }));
  };
  try { status = stateOf(session.status as Fields); } catch (error) { add(error); }
  if (typeof session.describe === 'function') try {
    const value = (await session.describe()) as Fields;
    const names = (entries: unknown): string[] =>
      Array.isArray(entries) ? entries.map(entry => text(entry?.name) ?? '').filter(Boolean).slice(0, 256) : [];
    definition = { ...pick(value, ['id', 'version']), commands: names(value?.commands), queries: names(value?.queries) };
  } catch (error) { add(error); }
  if (status.phase === 'closed') add('OWNER_UNREACHABLE');
  else {
    if (status.awaitingKeys) add('KEYS_UNAVAILABLE');
    if (status.readingStopped) add(status.readingStopped === 'host-fault' ? 'READING_FAILED' : 'READING_WAITS_FOR_CONTENT');
    if (status.hostGone) add('HOST_LOG_GONE');
    else if (status.hostMissing) add('HOST_LOG_MISSING');
    else if (status.syncFailed) add('SYNC_FAILED', 'warning');
    if (status.history === 'unknown') add('HISTORY_UNKNOWN', 'info');
    if (status.checkpointReplaced) add('AUTHORITY_CHECKPOINT_REPLACED', 'warning');
  }
  // How many refused writes wait for somebody; what they are is theirs to read (`refusals`), not a report's
  if (session.refusedWrites && status.phase !== 'closed') try {
    const refusedWrites = (await session.refusedWrites.list()).length;
    if (refusedWrites) { status = { ...status, refusedWrites }; add('WRITES_REFUSED', 'warning'); }
  } catch (error) { add(error, 'warning'); }
  if (typeof session.endpoints === 'function' && status.phase !== 'closed') {
    try {
      const listed = await session.endpoints();
      signal?.throwIfAborted();
      endpoints = listed.slice(0, 32).map(item => endpointOf(item as Fields));
    } catch (error) {
      signal?.throwIfAborted();
      add(error, 'warning');
    }
  }
  let stopped: DiagnosticReport['stopped'] = [];
  if (session.stopped && status.readingStopped) try {
    stopped = await summarizeStops(await session.stopped.list());
  } catch (error) {
    signal?.throwIfAborted();
    add(error, 'warning');
  }
  signal?.throwIfAborted();
  return {
    protocol: DIAGNOSTIC_PROTOCOL,
    assessment: status.phase === 'closed' ? 'unavailable' : findings.some(item => item.severity === 'error') ? 'attention-required' : 'ready',
    identity: { mode, applicationId: scope.applicationId ?? null, publicKey: scope.publicKey ?? null, endpoint },
    scope,
    status,
    definition,
    capabilities: endpoint?.capabilities ?? null,
    ...(endpoints ? { endpoints } : {}),
    findings,
    stopped,
  };
}

import { transportCauseSummary } from './transport-causes.mjs';
import { OUTCOME_CODE, specificNextAction } from './diagnostic-actions.mjs';
export { transportCauseSummary } from './transport-causes.mjs';
/** Inert, redacted observations. Diagnostics never submit work or activate data. */
export const DIAGNOSTIC_PROTOCOL = 'tendriller.diagnostics.v1';
const actions = {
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
  LOG_DIVERGED: 'The page log host signed or settled history this device’s verified replay refuses, so the affected data stopped advancing here. Keep this device’s store as evidence, do not clear it or resubmit work, and report the page to whoever runs its host.',
  HOST_LOG_MISSING: 'The host no longer holds this page’s log. Keep this device’s store: an administrator device holding the whole verified history gives the host its log back when it next opens the page.',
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
const aliases = {
  SESSION_CLOSED: 'OWNER_UNREACHABLE', ENDPOINT_CLOSED: 'OWNER_UNREACHABLE',
  ENDPOINT_CAPABILITY_FORBIDDEN: 'CAPABILITY_UNAVAILABLE', ENDPOINT_COMMAND_FORBIDDEN: 'CAPABILITY_UNAVAILABLE',
  ENDPOINT_QUERY_FORBIDDEN: 'CAPABILITY_UNAVAILABLE', APPLICATION_ATTACHMENT_CAPABILITY_REQUIRED: 'CAPABILITY_UNAVAILABLE',
  SUPERVISOR_BINDING_REVOKED: 'DELEGATION_REVOKED', SUPERVISOR_BINDING_UNKNOWN: 'DELEGATION_REVOKED',
};
const scopeKeys = ['applicationId','publicKey','ownerInstanceId','endpointId','endpointIncarnation',
  'principalId','agentBindingId','deviceProfileId','viewId','runId','publicationId','projectionRevision',
  'interactionId','taskId','slotId','operationId','opId','author','consumerId','effectId','filterVersion','transportAttemptId'];
const text = value => typeof value === 'string' && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined;
const pick = (value, keys) => Object.fromEntries(keys.flatMap(key => text(value?.[key]) === undefined ? [] : [[key,value[key]]]));
const capabilitiesOf = value => Array.isArray(value) ? [...new Set(value.filter(item => typeof item === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/u.test(item)))].slice(0,32) : null;
// A page session's status (`LogApplicationStatus` as `pageStatus` presents it); `syncError` is the
// host's message, so only its presence is reported
const flags = ['online','canAuthor','awaitingKeys','diverged','hostMissing','canRestoreHost'];
const stateOf = value => ({ ...pick(value,['phase','database']), ...pick(value?.extensions,['history']),
  ...Object.fromEntries(flags.flatMap(key => typeof value?.[key] === 'boolean' ? [[key,value[key]]] : [])),
  ...(Number.isSafeInteger(value?.pendingOperations) && value.pendingOperations >= 0 ? {pendingOperations:value.pendingOperations} : {}),
  // A write waiting for new access keys is pending (`keysUpdating`), not a failed sync
  ...(typeof value?.syncError === 'string' && value.syncError ? (/^(?:EPOCH_EXPIRED|EPOCH_ROTATION_REQUIRED)\b/u.test(value.syncError) ? {keysUpdating:true} : {syncFailed:true}) : {}),
  // Chronolog's `authorityCheckpointWarnings` hold its reasons; only their presence is reported
  ...(Array.isArray(value?.authorityCheckpointWarnings) && value.authorityCheckpointWarnings.length > 0 ? {checkpointReplaced:true} : {}) });
const endpointOf = value => value ? { ...pick(value,['ownerInstanceId','endpointId','endpointIncarnation','state','evidence','contextEvidence']),
  identity:pick(value.identity,['principalId','agentBindingId','deviceProfileId']),
  context:pick(value.context,['viewId','runId','publicationId']), capabilities:capabilitiesOf(value.capabilities) } : null;

/** Preserve the exact underlying code while mapping it to a concrete safe action. */
export function diagnosticFinding(error, { scope = {}, state = {}, severity = 'error' } = {}) {
  const known = value => Object.hasOwn(actions, value) || Object.hasOwn(aliases, value) || specificNextAction(value) !== null;
  // Chronolog often raises `Error('CODE')` or `Error('CODE: detail')` (`CODE:detail`) with no `code`
  const leading = typeof error?.message === 'string' ? /^([A-Z][A-Z0-9_]{3,95}):/u.exec(error.message)?.[1] : undefined;
  const candidate = typeof error === 'string' ? error : error?.code ??
    (typeof error?.message === 'string' && known(error.message) ? error.message : leading !== undefined && known(leading) ? leading : undefined);
  const code = typeof candidate === 'string' && (/^[A-Za-z][A-Za-z0-9_]{0,95}$/u.test(candidate) || OUTCOME_CODE.test(candidate)) ? candidate : 'DIAGNOSTIC_UNAVAILABLE';
  const mapped = aliases[code] ?? code;
  const transportCauses = transportCauseSummary(error);
  // An attachment that lacks authority names exactly what it lacks (`error.missingCapabilities`, set by the
  // caller that knows the attachment's grant) and how to obtain it. Only validated capability names reach the output.
  const missing = mapped === 'CAPABILITY_UNAVAILABLE' ? capabilitiesOf(error?.missingCapabilities) : null;
  return { code, severity, scope:pick(scope,scopeKeys), state:stateOf(state),
    ...(transportCauses ? { transportCauses } : {}),
    ...(missing?.length ? { missingCapabilities:missing } : {}),
    retrySafe:['OWNER_BUSY','SYNC_FAILED'].includes(mapped),
    nextAction:missing?.length ? missingCapabilityAction(missing) : actions[mapped] ?? specificNextAction(mapped) ?? actions.DIAGNOSTIC_UNAVAILABLE };
}
/** The action for an attachment missing named capabilities; attachments are never elevated silently. */
const missingCapabilityAction = names => {
  const list = names.map(name => `"${name}"`).join(', ');
  return `This attachment was not granted ${names.length > 1 ? 'one of the capabilities' : 'the capability'} ${list} that this action needs. Ask whoever runs the owner for a binding whose policy lists it (supervisor.createBinding({ id, policy: { capabilities: [..., ${list}] } })) and attach with that binding; a retained binding is never elevated in place.`;
};

/**
 * A page session's status, explained: one finding with a next action per condition. Reads the
 * session's status, its description and (on an attached owner) its endpoints; makes no host call
 * and activates nothing.
 */
export async function diagnosePageSession(session, /** @type {{ mode?: string, signal?: AbortSignal }} */ { mode = 'own', signal } = {}) {
  signal?.throwIfAborted();
  const endpoint=endpointOf(session.endpoint),scope=pick({applicationId:session.applicationId,publicKey:session.identity?.publicKey,...endpoint,...endpoint?.identity,...endpoint?.context},scopeKeys);
  const findings=[];let status={},definition=null,endpoints;
  const add=(code,severity='error')=>findings.push(diagnosticFinding(code,{scope:{...scope,...status},state:status,severity}));
  try{status=stateOf(session.status);}catch(error){add(error);}
  try{const value=await session.describe();const names=entries=>Array.isArray(entries)?entries.map(entry=>text(entry?.name)).filter(Boolean).slice(0,256):[];
    definition={...pick(value,['id','version']),commands:names(value.commands),queries:names(value.queries)};
  }catch(error){add(error);}
  if(status.phase==='closed')add('OWNER_UNREACHABLE');
  else{
    if(status.awaitingKeys)add('KEYS_UNAVAILABLE');
    if(status.diverged)add('LOG_DIVERGED');
    if(status.hostMissing)add('HOST_LOG_MISSING');
    else if(status.syncFailed)add('SYNC_FAILED','warning');
    if(status.history==='unknown')add('HISTORY_UNKNOWN','info');
    if(status.checkpointReplaced)add('AUTHORITY_CHECKPOINT_REPLACED','warning');
  }
  if(typeof session.endpoints==='function'&&status.phase!=='closed'){
    try{const listed=await session.endpoints();signal?.throwIfAborted();endpoints=listed.slice(0,32).map(endpointOf);}
    catch(error){signal?.throwIfAborted();add(error,'warning');}
  }
  signal?.throwIfAborted();
  return {protocol:DIAGNOSTIC_PROTOCOL,assessment:status.phase==='closed'?'unavailable':findings.some(item=>item.severity==='error')?'attention-required':'ready',
    identity:{mode,applicationId:scope.applicationId??null,publicKey:scope.publicKey??null,endpoint},
    scope,status,definition,capabilities:endpoint?.capabilities??null,...(endpoints?{endpoints}:{}),findings};
}

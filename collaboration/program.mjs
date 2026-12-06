// Portable deterministic collaboration semantics. No session, clock, networking or host callbacks.
export class CollaborationError extends Error {
  constructor(code, message = code) { super(message); this.code = code; this.name = code; }
}
export function utf8Length(value) {
  let length = 0;
  for (const char of String(value)) { const point = char.codePointAt(0); length += point < 128 ? 1 : point < 2048 ? 2 : point < 65536 ? 3 : 4; }
  return length;
}
/** Canonical JSON admitted by the same 4,096-node / 24-level public input contract. */
export function canonicalJson(value, limit = 8192) {
  let nodes = 0;
  function visit(item, depth) {
    if (++nodes > 4096 || depth > 24) throw new CollaborationError('PAYLOAD_TOO_COMPLEX');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item);
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item);
    if (Array.isArray(item)) {
      if (Object.keys(item).length !== item.length) throw new CollaborationError('INVALID_PAYLOAD');
      return '[' + item.map(child => visit(child, depth + 1)).join(',') + ']';
    }
    if (!item || typeof item !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(item))) throw new CollaborationError('INVALID_PAYLOAD');
    return '{' + Object.keys(item).sort().map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !('value' in descriptor)) throw new CollaborationError('INVALID_PAYLOAD');
      return JSON.stringify(key) + ':' + visit(descriptor.value, depth + 1);
    }).join(',') + '}';
  }
  const encoded = visit(value, 0);
  if (utf8Length(encoded) > limit) throw new CollaborationError('PAYLOAD_TOO_LARGE');
  return encoded;
}
export const isSigningPublicKeyHex = value => typeof value === 'string' && /^[0-9a-f]{3904}$/.test(value);
export function identifier(value) { if(typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/.test(value)) throw new CollaborationError('INVALID_IDENTITY'); return value; }
export function signerId(value) { if(!isSigningPublicKeyHex(value)) throw new CollaborationError('INVALID_SIGNER'); return value; }
export function hashId(value) { if(typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) throw new CollaborationError('INVALID_HASH'); return value; }
function validateTarget(target) {
  if (!target || typeof target !== 'object') throw new CollaborationError('INVALID_TARGET');
  switch(target.kind) {
    case 'endpoint': signerId(target.endpoint?.deviceId); identifier(target.endpoint?.endpointId); identifier(target.endpoint?.endpointIncarnation ?? target.endpoint?.incarnation); break;
    case 'signer': signerId(target.deviceId); break;
    case 'participant': identifier(target.principalId); break;
    case 'agent': identifier(target.agentBindingId); break;
    case 'workerGroup': identifier(target.groupId); break;
    case 'thread': identifier(target.threadId); break;
    default: throw new CollaborationError('INVALID_TARGET');
  }
}
const parse = (value, limit = 8192) => canonicalJson(JSON.parse(value), limit);
const compositeRecordId = (type, ...parts) => type + ':' + parts.map(value => identifier(value).length + ':' + value).join('');
function update(type, recordId, taskId, slotId, body) { identifier(taskId); if(slotId)identifier(slotId); return { type, recordId, taskId, slotId, body }; }
export function prepareCommand(command, input, limits) {
  const handlers = {
"request": ({ interactionId, ...value }) => {
        validateTarget(JSON.parse(value.target));
        for (const slot of value.slots) { identifier(slot.slotId); slot.eligibleSigners.forEach(signerId); }
        return update('request', `request:${interactionId}`, interactionId, '', {
          ...value,
          input: parse(value.input, limits.payloadBytes),
          source: parse(value.source, 8192),
          context: parse(value.context, 2048),
          target: parse(value.target, 8192),
        });
      },
"claim": ({ taskId, slotId, claimId, expectedEpoch, ...value }) =>
          update('claim', `claim:${claimId}`, taskId, slotId, { ...value, claimId, epoch: expectedEpoch + 1 }),
"handoff": ({ taskId, slotId, actionId, expectedEpoch, ...value }) => {
          signerId(value.assignee);
          return update('handoff', `handoff:${actionId}`, taskId, slotId, { ...value, epoch: expectedEpoch + 1 });
        },
"result": ({ taskId, slotId, ...value }) => {
          hashId(value.claimOpId);
          return update('result', compositeRecordId('result', taskId, value.resultId), taskId, slotId, { ...value, content: parse(value.content, limits.payloadBytes) });
        },
"cancel": ({ taskId, actionId, ...value }) => update('cancel', `cancel:${actionId}`, taskId, '', value),
"ackCancel": ({ taskId, slotId, actionId, ...value }) => {
          hashId(value.claimOpId);
          return update('ackCancel', `ack:${actionId}`, taskId, slotId, value);
        },
"finalize": ({ taskId, actionId, ...value }) => update('finalize', `finalize:${actionId}`, taskId, '', { ...value, content: parse(value.content, limits.payloadBytes) }),
"message": ({ threadId, messageId, ...value }) =>
          update('message', compositeRecordId('message', threadId, messageId), threadId, '', { ...value, messageId, source: parse(value.source, 8192) })
  };
  if(!Object.hasOwn(handlers, command)) throw new CollaborationError('collab_command');
  return handlers[command](input);
}


const CURSOR_PROTOCOL = 'tendriller.collaboration.page.v2';
// A task cursor binds two complete ML-DSA-65 key filters plus its committed topic state.
export const COLLABORATION_CURSOR_BYTES = 16 * 1024;
const RECORD_BATCH = 8;
// The facade counts primitive values and array-index keys as well as UTF-8
// strings. These budgets compose below 1 MiB / 65,536 nodes even in snapshot(),
// reserving 128 KiB and 9,536 nodes for outer response/revision/cursor metadata.
const TASK_BUDGET = { json: 384 * 1024, bytes: 512 * 1024, nodes: 28_000 };
const EVIDENCE_BUDGET = { json: 128 * 1024, bytes: 192 * 1024, nodes: 14_000 };
const encoder = { encode: value => ({ length: utf8Length(value) }) };
const recordsSql = `SELECT j.id,j.sequence,j.type,j.task_id,j.slot_id,j.author,j.body,
  j.op_id,j.operation_id
  FROM collab_journal j`;

function queryCollab(view, sql, params) {
  return view.query('collab', { sql, params });
}

function stateOf(view) {
  const state = view?.state;
  if (state?.format !== 'tendriller.collaboration.state/v1' || !/^[0-9a-f]{64}$/.test(state.logId) || !/^[0-9a-f]{64}$/.test(state.program) || state.topic !== 'collab' || (state.root !== null && typeof state.root !== 'string')) throw new CollaborationError('PROVENANCE_UNAVAILABLE');
  return { ...state };
}
function integer(value) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw new CollaborationError('PROVENANCE_UNAVAILABLE', 'The captured journal count or sequence is invalid');
  return result;
}
function optionsOf(input, allowed) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => !allowed.includes(key)))
    throw new CollaborationError('INVALID_PAGE_OPTIONS');
  return input;
}
function domainId(value) { identifier(value); if (value.length > 160) throw new CollaborationError('INVALID_IDENTITY'); return value; }
function source(encoded, author) {
  const assertion = JSON.parse(encoded), context = assertion && typeof assertion === 'object' && !Array.isArray(assertion) ? assertion : { assertion };
  return { ...context, ...(context.deviceId && context.deviceId !== author ? { assertedDeviceId: context.deviceId } : {}),
    deviceId: author, evidence: 'signer-asserted', contextEvidence: 'caller-asserted' };
}
function verified(row, view) {
  const [id, sequence, type, taskId, slotId, author, body, opId, operationId] = row;
  if (typeof operationId !== 'string' || !operationId || !isSigningPublicKeyHex(author) ||
      !/^[0-9a-f]{64}$/u.test(opId) || !/^[0-9a-f]{64}$/u.test(view.applicationId))
    throw new CollaborationError('PROVENANCE_UNAVAILABLE', 'The selected domain record does not match authenticated proposal/actor evidence');
  return { id, sequence: integer(sequence), type, taskId, slotId, author, body: JSON.parse(body),
    operation: Object.freeze({ applicationId: view.applicationId, author, operationId, opId }) };
}
function count(view, where, parameters) {
  const result = queryCollab(view, `SELECT COUNT(*) FROM collab_journal j WHERE ${where}`, parameters);
  return integer(result.rows[0]?.[0]);
}
function* records(view, where, parameters, after = 0) {
  stateOf(view);
  for (;;) {
    const result = queryCollab(view, `${recordsSql} WHERE (${where}) AND j.sequence>? ORDER BY j.sequence LIMIT ${RECORD_BATCH}`, [...parameters, after]);
    for (const row of result.rows) { const record = verified(row, view); after = record.sequence; yield record; }
    if (result.rows.length < RECORD_BATCH) return;
  }
}
function selected(view, where, parameters, maximum) {
  const result = [];
  for (const record of records(view, where, parameters)) {
    if (result.length >= maximum) throw new CollaborationError('PROVENANCE_UNAVAILABLE', 'The current projection exceeds its admitted domain bound');
    result.push(record);
  }
  return result;
}
function resultRecord(record, includeContent = true) {
  const body = record.body;
  return { taskId: record.taskId, slotId: record.slotId, resultId: body.resultId, claimEpoch: body.claimEpoch,
    taskVersion: body.taskVersion, claimOpId: body.claimOpId, runId: body.runId, endpointIncarnation: body.endpointIncarnation,
    outcome: body.outcome, disposition: body.disposition, ...(includeContent ? { content: JSON.parse(body.content) } : {}),
    author: record.author, operationRecord: record.id, operation: record.operation };
}
function messageRecord(record) {
  const body = record.body;
  return { threadId: record.taskId, messageId: body.messageId, text: body.text,
    ...(body.inReplyTo === undefined ? {} : { inReplyTo: body.inReplyTo }), source: source(body.source, record.author),
    author: record.author, operation: record.operation };
}

function sizeOf(value) {
  let nodes = 0, bytes = 0, deepest = 0;
  function visit(item, depth) {
    nodes++; deepest = Math.max(deepest, depth);
    if (typeof item === 'string') bytes += encoder.encode(item).length;
    else if (item === null || item === undefined || typeof item === 'number' || typeof item === 'boolean') bytes += 8;
    else if (typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) { bytes += encoder.encode(key).length; visit(child, depth + 1); }
    } else throw new CollaborationError('PROVENANCE_UNAVAILABLE', 'The selected record contains an unsupported projected value');
  }
  visit(value, 0);
  return { json: encoder.encode(JSON.stringify(value)).length + 1, bytes, nodes, deepest };
}
function within(size, budget) {
  // Four levels remain for facade and named-query envelopes around a page item.
  return size.json <= budget.json && size.bytes <= budget.bytes && size.nodes <= budget.nodes && size.deepest <= 28;
}

function pageScope(view, query, filter, options, defaultLimit, maximum) {
  const capturedState = stateOf(view), limit = options.limit ?? defaultLimit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > maximum) throw new CollaborationError('INVALID_PAGE_OPTIONS');
  const scope = { protocol: CURSOR_PROTOCOL, query, filter, state: capturedState }; let after = 0;
  if (options.cursor !== undefined) {
    try {
      if (typeof options.cursor !== 'string' || encoder.encode(options.cursor).length > COLLABORATION_CURSOR_BYTES) throw Error();
      const cursor = JSON.parse(options.cursor), { after: position, ...previous } = cursor;
      if (!Number.isSafeInteger(position) || position < 0 || canonicalJson(previous, COLLABORATION_CURSOR_BYTES) !== canonicalJson(scope, COLLABORATION_CURSOR_BYTES)) throw Error();
      after = position;
    } catch { throw new CollaborationError('CURSOR_RESET_REQUIRED', 'Capture a new reader and explicitly restart this query after its topic state, query program or filters change', { query }); }
  }
  return { scope, limit, after };
}
function page(view, query, filter, options, { where, parameters, defaultLimit, maximum, budget, map }) {
  const { scope, limit, after } = pageScope(view, query, filter, options, defaultLimit, maximum);
  const total = count(view, where, parameters), values = [];
  let used = { json: 2, bytes: 0, nodes: 0, deepest: 0 }, last = after, hasMore = false;
  for (const record of records(view, where, parameters, after)) {
    if (values.length === limit) { hasMore = true; break; }
    const value = map(record), size = sizeOf(value);
    const next = { json: used.json + size.json, bytes: used.bytes + size.bytes,
      nodes: used.nodes + size.nodes, deepest: Math.max(used.deepest, size.deepest) };
    if (!within(next, budget)) {
      if (!values.length) throw new CollaborationError('PAGE_ITEM_TOO_LARGE', 'The selected record exceeds the bounded read contract', { query, recordId: record.id });
      hasMore = true; break;
    }
    used = next; values.push(value); last = record.sequence;
  }
  return { values, page: { nextCursor: hasMore ? JSON.stringify({ ...scope, after: last }) : null,
    hasMore, total, returned: values.length, limit, state: scope.state } };
}

function currentTask(view, request) {
  const taskId = request.taskId, body = request.body, capturedState = stateOf(view);
  const version = count(view, 'j.task_id=?', [taskId]);
  const controls = selected(view, "j.task_id=? AND j.type IN ('cancel','finalize')", [taskId], 2);
  const latestClaimSubquery = `SELECT c.id FROM collab_journal c WHERE c.task_id=j.task_id AND c.type IN ('claim','handoff')
    AND NOT EXISTS (SELECT 1 FROM collab_journal n WHERE n.task_id=c.task_id AND n.slot_id=c.slot_id AND n.type IN ('claim','handoff') AND n.sequence>c.sequence)`;
  const current = selected(view, `j.task_id=? AND j.id IN (${latestClaimSubquery})`, [taskId], 32);
  const acknowledgements = selected(view, `j.task_id=? AND j.type='ackCancel' AND EXISTS (
    SELECT 1 FROM collab_journal c WHERE c.task_id=j.task_id AND c.slot_id=j.slot_id AND c.type IN ('claim','handoff')
      AND NOT EXISTS (SELECT 1 FROM collab_journal n WHERE n.task_id=c.task_id AND n.slot_id=c.slot_id AND n.type IN ('claim','handoff') AND n.sequence>c.sequence)
      AND json_extract(c.body,'$.epoch')=json_extract(j.body,'$.claimEpoch'))`, [taskId], 32);
  const accepted = selected(view, "j.task_id=? AND j.type='result' AND json_extract(j.body,'$.disposition')='accepted'", [taskId], 32);
  const cancel = controls.find(record => record.type === 'cancel'), finalized = controls.find(record => record.type === 'finalize');
  const task = { taskId, creator: request.author, state: capturedState, operation: request.operation, taskVersion: 1, version,
    title: body.title, kind: body.kind, responsePolicy: body.responsePolicy, slots: body.slots,
    ...Object.fromEntries(['input', 'target', 'context'].map(key => [key, JSON.parse(body[key])])), source: source(body.source, request.author),
    cancellation: cancel ? { reason: cancel.body.reason, expectedVersion: cancel.body.expectedVersion,
      author: cancel.author, operation: cancel.operation } : null,
    status: finalized ? 'completed' : cancel ? 'cancelRequested' : 'open',
    aggregate: finalized ? { resultIds: finalized.body.resultIds, expectedVersion: finalized.body.expectedVersion,
      content: JSON.parse(finalized.body.content), allowPartial: finalized.body.allowPartial, author: finalized.author,
      operation: finalized.operation,
      disposition: finalized.body.resultIds.length < body.slots.length && body.responsePolicy === 'manual' ? 'partial' : 'complete' } : null };
  const claims = [];
  for (const slot of body.slots) {
    const claim = current.find(record => record.slotId === slot.slotId); if (!claim) continue;
    const completed = accepted.some(record => record.slotId === slot.slotId);
    const acknowledgement = acknowledgements.find(record => record.slotId === slot.slotId && record.body.claimEpoch === claim.body.epoch);
    claims.push({ taskId, slotId: slot.slotId, claimEpoch: claim.body.epoch, taskVersion: 1,
      claimant: claim.type === 'handoff' ? claim.body.assignee : claim.author, runId: claim.type === 'handoff' ? null : claim.body.runId,
      endpointIncarnation: claim.type === 'handoff' ? null : claim.body.endpointIncarnation, claimOpId: claim.operation.opId,
      state: capturedState, operation: claim.operation,
      acknowledgement: acknowledgement?.operation ?? null,
      status: completed ? 'completed' : cancel ? acknowledgement || claim.type === 'handoff' ? 'cancelled' : 'cancelRequested' :
        claim.type === 'handoff' ? 'offered' : 'active' });
  }
  if (cancel && claims.every(claim => ['completed', 'cancelled'].includes(claim.status))) task.status = 'cancelled';
  return { task, claims, acceptedResults: accepted.map(record => resultRecord(record, false)) };
}

/** Indexed current-state projection. Historical claims/messages never enter the task cards. */
export function readCollaborationTasks(view, input = {}) {
  const options = optionsOf(input, ['limit', 'cursor', 'creator', 'eligibleSigner', 'state']);
  const filter = { state: options.state ?? 'all' }, where = ["j.type='request'"], parameters = [];
  if (!['all', 'open', 'closed'].includes(filter.state)) throw new CollaborationError('INVALID_PAGE_OPTIONS');
  if (options.creator !== undefined) { filter.creator = signerId(options.creator); where.push('j.author=?'); parameters.push(filter.creator); }
  if (options.eligibleSigner !== undefined) {
    filter.eligibleSigner = signerId(options.eligibleSigner);
    where.push(`(EXISTS (SELECT 1 FROM json_each(j.body,'$.slots') s,json_each(s.value,'$.eligibleSigners') e WHERE e.value=?) OR
      EXISTS (SELECT 1 FROM collab_journal c WHERE c.task_id=j.task_id AND c.type IN ('claim','handoff')
        AND NOT EXISTS (SELECT 1 FROM collab_journal n WHERE n.task_id=c.task_id AND n.slot_id=c.slot_id AND n.type IN ('claim','handoff') AND n.sequence>c.sequence)
        AND CASE WHEN c.type='handoff' THEN json_extract(c.body,'$.assignee') ELSE c.author END=?))`);
    parameters.push(filter.eligibleSigner, filter.eligibleSigner);
  }
  if (filter.state !== 'all') where.push(`${filter.state === 'open' ? 'NOT ' : ''}EXISTS
    (SELECT 1 FROM collab_journal e WHERE e.task_id=j.task_id AND e.type IN ('cancel','finalize'))`);
  const result = page(view, 'collab.tasks', filter, options, { where: where.join(' AND '), parameters,
    defaultLimit: 8, maximum: 32, budget: TASK_BUDGET, map: request => currentTask(view, request) });
  return { tasks: result.values.map(value => value.task), claims: result.values.flatMap(value => value.claims),
    acceptedResults: result.values.flatMap(value => value.acceptedResults), page: result.page };
}

/** Full result evidence is independent of current cards and remains explicitly pageable. */
export function readCollaborationResults(view, input = {}) {
  const options = optionsOf(input, ['limit', 'cursor', 'taskId', 'slotId', 'disposition']);
  const filter = {}, where = ["j.type='result'"], parameters = [];
  for (const [key, column] of [['taskId', 'task_id'], ['slotId', 'slot_id']]) if (options[key] !== undefined) {
    filter[key] = domainId(options[key]); where.push(`j.${column}=?`); parameters.push(filter[key]);
  }
  if (options.disposition !== undefined) {
    if (!['accepted', 'superseded', 'cancelled'].includes(options.disposition)) throw new CollaborationError('INVALID_PAGE_OPTIONS');
    filter.disposition = options.disposition; where.push("json_extract(j.body,'$.disposition')=?"); parameters.push(filter.disposition);
  }
  const result = page(view, 'collab.results', filter, options, { where: where.join(' AND '), parameters,
    defaultLimit: 16, maximum: 64, budget: EVIDENCE_BUDGET, map: record => resultRecord(record) });
  return { results: result.values, page: result.page };
}
function messages(view, input, query, required) {
  const options = optionsOf(input, ['limit', 'cursor', 'threadId']);
  const filter = {}, where = ["j.type='message'"], parameters = [];
  if (required || options.threadId !== undefined) { filter.threadId = domainId(options.threadId); where.push('j.task_id=?'); parameters.push(filter.threadId); }
  const result = page(view, query, filter, options, { where: where.join(' AND '), parameters,
    defaultLimit: 20, maximum: 64, budget: EVIDENCE_BUDGET, map: messageRecord });
  return { messages: result.values, page: result.page };
}
export const readCollaborationMessages = (view, input = {}) => messages(view, input, 'collab.messages', false);
export const readCollaborationThread = (view, input) => messages(view, input, 'collab.thread', true);

export function readCollaborationTask(view, taskId) {
  domainId(taskId);
  const requests = selected(view, "j.type='request' AND j.task_id=?", [taskId], 1);
  const state = requests.length ? currentTask(view, requests[0]) : { task: null, claims: [], acceptedResults: [] };
  if (!within(sizeOf(state), TASK_BUDGET)) throw new CollaborationError('PAGE_ITEM_TOO_LARGE', 'The current task exceeds the bounded read contract', { taskId });
  const evidence = readCollaborationResults(view, { taskId });
  return { ...state, results: evidence.results, resultsPage: evidence.page };
}

/** Bounded preview: every bounded subsection exposes its own continuation. */
export function readCollaborationSnapshot(view) {
  const current = readCollaborationTasks(view);
  const results = readCollaborationResults(view), conversation = readCollaborationMessages(view);
  return { tasks: current.tasks, claims: current.claims, acceptedResults: current.acceptedResults,
    results: results.results, messages: conversation.messages,
    pages: { tasks: current.page, results: results.page, messages: conversation.page } };
}

export function query(view, name, input) {
  switch(name) {
    case 'collab.snapshot': return readCollaborationSnapshot(view);
    case 'collab.task': return readCollaborationTask(view, input?.taskId);
    case 'collab.interaction': return readCollaborationTask(view, input?.interactionId);
    case 'collab.tasks': return readCollaborationTasks(view, input);
    case 'collab.results': return readCollaborationResults(view, input);
    case 'collab.messages': return readCollaborationMessages(view, input);
    case 'collab.thread': return readCollaborationThread(view, input);
    default: throw new CollaborationError('UNKNOWN_QUERY');
  }
}

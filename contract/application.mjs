/** Application identity and the sole owned-session installation boundary. */
/** @typedef {import('./application-types.mjs').ApplicationSelection} ApplicationSelection */
/** @typedef {import('./application-types.mjs').ApplicationSubmitOptions} ApplicationSubmitOptions */
/** @typedef {import('./application-types.mjs').ApplicationRevisionState} ApplicationRevisionState */
/** @typedef {import('./application-types.mjs').MaterializedApplicationOperation} MaterializedApplicationOperation */
/** @typedef {import('./application-types.mjs').ApplicationOperationInspection} ApplicationOperationInspection */
/** @typedef {import('./application-types.mjs').ApplicationWaitOptions} ApplicationWaitOptions */
/** @typedef {import('./application-types.mjs').ApplicationOperation} ApplicationOperation */
/** @typedef {import('./application-types.mjs').ApplicationOperations} ApplicationOperations */
/** @typedef {import('./application-types.mjs').ApplicationEvents} ApplicationEvents */
/** @typedef {import('./application-types.mjs').ApplicationView} ApplicationView */
/**
 * `any` by default: each query answers its own shape, and a caller that names none reads it as is.
 * @template [QueryResult=any]
 * @template [Parameter=unknown]
 * @typedef {import('./application-types.mjs').ApplicationReadView<QueryResult, Parameter>} ApplicationReadView
 */
/** @typedef {import('./application-types.mjs').ApplicationChange} ApplicationChange */
/** @typedef {import('./application-types.mjs').ApplicationChangeOptions} ApplicationChangeOptions */
/** @typedef {import('./application-types.mjs').ApplicationStatus} ApplicationStatus */
/** @typedef {import('./application-types.mjs').ApplicationTopicUpdate} ApplicationTopicUpdate */
/**
 * @template [Program=unknown]
 * @template [QueryResult=any]
 * @template [Parameter=unknown]
 * @typedef {import('./application-types.mjs').ApplicationBackend<Program, QueryResult, Parameter>} ApplicationBackend
 */
/** @typedef {import('./application-types.mjs').ApplicationBinding} ApplicationBinding */
export class ApplicationError extends Error {
  /** @readonly @type {string} */ code;
  /** @param {string} code @param {string} message */
  constructor(code, message) { super(message); this.name = 'ApplicationError'; this.code = code; }
}
/** @type {(code: string, message: string) => never} */
const fail = (code, message) => { throw new ApplicationError(code, message); };
/** @param {unknown} value @returns {ApplicationSelection} */
export function applicationSelection(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('id' in value) ||
      typeof value.id !== 'string' || !/^[0-9a-f]{64}$/.test(value.id) || Object.keys(value).some(key => key !== 'id'))
    fail('invalid_application', 'Application selection requires its stable 32-byte identity');
  return Object.freeze({ id: value.id });
}
/** @param {ApplicationSelection} selection @param {ApplicationBackend} [initial] @returns {ApplicationBinding} */
export function createApplicationBinding(selection, initial) {
  const selected = applicationSelection(selection);
  /** @type {ApplicationBackend | undefined} */
  let backend;
  /** @type {(backend: ApplicationBackend) => void} */
  let resolveReady;
  /** @type {Promise<ApplicationBackend>} */
  const ready = new Promise(resolve => { resolveReady = resolve; });
  /** @param {ApplicationBackend} value */
  const install = value => {
    if (backend) fail('backend_already_selected', 'The application backend cannot change within a page history');
    if (!value || value.applicationId !== selected.id || typeof value.submit !== 'function' ||
        typeof value.readView !== 'function' || typeof value.changes !== 'function' || !value.status ||
        typeof value.onStatus !== 'function' || !value.operations || /** @type {const} */ (['get', 'retry', 'subscribe']).some(key => typeof value.operations[key] !== 'function'))
      fail('invalid_backend', 'Install the selected owned application session with durable submission and coherent local reads');
    backend = value;
    resolveReady(value);
  };
  if (initial) install(initial);
  return Object.freeze({ selection: selected, get available() { return !!backend; }, get backend() {
    if (!backend) fail('backend_unavailable', 'Install this page\'s selected application backend before accessing application data');
    return backend;
  }, ready: () => ready, install });
}
/** @param {unknown} value */
export function assertApplicationTopic(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/.test(value)) fail('invalid_topic', 'Invalid application topic');
  return value;
}
/** @param {unknown} value */
export function assertApplicationOperationId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/.test(value)) fail('invalid_operation_id', 'A stable operationId is required');
  return value;
}
/** @param {readonly string[]} [topics] @returns {readonly string[] | null} */
export function applicationFilter(topics) {
  if (topics === undefined) return null;
  if (!Array.isArray(topics) || topics.length > 128) fail('invalid_filter', 'topics must be a bounded list');
  return [...new Set(topics.map(assertApplicationTopic))].sort();
}
/**
 * @param {ApplicationEvents} events
 * @param {{ readonly messageId: string, readonly text: string, readonly inReplyTo?: string }} message
 * @param {ApplicationSubmitOptions} [options]
 */
export function publishConversation(events, message, options) {
  assertApplicationOperationId(message?.messageId);
  if (typeof message?.text !== 'string' || !message.text.trim() || message.text.length > 32_768) fail('invalid_message', 'Conversation text must be nonempty and bounded');
  if (message.inReplyTo !== undefined) assertApplicationOperationId(message.inReplyTo);
  return events.publish('conversation', { type: 'message.posted', version: 1, messageId: message.messageId,
    text: message.text, ...(message.inReplyTo === undefined ? {} : { inReplyTo: message.inReplyTo }) }, options);
}

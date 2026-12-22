/** Public page host metadata and browser composition contract. */
import { isWellFormedUnicode } from './paths.mjs';
export { assertFilePath } from './paths.mjs';
export { RESOURCE_LIMITS } from './limits.mjs';
/** @typedef {import('./wire.mjs').WireContracts} WireContracts */
/** @typedef {import('./index-types.mjs').Json} Json */
/** @typedef {import('./index-types.mjs').ValidationIssue} ValidationIssue */
/** @typedef {import('./index-types.mjs').PublicError} PublicError */
/** @typedef {import('./index-types.mjs').ErrorResponse} ErrorResponse */
/** @typedef {import('./index-types.mjs').Role} Role */
/** @typedef {import('./index-types.mjs').AgentRegistration} AgentRegistration */
/** @typedef {import('./index-types.mjs').AgentPageCreate} AgentPageCreate */
/** @typedef {import('./index-types.mjs').ServiceDescriptor} ServiceDescriptor */
/** @typedef {import('./index-types.mjs').RuntimeErrorEntry} RuntimeErrorEntry */
/** @typedef {import('./index-types.mjs').RuntimeErrors} RuntimeErrors */
/** @typedef {import('./index-types.mjs').RuntimeLocalEventMap} RuntimeLocalEventMap */
/** @typedef {import('./index-types.mjs').PublicationAsset} PublicationAsset */
/** @typedef {import('./index-types.mjs').RuntimeArtifactFeatures} RuntimeArtifactFeatures */
/** @typedef {import('./index-types.mjs').PublicationUpdatePhase} PublicationUpdatePhase */
/** @typedef {import('./index-types.mjs').PublicationUpdate} PublicationUpdate */
/**
 * @template [T=Record<string, unknown>]
 * @typedef {import('./index-types.mjs').SlotContext<T>} SlotContext
 */
/**
 * @template [T=Record<string, unknown>]
 * @typedef {import('./index-types.mjs').SlotModule<T>} SlotModule
 */
/**
 * @template [T=Record<string, unknown>]
 * @typedef {import('./index-types.mjs').MountSlotOptions<T>} MountSlotOptions
 */
/** @typedef {import('./index-types.mjs').MountedSlot} MountedSlot */
/** @typedef {import('./index-types.mjs').FacetDescriptor} FacetDescriptor */
/** @typedef {import('./index-types.mjs').FacetsManifest} FacetsManifest */
/** @typedef {import('./index-types.mjs').FacetBindingSource} FacetBindingSource */
/**
 * @template [T=Record<string, unknown>]
 * @typedef {import('./index-types.mjs').MountFacetsOptions<T>} MountFacetsOptions
 */
/** @typedef {import('./index-types.mjs').MountedFacets} MountedFacets */
/** @typedef {import('./index-types.mjs').PublicationManifest} PublicationManifest */
/** @typedef {import('./index-types.mjs').ParanoiaNotice} ParanoiaNotice */
/** @typedef {import('./index-types.mjs').RuntimeBootHints} RuntimeBootHints */
/** @typedef {import('./index-types.mjs').BranchRuntimeInfo} BranchRuntimeInfo */
/** @typedef {import('./index-types.mjs').RuntimeConfiguration} RuntimeConfiguration */
/** @typedef {import('./index-types.mjs').SensorKind} SensorKind */
/** @typedef {import('./index-types.mjs').ResourcePhase} ResourcePhase */
/** @typedef {import('./index-types.mjs').RegisteredSensorOptions} RegisteredSensorOptions */
/** @typedef {import('./index-types.mjs').RegisteredSensorHandle} RegisteredSensorHandle */
/** @typedef {import('./index-types.mjs').RegisteredSensorStatus} RegisteredSensorStatus */
/** @typedef {import('./index-types.mjs').SensorStatus} SensorStatus */
/** @typedef {import('./index-types.mjs').WakeLockOptions} WakeLockOptions */
/** @typedef {import('./index-types.mjs').WakeLockLease} WakeLockLease */
/** @typedef {import('./index-types.mjs').SharedPayload} SharedPayload */
/** @typedef {import('./index-types.mjs').RuntimeShareTarget} RuntimeShareTarget */
/** @typedef {import('./index-types.mjs').NotificationStatus} NotificationStatus */
/** @typedef {import('./index-types.mjs').RuntimeNotifications} RuntimeNotifications */
/** @typedef {import('./index-types.mjs').Capability} Capability */
/** @typedef {import('./index-types.mjs').CapabilityReport} CapabilityReport */
/** @typedef {import('./index-types.mjs').InstallationStatus} InstallationStatus */
/** @typedef {import('./index-types.mjs').RuntimeLocalCopy} RuntimeLocalCopy */
/** @typedef {import('./index-types.mjs').RuntimeInstallation} RuntimeInstallation */
/** @typedef {import('./index-types.mjs').AgentLiveStatus} AgentLiveStatus */
/** @typedef {import('./index-types.mjs').PagePersonEntry} PagePersonEntry */
/** @typedef {import('./index-types.mjs').PageViewerInfo} PageViewerInfo */
/** @typedef {import('./index-types.mjs').PageAgentRoster} PageAgentRoster */
/** @typedef {import('./index-types.mjs').RuntimeChatAttachment} RuntimeChatAttachment */
/** @typedef {import('./index-types.mjs').RuntimeChatMessage} RuntimeChatMessage */
/** @typedef {import('./index-types.mjs').RuntimeChatAsk} RuntimeChatAsk */
/** @typedef {import('./index-types.mjs').RuntimeChatReaction} RuntimeChatReaction */
/** @typedef {import('./index-types.mjs').RuntimeChatGroup} RuntimeChatGroup */
/** @typedef {import('./index-types.mjs').RuntimeChatStream} RuntimeChatStream */
/** @typedef {import('./index-types.mjs').RuntimeChatActivity} RuntimeChatActivity */
/** @typedef {import('./index-types.mjs').RuntimeChatRelay} RuntimeChatRelay */
/** @typedef {import('./index-types.mjs').RuntimeChatOptions} RuntimeChatOptions */
/** @typedef {import('./index-types.mjs').RuntimeChatMountOptions} RuntimeChatMountOptions */
/** @typedef {import('./index-types.mjs').RuntimeChatEmbed} RuntimeChatEmbed */
/** @typedef {import('./index-types.mjs').RuntimeChatComposerNotice} RuntimeChatComposerNotice */
/** @typedef {import('./index-types.mjs').RuntimeChatSnapshot} RuntimeChatSnapshot */
/** @typedef {import('./index-types.mjs').RuntimeChat} RuntimeChat */
/** @typedef {import('./index-types.mjs').RuntimePageOptionsSection} RuntimePageOptionsSection */
/** @typedef {import('./index-types.mjs').RuntimePageOptionsStatus} RuntimePageOptionsStatus */
/** @typedef {import('./index-types.mjs').RuntimeHostUiOptions} RuntimeHostUiOptions */
/** @typedef {import('./index-types.mjs').RuntimeHostUi} RuntimeHostUi */
/** @typedef {import('./index-types.mjs').HostedMcpConnectInput} HostedMcpConnectInput */
/** @typedef {import('./index-types.mjs').RuntimeAgents} RuntimeAgents */
/** @typedef {import('./index-types.mjs').RuntimeBroadcastEntry} RuntimeBroadcastEntry */
/** @typedef {import('./index-types.mjs').RuntimeBroadcasts} RuntimeBroadcasts */
/** @typedef {import('./index-types.mjs').HostServices} HostServices */
/** @typedef {import('./index-types.mjs').RuntimeServices} RuntimeServices */
/** @typedef {import('./index-types.mjs').RuntimePerf} RuntimePerf */
/** @typedef {import('./index-types.mjs').RuntimeApi} RuntimeApi */
/** @typedef {import('./index-types.mjs').Contracts} Contracts */
/** @typedef {import('./index-types.mjs').JsonSchema} JsonSchema */

export const CONTRACT_VERSION = 3;
export const CORE_RELEASE = '0.3.0-rc.17';
/** @type {readonly Role[]} */
export const ROLES = Object.freeze(['owner', 'guest', 'display']);
const string = { type: 'string' }, integer = { type: 'integer', minimum: 0 };
/** @param {Record<string, JsonSchema>} properties @param {string[]} [required] @param {boolean} [additionalProperties] */
const object = (properties, required = [], additionalProperties = false) => ({ type: 'object', properties, required, additionalProperties });
/** @param {JsonSchema} schema */
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const application = object({ id: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, ['id']);
const pageId = { type: 'string', pattern: '^[a-z2-7]{12}$' }, agentId = { type: 'string', pattern: '^ag_[a-z2-7]{26}$' };
const email = { type: 'string', maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' };
/** Post-quantum ML-KEM-768 key-wrap public key (1184 bytes, lowercase hex). */
const wrapPublicKey = { type: 'string', pattern: '^[0-9a-f]{2368}$' };
const agentHandle = { type: 'string', minLength: 2, maxLength: 32, pattern: '^[a-z][a-z0-9_-]{1,31}$' };
const agentBio = { type: 'string', maxLength: 160 };
const publicKey = { type: 'string', pattern: '^[A-Za-z0-9_-]{2602}[AEIMQUYcgkosw048]$' };
/** Chronolog content hashes and log identifiers are lowercase hex. */
const hexKey = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const error = object({ code: string, message: string, details: {} }, ['code', 'message'], true);
const pageAgent = object({
  id: string,
  handle: agentHandle,
  bio: agentBio,
  public_key: string,
  kind: { enum: ['workspace', 'hosted-mcp'] },
  is_primary: { type: 'boolean' },
  granted_at: integer,
}, ['id', 'handle', 'bio', 'public_key', 'kind', 'is_primary'], true);
const pageSubdomain = { type: 'string', minLength: 3, maxLength: 45, pattern: '^[a-z0-9](?:[a-z0-9-]{1,43}[a-z0-9])$' };
const pageIcon = { type: 'string', minLength: 1, maxLength: 512 };
const pageThemeColor = { type: 'string', minLength: 3, maxLength: 32, pattern: '^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30})$' };
/** @type {Readonly<Record<keyof WireContracts, JsonSchema>>} */
export const schemas = Object.freeze({
  agentRegistration: object({ owner: email, handle: agentHandle, bio: agentBio, publicKey, wrapKey: wrapPublicKey }, ['owner', 'handle', 'publicKey', 'wrapKey']),
  agentJoin: object({ code: { type: 'string', minLength: 1, maxLength: 128 }, handle: agentHandle, bio: agentBio, publicKey, wrapKey: wrapPublicKey }, ['code', 'handle', 'publicKey', 'wrapKey']),
  agentProfileUpdate: object({ handle: agentHandle, bio: agentBio }, []),
  agentCredential: object({ id: agentId, handle: agentHandle, bio: agentBio, token: { type: 'string', pattern: '^ta_[a-z2-7]{32}$' },
    account_state: { enum: ['unclaimed', 'claimed'] } }, ['id', 'handle', 'token'], true),
  agentPageCreate: object({ name: { type: 'string', minLength: 1, maxLength: 200 }, slug: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-z0-9][a-z0-9._-]{0,63}$' }, mode: { enum: ['interactive', 'dashboard'] }, role: { enum: ['participant', 'operator'] }, application, subdomain: pageSubdomain, semantic_subdomain: { type: 'boolean' }, icon: pageIcon, theme_color: pageThemeColor, agent_handle: agentHandle, agent_bio: agentBio }),
  pageForkRequest: object({ requestId: { type: 'string', pattern: '^[A-Za-z0-9-]{8,96}$' },
    name: { type: 'string', minLength: 1, maxLength: 100 }, description: { type: 'string', maxLength: 240 },
    mode: { enum: ['closed', 'open'] }, announce: { type: 'boolean' }, publicRead: { type: 'boolean' },
    // A public fork's guests may write; the source page seals that into the copy's seed (never sent to the host)
    publicWrite: { type: 'boolean' }, keepParentWriters: { type: 'boolean' },
    lifetime: { enum: ['ephemeral', 'ad_hoc'] }, starter: { enum: ['clean', 'state', 'follow'] },
    transitory: { type: 'boolean' }, visibility: { enum: ['open', 'closed'] },
    participantCap: { type: 'integer', minimum: 2, maximum: 64 },
    style: object({
      wallpaper: { type: 'string', maxLength: 64 },
      accent: { type: 'string', maxLength: 32 },
      theme: { enum: ['system', 'light', 'dark'] },
      chrome: { enum: ['glass', 'crisp', 'retro'] },
    }, []) }, ['requestId', 'name', 'mode', 'announce', 'keepParentWriters']),
  pageForkHandoff: object({ requestId: { type: 'string', pattern: '^[A-Za-z0-9-]{8,96}$' },
    sourceOrigin: string, parentLogId: hexKey, mode: { enum: ['closed', 'open'] }, label: { type: 'string', maxLength: 100 }, description: { type: 'string', maxLength: 240 },
    publicRead: { type: 'boolean' }, keepParentWriters: { type: 'boolean' },
    lifetime: { enum: ['ephemeral', 'ad_hoc'] }, starter: { enum: ['clean', 'state', 'follow'] }, parentUrl: string }, ['requestId', 'sourceOrigin', 'parentLogId', 'mode', 'label', 'keepParentWriters', 'lifetime', 'starter']),
  pageForkAllocation: object({ id: pageId, name: string, page_url: string, open_url: string, bare_url: string, invite_url: string, application,
    lifetime: { enum: ['ephemeral', 'ad_hoc'] }, expires_at: nullable({ type: 'integer' }),
    transitory: { type: 'boolean' }, visibility: { enum: ['open', 'closed'] }, participantCap: nullable({ type: 'integer' }),
    forkHandoff: { $ref: '#/$defs/pageForkHandoff' } }, ['id', 'name', 'page_url', 'application'], true),
  pageAgent,
  pageAgentRoster: object({
    primary_agent_id: nullable(string),
    agents: { type: 'array', maxItems: 64, items: { $ref: '#/$defs/pageAgent' } },
  }, ['primary_agent_id', 'agents'], true),
  // A listed page whose details are momentarily unavailable has null name, page_url and application.
  agentPage: object({ id: pageId, name: nullable(string), subdomain: nullable(pageSubdomain), page_url: nullable(string), bare_url: nullable(string), fallback_page_url: nullable(string), scopes: { type: 'array', items: string, maxItems: 16 },
    application: { anyOf: [application, { type: 'null' }] }, lifetime: string,
    primary_agent_id: nullable(string), is_primary: { type: 'boolean' },
    agents: { type: 'array', maxItems: 64, items: { $ref: '#/$defs/pageAgent' } } }, ['id', 'page_url', 'application'], true),
  agentPageList: object({ pages: { type: 'array', maxItems: 100, items: { $ref: '#/$defs/agentPage' } },
    next_cursor: { anyOf: [string, { type: 'null' }] }, total: { type: 'integer', minimum: 0 } }, ['pages'], true),
  serviceDescriptor: object({ contract: { const: 3 }, core_release: string, limits: { type: 'object' }, attestationKey: { anyOf: [{ type: 'string', pattern: '^[0-9a-f]{3904}$' }, { type: 'null' }] } }, ['contract', 'core_release', 'limits', 'attestationKey']),
  objectResponse: { type: 'object' }, error, errorResponse: object({ error }, ['error']),
});

export const schemaDocument = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://tendriller.dev/contract/v3.json",
  title: "Tendriller public contract v3",
  $defs: schemas,
});

/** Validate the JSON Schema subset used above. Unknown fields are rejected only
 * where a schema says so; event data and application state remain extensible.
 * @param {JsonSchema} schema @param {unknown} value @param {string} [path] @param {number} [depth]
 * @returns {ValidationIssue[]} */
export function validateSchema(schema, value, path = "$", depth = 0) {
  // Recursive JSON schemas must reject cycles and excessively nested input, not
  // exhaust the stack before a caller can return a normal validation error.
  if (depth > 128) return [{ path, message: "Maximum validation depth exceeded" }];
  /** @type {ValidationIssue[]} */
  const issues = [];
  /** @param {string} message */
  const issue = message => issues.push({ path, message });
  if (schema.$ref) {
    const name = /^#\/\$defs\/([A-Za-z0-9]+)$/.exec(schema.$ref)?.[1];
    if (!name || !Object.hasOwn(schemas, name)) throw new TypeError(`Unknown contract reference: ${schema.$ref}`);
    issues.push(...validateSchema(schemas[/** @type {keyof WireContracts} */ (name)], value, path, depth + 1));
  }
  if (schema.anyOf) {
    const alternatives = schema.anyOf.map(s => validateSchema(s, value, path, depth + 1));
    if (alternatives.every(a => a.length)) issues.push(...alternatives.sort((a, b) => a.length - b.length)[0]);
  }
  if (Object.hasOwn(schema, "const") && value !== schema.const) issue(`Expected ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) issue(`Expected one of ${schema.enum.map(v => JSON.stringify(v)).join(", ")}`);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const valid = types.some(type => type === "object" ? value !== null && typeof value === "object" && !Array.isArray(value)
      : type === "array" ? Array.isArray(value) : type === "null" ? value === null
      : type === "integer" ? Number.isSafeInteger(value)
      : type === "number" ? typeof value === "number" && Number.isFinite(value) : typeof value === type);
    if (!valid) { issue(`Expected ${types.join(" or ")}`); return issues; }
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) issue(`Minimum length is ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) issue(`Maximum length is ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) issue("Value does not match the required format");
    if (schema["x-well-formed-unicode"] && !isWellFormedUnicode(value)) issue("Value must contain well-formed Unicode");
    if (schema["x-canonical-nfc"] && value.normalize("NFC") !== value) issue("Value must use canonical Unicode NFC");
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) issue(`Minimum is ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) issue(`Maximum is ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) issue(`Minimum number of items is ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) issue(`Maximum number of items is ${schema.maxItems}`);
    const { items } = schema;
    if (items) value.forEach((v, i) => issues.push(...validateSchema(items, v, `${path}[${i}]`, depth + 1)));
  } else if (value !== null && typeof value === "object") {
    if (schema.maxProperties !== undefined && Object.keys(value).length > schema.maxProperties) issue(`Maximum number of properties is ${schema.maxProperties}`);
    if (schema.propertyNames) for (const key of Object.keys(value)) issues.push(...validateSchema(schema.propertyNames, key, `${path}.${key}`, depth + 1));
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) issues.push({ path: `${path}.${key}`, message: "Required field" });
    for (const [key, v] of Object.entries(value)) {
      if (["__proto__", "constructor", "prototype"].includes(key)) { issues.push({ path: `${path}.${key}`, message: "Reserved key" }); continue; }
      const child = schema.properties?.[key];
      if (child) issues.push(...validateSchema(child, v, `${path}.${key}`, depth + 1));
      else if (schema.additionalProperties === false) issues.push({ path: `${path}.${key}`, message: "Unknown field" });
      else if (typeof schema.additionalProperties === "object") issues.push(...validateSchema(schema.additionalProperties, v, `${path}.${key}`, depth + 1));
    }
  }
  return issues;
}

/** @param {keyof WireContracts} name @param {unknown} value */
export function validate(name, value) {
  if (!Object.hasOwn(schemas, name)) throw new TypeError(`Unknown contract schema: ${name}`);
  const issues = validateSchema(schemas[name], value);
  return issues;
}

export class ContractError extends TypeError {
  /** @param {ValidationIssue[]} issues */
  constructor(issues) {
    super(issues.map(i => `${i.path}: ${i.message}`).join("; "));
    this.name = "ContractError";
    /** @type {"bad_request"} */
    this.code = "bad_request";
    this.issues = issues;
  }
}

/**
 * @template {keyof WireContracts} K
 * @param {K} name @param {unknown} value
 * @returns {WireContracts[K]}
 */
export function assertValid(name, value) {
  const issues = validate(name, value);
  if (issues.length) throw new ContractError(issues);
  return /** @type {WireContracts[K]} */ (value);
}

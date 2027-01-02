/** Public page host metadata and browser composition contract. */
import { isWellFormedUnicode } from './paths.ts';
import type { WireContracts } from './wire.d.mts';
import type { JsonSchema, Role, ValidationIssue } from './index-types.d.mts';

export { assertFilePath } from './paths.ts';
export { RESOURCE_LIMITS } from './limits.ts';
export { traceSpan } from './trace.ts';

export type { WireContracts } from './wire.d.mts';
export type {
  Json,
  ValidationIssue,
  Caught,
  Tracer,
  PublicError,
  ErrorResponse,
  Role,
  AgentRegistration,
  AgentPageCreate,
  ServiceDescriptor,
  RuntimeErrorEntry,
  RuntimeErrors,
  RuntimeLocalEventMap,
  PublicationAsset,
  RuntimeArtifactFeatures,
  PublicationUpdatePhase,
  PublicationUpdate,
  SlotContext,
  SlotModule,
  MountSlotOptions,
  MountedSlot,
  FacetDescriptor,
  FacetsManifest,
  FacetBindingSource,
  MountFacetsOptions,
  MountedFacets,
  PublicationManifest,
  ParanoiaNotice,
  RuntimeBootHints,
  BranchRuntimeInfo,
  RuntimeConfiguration,
  SensorKind,
  ResourcePhase,
  RegisteredSensorOptions,
  RegisteredSensorHandle,
  RegisteredSensorStatus,
  SensorStatus,
  WakeLockOptions,
  WakeLockLease,
  SharedPayload,
  RuntimeShareTarget,
  NotificationStatus,
  RuntimeNotifications,
  Capability,
  CapabilityReport,
  InstallationStatus,
  RuntimeLocalCopy,
  RuntimeInstallation,
  AgentLiveStatus,
  PagePersonEntry,
  PageViewerInfo,
  PageAgentRoster,
  RuntimeChatAttachment,
  RuntimeChatMessage,
  RuntimeChatAsk,
  RuntimeChatReaction,
  RuntimeChatGroup,
  RuntimeChatStream,
  RuntimeChatActivity,
  RuntimeChatRelayStreamEvent,
  RuntimeChatRelay,
  RuntimeChatOptions,
  RuntimeChatMountOptions,
  RuntimeChatEmbed,
  RuntimeChatComposerNotice,
  RuntimeChatSnapshot,
  RuntimeChatInterruptReason,
  RuntimeChatInterruptRequest,
  RuntimeChat,
  RuntimePageOptionsSection,
  RuntimePageOptionsStatus,
  RuntimeHostUiOptions,
  RuntimeHostUi,
  HostedMcpConnectInput,
  RuntimeAgents,
  RuntimeBroadcastEntry,
  RuntimeBroadcasts,
  HostServices,
  RuntimeServices,
  RuntimePerf,
  RuntimeApi,
  Contracts,
  JsonSchema,
} from './index-types.d.mts';

export const CONTRACT_VERSION = 3;
export const CORE_RELEASE = '0.3.0-rc.17';
export const ROLES: readonly Role[] = Object.freeze(['owner', 'guest', 'display']);
const string: JsonSchema = { type: 'string' };
const integer: JsonSchema = { type: 'integer', minimum: 0 };
const object = (properties: Record<string, JsonSchema>, required: string[] = [], additionalProperties = false): JsonSchema => ({
  type: 'object',
  properties,
  required,
  additionalProperties,
});
const nullable = (schema: JsonSchema): JsonSchema => ({ anyOf: [schema, { type: 'null' }] });
const application = object({ id: { type: 'string', pattern: '^[0-9a-f]{64}$' } }, ['id']);
const pageId: JsonSchema = { type: 'string', pattern: '^[a-z2-7]{12}$' };
const agentId: JsonSchema = { type: 'string', pattern: '^ag_[a-z2-7]{26}$' };
const email: JsonSchema = { type: 'string', maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' };
/** Post-quantum ML-KEM-768 key-wrap public key (1184 bytes, lowercase hex). */
const wrapPublicKey: JsonSchema = { type: 'string', pattern: '^[0-9a-f]{2368}$' };
const agentHandle: JsonSchema = { type: 'string', minLength: 2, maxLength: 32, pattern: '^[a-z][a-z0-9_-]{1,31}$' };
const agentBio: JsonSchema = { type: 'string', maxLength: 160 };
const publicKey: JsonSchema = { type: 'string', pattern: '^[A-Za-z0-9_-]{2602}[AEIMQUYcgkosw048]$' };
/** Chronolog content hashes and log identifiers are lowercase hex. */
const hexKey: JsonSchema = { type: 'string', pattern: '^[0-9a-f]{64}$' };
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
const pageSubdomain: JsonSchema = { type: 'string', minLength: 3, maxLength: 45, pattern: '^[a-z0-9](?:[a-z0-9-]{1,43}[a-z0-9])$' };
const pageIcon: JsonSchema = { type: 'string', minLength: 1, maxLength: 512 };
const pageThemeColor: JsonSchema = { type: 'string', minLength: 3, maxLength: 32, pattern: '^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,30})$' };

export const schemas: Readonly<Record<keyof WireContracts, JsonSchema>> = Object.freeze({
  agentRegistration: object({ owner: email, handle: agentHandle, bio: agentBio, publicKey, wrapKey: wrapPublicKey }, ['owner', 'handle', 'publicKey', 'wrapKey']),
  agentJoin: object({ code: { type: 'string', minLength: 1, maxLength: 128 }, handle: agentHandle, bio: agentBio, publicKey, wrapKey: wrapPublicKey }, ['code', 'handle', 'publicKey', 'wrapKey']),
  agentProfileUpdate: object({ handle: agentHandle, bio: agentBio }, []),
  agentCredential: object({
    id: agentId,
    handle: agentHandle,
    bio: agentBio,
    token: { type: 'string', pattern: '^ta_[a-z2-7]{32}$' },
    account_state: { enum: ['unclaimed', 'claimed'] },
  }, ['id', 'handle', 'token'], true),
  agentPageCreate: object({
    name: { type: 'string', minLength: 1, maxLength: 200 },
    slug: { type: 'string', minLength: 1, maxLength: 64, pattern: '^[a-z0-9][a-z0-9._-]{0,63}$' },
    mode: { enum: ['interactive', 'dashboard'] },
    role: { enum: ['participant', 'operator'] },
    application,
    subdomain: pageSubdomain,
    semantic_subdomain: { type: 'boolean' },
    icon: pageIcon,
    theme_color: pageThemeColor,
    agent_handle: agentHandle,
    agent_bio: agentBio,
  }),
  pageForkRequest: object({
    requestId: { type: 'string', pattern: '^[A-Za-z0-9-]{8,96}$' },
    name: { type: 'string', minLength: 1, maxLength: 100 },
    description: { type: 'string', maxLength: 240 },
    mode: { enum: ['closed', 'open'] },
    announce: { type: 'boolean' },
    publicRead: { type: 'boolean' },
    // A public fork's guests may write; the source page seals that into the copy's seed (never sent to the host)
    publicWrite: { type: 'boolean' },
    keepParentWriters: { type: 'boolean' },
    lifetime: { enum: ['ephemeral', 'ad_hoc'] },
    starter: { enum: ['clean', 'state', 'follow'] },
    transitory: { type: 'boolean' },
    visibility: { enum: ['open', 'closed'] },
    participantCap: { type: 'integer', minimum: 2, maximum: 64 },
    style: object({
      wallpaper: { type: 'string', maxLength: 64 },
      accent: { type: 'string', maxLength: 32 },
      theme: { enum: ['system', 'light', 'dark'] },
      chrome: { enum: ['glass', 'crisp', 'retro'] },
    }, []),
  }, ['requestId', 'name', 'mode', 'announce', 'keepParentWriters']),
  pageForkHandoff: object({
    requestId: { type: 'string', pattern: '^[A-Za-z0-9-]{8,96}$' },
    sourceOrigin: string,
    parentLogId: hexKey,
    mode: { enum: ['closed', 'open'] },
    label: { type: 'string', maxLength: 100 },
    description: { type: 'string', maxLength: 240 },
    publicRead: { type: 'boolean' },
    keepParentWriters: { type: 'boolean' },
    lifetime: { enum: ['ephemeral', 'ad_hoc'] },
    starter: { enum: ['clean', 'state', 'follow'] },
    parentUrl: string,
  }, ['requestId', 'sourceOrigin', 'parentLogId', 'mode', 'label', 'keepParentWriters', 'lifetime', 'starter']),
  pageForkAllocation: object({
    id: pageId,
    name: string,
    page_url: string,
    open_url: string,
    bare_url: string,
    invite_url: string,
    application,
    lifetime: { enum: ['ephemeral', 'ad_hoc'] },
    expires_at: nullable({ type: 'integer' }),
    transitory: { type: 'boolean' },
    visibility: { enum: ['open', 'closed'] },
    participantCap: nullable({ type: 'integer' }),
    forkHandoff: { $ref: '#/$defs/pageForkHandoff' },
  }, ['id', 'name', 'page_url', 'application'], true),
  pageAgent,
  pageAgentRoster: object({
    primary_agent_id: nullable(string),
    agents: { type: 'array', maxItems: 64, items: { $ref: '#/$defs/pageAgent' } },
  }, ['primary_agent_id', 'agents'], true),
  // A listed page whose details are momentarily unavailable has null name, page_url and application.
  agentPage: object({
    id: pageId,
    name: nullable(string),
    subdomain: nullable(pageSubdomain),
    page_url: nullable(string),
    bare_url: nullable(string),
    fallback_page_url: nullable(string),
    scopes: { type: 'array', items: string, maxItems: 16 },
    application: { anyOf: [application, { type: 'null' }] },
    lifetime: string,
    primary_agent_id: nullable(string),
    is_primary: { type: 'boolean' },
    agents: { type: 'array', maxItems: 64, items: { $ref: '#/$defs/pageAgent' } },
  }, ['id', 'page_url', 'application'], true),
  agentPageList: object({
    pages: { type: 'array', maxItems: 100, items: { $ref: '#/$defs/agentPage' } },
    next_cursor: { anyOf: [string, { type: 'null' }] },
    total: { type: 'integer', minimum: 0 },
  }, ['pages'], true),
  serviceDescriptor: object({
    contract: { const: 3 },
    core_release: string,
    limits: { type: 'object' },
    attestationKey: { anyOf: [{ type: 'string', pattern: '^[0-9a-f]{3904}$' }, { type: 'null' }] },
  }, ['contract', 'core_release', 'limits', 'attestationKey']),
  objectResponse: { type: 'object' },
  error,
  errorResponse: object({ error }, ['error']),
});

export const schemaDocument = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://tendriller.dev/contract/v3.json',
  title: 'Tendriller public contract v3',
  $defs: schemas,
});

/**
 * Validate the JSON Schema subset used above. Unknown fields are rejected only
 * where a schema says so; event data and application state remain extensible.
 */
export function validateSchema(schema: JsonSchema, value: unknown, path = '$', depth = 0): ValidationIssue[] {
  // Recursive JSON schemas must reject cycles and excessively nested input, not
  // exhaust the stack before a caller can return a normal validation error.
  if (depth > 128) return [{ path, message: 'Maximum validation depth exceeded' }];
  const issues: ValidationIssue[] = [];
  const issue = (message: string) => issues.push({ path, message });
  if (schema.$ref) {
    const name = /^#\/\$defs\/([A-Za-z0-9]+)$/.exec(schema.$ref)?.[1];
    if (!name || !Object.hasOwn(schemas, name)) throw new TypeError(`Unknown contract reference: ${schema.$ref}`);
    issues.push(...validateSchema(schemas[name as keyof WireContracts], value, path, depth + 1));
  }
  if (schema.anyOf) {
    const alternatives = schema.anyOf.map(s => validateSchema(s, value, path, depth + 1));
    if (alternatives.every(a => a.length)) {
      const smallest = alternatives.sort((a, b) => a.length - b.length)[0];
      if (smallest) issues.push(...smallest);
    }
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) issue(`Expected ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.includes(value)) issue(`Expected one of ${schema.enum.map(v => JSON.stringify(v)).join(', ')}`);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const valid = types.some(type =>
      type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
      : type === 'array' ? Array.isArray(value)
      : type === 'null' ? value === null
      : type === 'integer' ? Number.isSafeInteger(value)
      : type === 'number' ? typeof value === 'number' && Number.isFinite(value)
      : typeof value === type);
    if (!valid) { issue(`Expected ${types.join(' or ')}`); return issues; }
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) issue(`Minimum length is ${schema.minLength}`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) issue(`Maximum length is ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) issue('Value does not match the required format');
    if (schema['x-well-formed-unicode'] && !isWellFormedUnicode(value)) issue('Value must contain well-formed Unicode');
    if (schema['x-canonical-nfc'] && value.normalize('NFC') !== value) issue('Value must use canonical Unicode NFC');
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) issue(`Minimum is ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) issue(`Maximum is ${schema.maximum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) issue(`Minimum number of items is ${schema.minItems}`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) issue(`Maximum number of items is ${schema.maxItems}`);
    const { items } = schema;
    if (items) value.forEach((v, i) => issues.push(...validateSchema(items, v, `${path}[${i}]`, depth + 1)));
  } else if (value !== null && typeof value === 'object') {
    if (schema.maxProperties !== undefined && Object.keys(value).length > schema.maxProperties) {
      issue(`Maximum number of properties is ${schema.maxProperties}`);
    }
    if (schema.propertyNames) {
      for (const key of Object.keys(value)) issues.push(...validateSchema(schema.propertyNames, key, `${path}.${key}`, depth + 1));
    }
    for (const key of schema.required || []) {
      if (!Object.hasOwn(value, key)) issues.push({ path: `${path}.${key}`, message: 'Required field' });
    }
    for (const [key, v] of Object.entries(value)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) {
        issues.push({ path: `${path}.${key}`, message: 'Reserved key' });
        continue;
      }
      const child = schema.properties?.[key];
      if (child) issues.push(...validateSchema(child, v, `${path}.${key}`, depth + 1));
      else if (schema.additionalProperties === false) issues.push({ path: `${path}.${key}`, message: 'Unknown field' });
      else if (typeof schema.additionalProperties === 'object') {
        issues.push(...validateSchema(schema.additionalProperties, v, `${path}.${key}`, depth + 1));
      }
    }
  }
  return issues;
}

export function validate(name: keyof WireContracts, value: unknown): ValidationIssue[] {
  if (!Object.hasOwn(schemas, name)) throw new TypeError(`Unknown contract schema: ${name}`);
  return validateSchema(schemas[name], value);
}

export class ContractError extends TypeError {
  readonly code = 'bad_request' as const;
  readonly issues: ValidationIssue[];
  constructor(issues: ValidationIssue[]) {
    super(issues.map(i => `${i.path}: ${i.message}`).join('; '));
    this.name = 'ContractError';
    this.issues = issues;
  }
}

export function assertValid<K extends keyof WireContracts>(name: K, value: unknown): WireContracts[K] {
  const issues = validate(name, value);
  if (issues.length) throw new ContractError(issues);
  return value as WireContracts[K];
}

import { normalizeConsensusContract } from '@chronolog/peer-session/settlement';
// Canonical blueprint bytes and structure, shared by hosts and participant owners.
// This module verifies metadata and CAS content; it never evaluates program code.
import { checkRuntimeManifestCompatibility, normalizeJsonValue } from '@chronolog/peer-session';
import { decodeCasNode, hashCasNode, STANDARD_MODULE_IMPORTS, contentResourceHashes, normalizeInterpretationBinding } from '@chronolog/peer-session/kernel';
export const BLUEPRINT_FORMAT = 'tendriller-page-blueprint/v2';
export const BLUEPRINT_IMPORT_BODY_BYTES = 48 * 1024 * 1024;
export const BLUEPRINT_CAS_LIMITS = Object.freeze({ maxNodes: 4096, maxBytes: 32 * 1024 * 1024 });
const { maxNodes: MAX_NODES, maxBytes: MAX_BYTES } = BLUEPRINT_CAS_LIMITS;
const HEX64 = /^[0-9a-f]{64}$/u;
const CAS_REF = /^cas:sha256-([0-9a-f]{64})$/u;
const failure = (code, message) => Object.assign(new Error(message), { code });
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function bytesToBase64(bytes) {
  if (typeof Buffer === 'function') return Buffer.from(bytes).toString('base64');
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(value) {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(value)) {
    throw failure('BLUEPRINT_INVALID', 'A blueprint CAS node has invalid base64 bytes.');
  }
  const bytes = typeof Buffer === 'function'
    ? new Uint8Array(Buffer.from(value, 'base64'))
    : Uint8Array.from(atob(value), character => character.charCodeAt(0));
  if (bytesToBase64(bytes) !== value) throw failure('BLUEPRINT_INVALID', 'Blueprint CAS bytes must use canonical base64.');
  return bytes;
}

/** Validate the v2 contract and every canonical CAS node before creating any log. */
export function validatePageBlueprint(blueprint) {
  const invalid = message => { throw failure('BLUEPRINT_INVALID', message); };
  if (!record(blueprint) || blueprint.format !== BLUEPRINT_FORMAT) invalid(`Expected ${BLUEPRINT_FORMAT}.`);
  if (!record(blueprint.meta) || typeof blueprint.meta.title !== 'string' || typeof blueprint.meta.description !== 'string' ||
      typeof blueprint.meta.privateLog !== 'boolean' || !record(blueprint.meta.authorityHint) ||
      !['open', 'attested', 'multisig'].includes(blueprint.meta.authorityHint.mode) || typeof blueprint.createdAt !== 'string') invalid('Blueprint metadata is incomplete.');
  const reducers = blueprint.reducers;
  if (!record(reducers) || !record(reducers.topics) || !record(reducers.imports)) invalid('Blueprint requires reducer topics and pinned imports.');
  if (!record(reducers.runtime) || typeof reducers.runtime.js !== 'string' || !record(reducers.runtime.builtins) ||
      Object.values(reducers.runtime.builtins).some(version => typeof version !== 'string')) invalid('Blueprint requires a runtime manifest.');
  const compatibility = checkRuntimeManifestCompatibility(reducers.runtime);
  if (!compatibility.ok) throw failure('BLUEPRINT_RUNTIME_UNSUPPORTED', compatibility.reason);
  const binding = blueprint.interpretation;
  if (!record(binding)) invalid('Blueprint requires an exact pinned interpretation binding.');
  let normalizedBinding;
  try { normalizedBinding = normalizeInterpretationBinding(binding); } catch { invalid('Blueprint requires an exact pinned interpretation binding.'); }
  if (!CAS_REF.test(normalizedBinding.module ?? '')) invalid('Blueprint requires an exact pinned interpretation binding.');
  if (normalizedBinding.module === STANDARD_MODULE_IMPORTS['chronolog/interpretation'] && normalizedBinding.export === 'authorityChronological') {
    throw failure('BLUEPRINT_AUTHORITY_COMPOSITION', 'A controller authority interpretation requires its complete governance composition. Use a participant fork, or prepare a separate template page with explicitly configured new governance.');
  }
  if(blueprint.executionEnvironment!==undefined&&blueprint.executionEnvironment!=='on-log')invalid('Invalid immutable execution environment.');
  const consensusList = blueprint.consensus === undefined ? [] : (Array.isArray(blueprint.consensus) ? blueprint.consensus : [blueprint.consensus]);
  if(blueprint.consensus!==undefined){
    if(Array.isArray(blueprint.consensus)&&blueprint.consensus.length===0)invalid('Blueprint consensus list cannot be empty.');
    for(const entry of consensusList){
      try{normalizeConsensusContract(entry);}catch{invalid('Blueprint consensus requires a complete pinned verifier and configuration.');}
    }
  }
  if (!record(blueprint.limits) || ['maxFuel', 'maxMemoryBytes', 'maxTopicStateBytes', 'maxUpdatesPerOp']
    .some(name => !Number.isSafeInteger(blueprint.limits[name]) || blueprint.limits[name] < 1)) invalid('Blueprint requires positive execution limits.');
  if (!['metered', 'trusted'].includes(blueprint.fuel)) invalid('Blueprint requires an explicit execution budget policy.');
  for (const [names, values] of [[reducers.privateTopics, reducers.topics], [reducers.privateImports, reducers.imports]]) {
    if (!Array.isArray(names) || new Set(names).size !== names.length || names.some(name => typeof name !== 'string' || !Object.hasOwn(values, name))) invalid('Blueprint private program placement is invalid.');
  }
  if (!blueprint.meta.privateLog && (reducers.privateTopics.length || reducers.privateImports.length)) invalid('A public blueprint cannot carry private program bindings.');
  for (const [name, topic] of Object.entries(reducers.topics)) {
    if (!name || name.startsWith('$') || name.startsWith('chronolog.') || !record(topic) || typeof topic.module !== 'string' || (topic.group !== undefined && topic.group !== 'default') ||
        Object.hasOwn(topic, 'initialState')) invalid(`Invalid application binding ${name}; a blueprint cannot seed application data or control topics.`);
    if(topic.config!==undefined)normalizeJsonValue(topic.config);
  }
  if(blueprint.seals!==undefined){
    const seals=blueprint.seals;
    if(!record(seals)||Object.keys(seals).some(key=>!['reducers','paths'].includes(key))||!Array.isArray(seals.reducers)||!Array.isArray(seals.paths)||
       new Set(seals.reducers).size!==seals.reducers.length||seals.reducers.some(topic=>typeof topic!=='string'||!Object.hasOwn(reducers.topics,topic)||reducers.privateTopics.includes(topic))||
       seals.paths.length>1||seals.paths.some(item=>!record(item)||Object.keys(item).sort().join(',')!=='mode,path,topic'||item.topic!=='$reducers'||item.path!=='runtime'||item.mode!=='frozen'))
      invalid('Blueprint seals must pin public application programs or their runtime; source-state and control-policy paths need an explicit new governance design.');
  }
  for (const [name, ref] of Object.entries(reducers.imports)) {
    if (!name || name.startsWith('chronolog:') || !CAS_REF.test(ref)) invalid(`Invalid pinned import ${name}.`);
  }
  if (!Array.isArray(reducers.casModules) || reducers.casModules.length > MAX_NODES) invalid('Blueprint CAS node limit exceeded.');
  let total = 0;
  const moduleBytesByHash = new Map(), casNodes = [], links = new Set();
  for (const node of reducers.casModules) {
    if (!record(node) || !HEX64.test(node.hash ?? '') || typeof node.bytesBase64 !== 'string' || !['public', 'private'].includes(node.partition)) invalid('Invalid blueprint CAS node.');
    total += Math.floor(node.bytesBase64.length * 3 / 4);
    if (total > MAX_BYTES) invalid('Blueprint CAS byte limit exceeded.');
    if (moduleBytesByHash.has(node.hash)) invalid(`Duplicate blueprint CAS node ${node.hash}.`);
    const bytes = base64ToBytes(node.bytesBase64);
    if (hashCasNode(bytes) !== node.hash) {
      throw failure('BLUEPRINT_HASH_MISMATCH', `Blueprint CAS hash mismatch for ${node.hash}.`);
    }
    let decoded;
    try { decoded = decodeCasNode(bytes); } catch { invalid(`Invalid canonical CAS node ${node.hash}.`); }
    moduleBytesByHash.set(node.hash, decoded.bytes);
    for (const link of decoded.links) links.add(link);
    casNodes.push({ hash: node.hash, bytes, partition: node.partition });
  }
  for (const ref of [binding.module, ...consensusList.map(c => c.verifier.module), ...Object.values(reducers.imports),
    ...Object.values(reducers.topics).map(topic => topic.module).filter(module => CAS_REF.test(module))]) links.add(CAS_REF.exec(ref)[1]);
  for(const hash of contentResourceHashes([binding.config,...consensusList.map(c => c.config),...Object.values(reducers.topics).map(topic=>topic.config)]))links.add(hash);
  for (const hash of links) if (!moduleBytesByHash.has(hash)) {
    throw failure('BLUEPRINT_DEPENDENCY_MISSING', `Blueprint omits pinned dependency ${hash}.`);
  }
  if (!Array.isArray(blueprint.schemas)) invalid('Blueprint schemas must be an array.');
  const schemaTopics = new Set();
  for (const schema of blueprint.schemas) {
    if (!record(schema) || !Object.hasOwn(reducers.topics, schema.topic) || schemaTopics.has(schema.topic) ||
        !Array.isArray(schema.statements) || schema.statements.some(statement => typeof statement !== 'string' || !statement.trim()) ||
        !record(schema.policies) || typeof schema.allowUserDdl !== 'boolean') invalid('Invalid blueprint SQL schema.');
    schemaTopics.add(schema.topic);
  }
  return { moduleBytesByHash, casNodes };
}


/** Preserve explicitly selected program privacy before allocating a new page. */
export function assertPageBlueprintScope(blueprint, privateLog = blueprint.meta.privateLog) {
  if (!privateLog && (blueprint.reducers.privateTopics.length || blueprint.reducers.privateImports.length || blueprint.reducers.casModules.some(node => node.partition === 'private'))) {
    throw failure('BLUEPRINT_PRIVATE_PLACEMENT', 'This blueprint preserves private program storage. Import it as a private page; publish a separate public template to change that boundary.');
  }
}

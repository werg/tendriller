import { recreateConsensusContract } from '@chronolog/peer-session/settlement';
// A blueprint carries selected program code/configuration and empty SQL schemas.
// Hidden programs require explicit sharing; rows, history, members and keys stay out.
import { controlFamilyTopic, DEFAULT_KEY_GROUP } from '@chronolog/peer-session';
import {
  collectReducerModuleImports, interpretationBinding, contentResourceHashes,
} from '@chronolog/peer-session/kernel';
import { createPageGenesis } from './admission.mjs';

import { BLUEPRINT_FORMAT, BLUEPRINT_CAS_LIMITS, bytesToBase64, validatePageBlueprint, assertPageBlueprintScope } from '../contract/blueprint-codec.mjs';
export { BLUEPRINT_FORMAT, validatePageBlueprint } from '../contract/blueprint-codec.mjs';
const { maxNodes: MAX_NODES, maxBytes: MAX_BYTES } = BLUEPRINT_CAS_LIMITS;
const failure = (code, message) => Object.assign(new Error(message), { code });
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sameRuntime = (left, right) => left?.js === right?.js &&
  record(left?.builtins) && record(right?.builtins) &&
  Object.keys(left.builtins).length === Object.keys(right.builtins).length &&
  Object.entries(left.builtins).every(([name, version]) => right.builtins[name] === version);

function mergeImports(...maps) {
  const merged = new Map();
  for (const imports of maps) for (const [name, ref] of Object.entries(imports)) {
    if (merged.has(name) && merged.get(name) !== ref) {
      throw failure('BLUEPRINT_IMPORT_BINDING_CONFLICT',
        `Application and interpreter pin different versions of ${name}. Package the interpreter with its own dependencies before exporting.`);
    }
    merged.set(name, ref);
  }
  return Object.fromEntries([...merged].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
}

/** Capture programs at one verified revision; hidden source/configuration requires explicit sharing. */
export async function exportPageBlueprint(session, {
  title = 'Remixed Page', description = '', includeSchema = true, includePublication = true, includePrivatePrograms = false, wasmModule,
} = {}) {
  if (typeof includePrivatePrograms !== 'boolean') throw failure('BLUEPRINT_INVALID', 'includePrivatePrograms must be true or false.');
  if (!session.cas && session.extensions?.call) return session.extensions.call('page.blueprint.export', [
    { title, description, includeSchema, includePublication, includePrivatePrograms },
  ], { timeoutMs: 120_000 });
  const genesis = session.genesis;
  if (!genesis?.initialTopics?.$reducers || !session.cas) {
    throw failure('BLUEPRINT_SOURCE_INVALID', 'Export a blueprint from the page owner with its verified genesis and public code available.');
  }
  const consensusStates = session.admission?.consensusPartitions?.() ?? [];
  const view = await session.readView({ provisional: false });
  try {
    const currentConsensusStates = session.admission?.consensusPartitions?.() ?? [];
    if(JSON.stringify(consensusStates)!==JSON.stringify(currentConsensusStates))throw failure('BLUEPRINT_SOURCE_CHANGED','The source policy changed while exporting. Export the blueprint again.');
    if(consensusStates.some(s => !s.ready))throw failure('BLUEPRINT_CONSENSUS_UNAVAILABLE','The current consensus policy is awaiting its verified frontier. Synchronize before exporting.');
    const consensusContracts = consensusStates.map(s => s.contract);
    const consensus = consensusContracts.length === 0 ? undefined : (consensusContracts.length === 1 ? consensusContracts[0] : consensusContracts);
    const publicReducers = await view.topic('$reducers');
    if (publicReducers.topics?.$authority || publicReducers.topics?.$outbox) {
      throw failure('BLUEPRINT_AUTHORITY_COMPOSITION', 'This page has a pinned controller authority or message delivery composition. Use a participant fork to preserve its governance, or prepare a separate template page with explicitly configured new governance.');
    }
    const keys = genesis.privateLog ? await view.topic('$keys') : null;
    if (Object.keys(keys?.groups ?? {}).some(group => group !== 'default')) {
      throw failure('BLUEPRINT_GROUPS_UNSUPPORTED', 'This page has independently scoped key groups. Use a participant fork, or prepare a single-group template with explicit new policies.');
    }
    const privateReducers = genesis.privateLog ? await view.topic(controlFamilyTopic('reducers', DEFAULT_KEY_GROUP)) : null;
    const privateTopics = Object.keys(privateReducers?.topics ?? {}).filter(name => !Object.hasOwn(publicReducers.topics, name));
    if (privateTopics.length && !includePrivatePrograms) throw failure('BLUEPRINT_PRIVATE_PROGRAMS',
      'This page keeps its programs private. Export with includePrivatePrograms: true (CLI --include-private-programs) only to intentionally share source and configuration; they can contain secrets.');
    const privateImports = Object.keys(privateReducers?.imports ?? {}).filter(name => !Object.hasOwn(publicReducers.imports, name));
    const privateSeals = genesis.privateLog ? await view.topic(controlFamilyTopic('seals', DEFAULT_KEY_GROUP)) : null;
    if (privateSeals && Object.values(privateSeals).some(value => value && typeof value === 'object' && Object.keys(value).length)) {
      throw failure('BLUEPRINT_POLICIES_UNSUPPORTED', 'This page has private seals tied to its source state or policy. Use a participant fork to preserve them, or prepare a separately governed template.');
    }
    const reducers = { ...publicReducers,
      imports: { ...privateReducers?.imports, ...publicReducers.imports },
      topics: { ...privateReducers?.topics, ...publicReducers.topics },
      unmetered: [...new Set([...(publicReducers.unmetered ?? []), ...(privateReducers?.unmetered ?? [])])].sort(),
    };
    const interpreterConfig = genesis.initialTopics.$reducers;
    if (!sameRuntime(reducers?.runtime, interpreterConfig.runtime)) {
      throw failure('BLUEPRINT_RUNTIME_CONFLICT', 'Application and interpreter require different runtime manifests.');
    }
    const interpretation = structuredClone(interpretationBinding(genesis));
    const appTopics = Object.fromEntries(Object.entries(reducers.topics)
      .filter(([name]) => !name.startsWith('$'))
      .map(([name, binding]) => {
        // Preserve the effective per-binding budget. A fresh page does not inherit
        // the source page's mutable permission to grant unmetered execution later.
        const allowed = reducers.unmetered?.includes(reducers.imports[binding.module] ?? binding.module);
        const fuel = binding.fuel?.mode === 'unmetered' && !allowed ? 'inherit' : binding.fuel ?? 'inherit';
        return [name, { ...structuredClone(binding), fuel }];
      }));
    const sourceSeals=await view.topic('$seals')??{}, portableReducers=[];
    const unsupportedSeals=()=>{throw failure('BLUEPRINT_POLICIES_UNSUPPORTED','This page seals source state or control governance that a new empty page cannot preserve. Use a participant fork, or prepare a template with explicitly configured new policies.');};
    const portablePaths=[];
    for(const [topic,paths]of Object.entries(sourceSeals.paths??{}))for(const [path,mode]of Object.entries(paths??{})){
      if(topic!=='$reducers'||path!=='runtime'||mode!=='frozen')unsupportedSeals();
      portablePaths.push({topic,path,mode});
    }
    const freezesRuntime=portablePaths.some(item=>item.topic==='$reducers'&&item.path==='runtime'&&item.mode==='frozen');
    for(const [name,value]of Object.entries(sourceSeals.reducers??{})){
      if(value!==true)unsupportedSeals();
      if(name==='$reducers'&&freezesRuntime)continue;
      if(!Object.hasOwn(appTopics,name)||privateTopics.includes(name))unsupportedSeals();
      portableReducers.push(name);
    }
    const portableSeals=portableReducers.length||portablePaths.length?{reducers:portableReducers.sort(),paths:portablePaths}:null;
    const closureOptions = { partition: includePrivatePrograms ? 'any' : 'public', maxModules: MAX_NODES, maxBytes: MAX_BYTES, ...(wasmModule ? { wasmModule } : {}) };
    // Interpretation imports are immutable genesis bindings; application imports
    // are the captured current bindings. Neither may silently rebind the other.
    const [applicationCode, interpretationCode, ...consensusCodes] = await Promise.all([
      collectReducerModuleImports(reducers, Object.keys(appTopics), session.cas, closureOptions),
      collectReducerModuleImports({ ...interpreterConfig, topics: { interpreter: interpretation } }, ['interpreter'], session.cas, { ...closureOptions, partition: 'public' }),
      ...consensusContracts.map((c, idx) => collectReducerModuleImports({ ...interpreterConfig, topics: { [`consensus_${idx}`]: c.verifier } }, [`consensus_${idx}`], session.cas, { ...closureOptions, partition: 'public' })),
    ]);
    const imports = mergeImports(applicationCode.imports, interpretationCode.imports, ...consensusCodes.map(c => c.imports));
    const publicResources=contentResourceHashes([interpretation.config,...consensusContracts.map(c => c.config)]);
    // Interpretation and consensus execute in public CAS even on a private page.
    if(publicResources.length)await session.cas.collectSubgraph(publicResources,{allowedPartition:'public',maxNodes:MAX_NODES,maxBytes:MAX_BYTES});
    const configResources=contentResourceHashes(Object.values(appTopics).map(binding=>binding.config));
    const roots = [...new Set([...applicationCode.roots, ...interpretationCode.roots, ...consensusCodes.flatMap(c => [...c.roots]),...publicResources,...configResources])].sort();
    const nodes = await session.exportCasNodes(roots, includePrivatePrograms, { subgraph: true, maxNodes: MAX_NODES, maxBytes: MAX_BYTES });

    const schemas = [];
    if (includeSchema) for (const [topic, binding] of Object.entries(appTopics)) {
      if (binding.module !== 'chronolog/sql') continue;
      const schema = await view.query(topic, { query: 'schema', arguments: {} });
      const userOwned = new Set(Object.keys(schema.userOwnedObjects ?? {}));
      const statements = (schema.objects ?? []).filter(object =>
        object && typeof object.sql === 'string' && object.sql.trim() &&
        !String(object.name ?? '').startsWith('_rls_') && !String(object.name ?? '').startsWith('sqlite_') &&
        !userOwned.has(object.name) && ['table', 'index', 'view'].includes(object.type)).map(object => object.sql);
      schemas.push({ topic, statements, policies: structuredClone(schema.policies ?? {}), allowUserDdl: schema.allowUserDdl !== false });
    }
    let publication = null;
    if (includePublication) {
      const current = (await view.query('$publications', {}))?.current;
      if (current && typeof current.entry === 'string' && Array.isArray(current.files)) {
        publication = { entry: current.entry, files: current.files.map(({ path, hash, size, type }) => ({ path, hash, size, type })) };
      }
    }
    const roster = await view.query('$admission', { kind: 'roster' });
    const mode = roster?.mode === 'open' ? 'open' : roster?.mode === 'multisig' ? 'multisig' : 'attested';
    const blueprint = {
      format: BLUEPRINT_FORMAT,
      createdAt: new Date().toISOString(),
      meta: {
        title: String(title || 'Remixed Page').slice(0, 120),
        description: String(description || '').slice(0, 500),
        privateLog: genesis.privateLog,
        authorityHint: mode === 'open' ? { mode, openRead: Boolean(roster.openReaders), openWrite: Boolean(roster.openWriters) } : { mode },
      },
      interpretation,
      ...(genesis.executionEnvironment?{executionEnvironment:genesis.executionEnvironment}:{}),
      ...(portableSeals?{seals:portableSeals}:{}),
      ...(consensus?{consensus:structuredClone(consensus)}:{}),
      limits: structuredClone(genesis.limits),
      fuel: Object.values(appTopics).some(binding => binding.fuel?.mode === 'unmetered') ? 'trusted' : 'metered',
      reducers: {
        runtime: structuredClone(reducers.runtime), imports, topics: appTopics,
        privateTopics: privateTopics.sort(), privateImports: privateImports.filter(name => Object.hasOwn(imports, name)).sort(),
        casModules: nodes.sort((left, right) => left.hash < right.hash ? -1 : left.hash > right.hash ? 1 : 0)
          .map(({ hash, bytes, partition }) => ({ hash, bytesBase64: bytesToBase64(bytes), partition })),
      },
      schemas,
      publication,
    };
    validatePageBlueprint(blueprint);
    return blueprint;
  } finally { await view.release(); }
}

/** One validated blueprint compiler for native creation and browser-first bootstrap. */
export function preparePageBlueprint(blueprint, { privateLog, authority, consensus } = {}) {
  const { casNodes } = validatePageBlueprint(blueprint);
  privateLog ??= blueprint.meta?.privateLog !== false;
  const interpretation = structuredClone(blueprint.interpretation);
  if(consensus===undefined&&blueprint.consensus){
    try{
      consensus = Array.isArray(blueprint.consensus)
        ? blueprint.consensus.map(c => recreateConsensusContract(c))
        : recreateConsensusContract(blueprint.consensus);
    }
    catch(error){if(error.message!=='CUSTOM_CONSENSUS_OVERRIDE_REQUIRED')throw error;
      throw failure('BLUEPRINT_CONSENSUS_POLICY_REQUIRED','This custom verifier may bind its original owner or epoch. Supply an explicit consensus policy for the new page, or use a participant fork.');}
  }
  assertPageBlueprintScope(blueprint, privateLog);
  const selectedAuthority = authority ?? blueprint.meta.authorityHint;
  const options = {
    privateLog,
    interpretation,
    ...(blueprint.executionEnvironment?{executionEnvironment:blueprint.executionEnvironment}:{}),
    ...(blueprint.seals?{seals:structuredClone(blueprint.seals)}:{}),
    ...(consensus?{consensus:structuredClone(consensus)}:{}),
    runtime: structuredClone(blueprint.reducers.runtime),
    limits: structuredClone(blueprint.limits),
    fuel: blueprint.fuel,
    bundle: { imports: Object.fromEntries(Object.entries(blueprint.reducers.imports).filter(([name]) => !blueprint.reducers.privateImports.includes(name))), casNodes },
    topics: structuredClone(Object.fromEntries(Object.entries(blueprint.reducers.topics).filter(([name]) => !blueprint.reducers.privateTopics.includes(name)))),
    ...(blueprint.reducers.privateTopics.length || blueprint.reducers.privateImports.length ? { privateReducerSeed: {
      bundle: { imports: Object.fromEntries(blueprint.reducers.privateImports.map(name => [name, blueprint.reducers.imports[name]])), casNodes },
      topics: structuredClone(Object.fromEntries(blueprint.reducers.privateTopics.map(name => [name, blueprint.reducers.topics[name]]))),
      unmetered: [...new Set(blueprint.reducers.privateTopics.filter(name => blueprint.reducers.topics[name].fuel?.mode === 'unmetered')
        .map(name => blueprint.reducers.imports[blueprint.reducers.topics[name].module] ?? blueprint.reducers.topics[name].module))].sort(),
    } } : {}),
    ...(selectedAuthority === undefined ? {} : { authority: structuredClone(selectedAuthority) }),
  };
  const initialMigrations = blueprint.schemas
    .filter(schema => schema.statements.length || Object.keys(schema.policies).length)
    .map(schema => ({
      topic: schema.topic,
      input: { command: 'migrate', arguments: {
        statements: [...schema.statements],
        ...(Object.keys(schema.policies).length ? { policies: structuredClone(schema.policies) } : {}),
        allowUserDdl: schema.allowUserDdl,
      } },
    }));
  return { options, initialMigrations };
}

function mergeBlueprintSeals(required,extra){
  if(!required)return extra;
  if(!extra)return required;
  const paths=new Map((required.paths??[]).map(item=>[item.topic+'\0'+item.path,item]));
  for(const item of extra.paths??[]){
    const key=item.topic+'\0'+item.path,prior=paths.get(key);
    if(prior&&(item.mode??'frozen')!==prior.mode)throw failure('BLUEPRINT_POLICIES_UNSUPPORTED','An added seal cannot weaken the blueprint runtime policy.');
    if(!prior)paths.set(key,item);
  }
  return {reducers:[...new Set([...(required.reducers??[]),...(extra.reducers??[])])],paths:[...paths.values()]};
}

/** Create an independent page with fresh identity/keys and the exact exported programs. */
export async function createGenesisFromBlueprint({
  blueprint, identity, wrapKey, hostKey, accounts = [], ownerGrant, authority, admission,
  privateLog, admissionSchedule, seals, fuel, consensus,
}) {
  const prepared = preparePageBlueprint(blueprint, { privateLog, authority, consensus });
  const created = await createPageGenesis({
    ...prepared.options, identity, wrapKey, hostKey, accounts, ownerGrant, admission,
    admissionSchedule, seals: mergeBlueprintSeals(prepared.options.seals,seals), ...(fuel === undefined ? {} : { fuel }),
  });
  return { ...created, initialMigrations: prepared.initialMigrations };
}


/** Runs in the owning Worker/process; attached UIs receive only the requested blueprint. */
export function createBlueprintOwnerExtensions(session, { wasmModule } = {}) {
  return Object.freeze({
    async call(name, args) {
      if (name !== 'page.blueprint.export') throw failure('EXTENSION_UNKNOWN', 'Unknown blueprint operation.');
      return exportPageBlueprint(session, { ...args?.[0], ...(wasmModule ? { wasmModule } : {}) });
    },
  });
}

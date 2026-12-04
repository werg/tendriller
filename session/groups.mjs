// Declared key groups: who a subset-private part of a page is for, by person and role.
//
// A page declares groups by label (`tendril.json` `groups`, or `declareGroup` directly):
//
//   { label: 'journal', members: ['owner'], agents: false, topics: ['journal'] }
//
// Chronolog keeps the rest: a group is an opaque 64-hex id in public `$keys`; its topics are
// stored as `g.<id>.<name>` and bound inside the group's own encrypted partition; its member
// policy (label and selectors) lives in the encrypted `g.<id>.chronolog.members`, so only the
// group's holders ever read the label or who it is for. Admitting members grant a selected
// newcomer the group's key in the admission op itself, online holders heal and rotate to the
// policy (`session.groups.reconcile`), and an application reads and writes a group topic by its
// plain name.
//
// Whoever creates or rotates a group learns its key. So a member the policy does not select (a
// page agent excluded with `agents: false`) never creates, rotates or grants the group: it writes
// the declaration as a request sealed to the administrator devices the policy selects (the
// `groups.requests` topic, `chronolog/groups:groupRequests`), and the owner's browser
// materializes it on its next visit. A removal that needs a group the remover does not hold goes
// the same way.
import { keyedMapKeys, matchesPolicy, ownerAccountsOf, policyHolders, privateReducersTopic } from '@chronolog/peer-session';

export const GROUP_REQUESTS_TOPIC = 'groups.requests';
export const GROUP_REQUESTS_BINDING = Object.freeze({ module: 'chronolog/groups', export: 'groupRequests' });
const LABEL = /^[a-z][a-z0-9-]{0,63}$/u;
const SELECTOR = /^(?:owner|agents|role:(?:admin|writer|reader)|account:[A-Za-z0-9._:@+-]{1,128}|pk:[0-9a-f]{3904})$/u;
const SIGNING = /^[0-9a-f]{3904}$/u;
const WRAP = /^[0-9a-f]{2368}$/u;
const HEX = /^[0-9a-f]{64}$/u;
const failure = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const ROLE_ALIASES = Object.freeze({ admin: 'role:admin', writer: 'role:writer', reader: 'role:reader', administrator: 'role:admin' });

/** One member selector: `owner`, `agents`, `role:admin|writer|reader` (or `admin`...), `account:<id>`, `pk:<hex>` (or a bare key). */
export function normalizeSelector(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const selector = SIGNING.test(raw) ? `pk:${raw}` : ROLE_ALIASES[raw] ?? raw.replace(/^role:administrator$/u, 'role:admin');
  if (!SELECTOR.test(selector)) throw failure('group_member_invalid', `Group member "${raw}" is not owner, agents, role:admin|writer|reader, account:<id> or a public key.`);
  return selector;
}

/**
 * A group declaration as written in `tendril.json` (`groups.<label>`): members, topics, whether
 * agents are included (default true: agents see what their person sees) and an optional key
 * policy (`minSuite`, `paddingBucketBytes`, `hideEnvelopeAuthor`, `rotateOnRemove`, `history`).
 */
export function normalizeGroupDeclaration(label, raw) {
  if (!LABEL.test(label ?? '')) throw failure('group_label_invalid', `Group label "${label}" must be lowercase letters, digits and dashes.`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw failure('group_declaration_invalid', `groups.${label} must be an object with members and topics.`);
  if (!Array.isArray(raw.members) || raw.members.length === 0) throw failure('group_declaration_invalid', `groups.${label}.members lists who reads it (owner, account:<id>, role:reader, ...).`);
  const topics = raw.topics ?? [];
  if (!Array.isArray(topics) || topics.some(t => typeof t !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_/-]{0,63}$/u.test(t))) {
    throw failure('group_declaration_invalid', `groups.${label}.topics lists topic names of this page's domain.`);
  }
  if (raw.agents !== undefined && typeof raw.agents !== 'boolean') throw failure('group_declaration_invalid', `groups.${label}.agents is true or false.`);
  return {
    label,
    members: [...new Set(raw.members.map(normalizeSelector))].sort(),
    ...(raw.agents === false ? { agents: false } : {}),
    topics: [...new Set(topics)].sort(),
    ...(raw.policy && typeof raw.policy === 'object' ? { keysPolicy: { ...raw.policy } } : {}),
  };
}

/** Every declared group of a manifest (`{ [label]: declaration }`), validated, with no topic in two groups. */
export function declaredGroups(manifest) {
  const raw = manifest?.groups ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw failure('group_declaration_invalid', '"groups" maps labels to { members, topics }.');
  const out = {}, owner = new Map();
  for (const [label, decl] of Object.entries(raw)) {
    out[label] = normalizeGroupDeclaration(label, decl);
    for (const topic of out[label].topics) {
      if (owner.has(topic)) throw failure('group_topic_conflict', `Topic ${topic} is declared in both groups.${owner.get(topic)} and groups.${label}; a topic belongs to one group.`);
      owner.set(topic, label);
    }
  }
  return out;
}

/** Topic names any declared group owns (they stay out of the page's default partition). */
export const groupedTopics = groups => new Set(Object.values(groups ?? {}).flatMap(group => group.topics));

/** Resolve the authored reducer sources each partition needs, including transitive imports. */
export async function partitionGroupReducers({ imports = {}, topics = {}, groups }) {
  const grouped = groupedTopics(groups);
  const defaultTopics = Object.fromEntries(Object.entries(topics).filter(([topic]) => !grouped.has(topic)));
  const groupReducers = {};
  if (!grouped.size) return { defaultTopics, defaultImports: imports, groupReducers };

  const { CHRONOLOG_RUNTIME_INFO, collectReducerModuleImports, ContentAddressedStore, MemoryBytesStore, seedStandardModules } =
    await import('@chronolog/peer-session/kernel');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const refs = await seedStandardModules(cas);
  const encoder = new TextEncoder();
  for (const [spec, source] of Object.entries(imports)) {
    refs[spec] = `cas:sha256-${await cas.put(encoder.encode(source), [], 'public')}`;
  }
  const graphTopics = Object.fromEntries(Object.entries(topics).map(([name, { module }]) => [name, { module }]));
  const config = { runtime: CHRONOLOG_RUNTIME_INFO.runtime, topics: graphTopics, imports: refs };
  const usedImports = async names => {
    const closure = await collectReducerModuleImports(config, names, cas);
    return Object.fromEntries(Object.keys(closure.imports).filter(spec => Object.hasOwn(imports, spec)).map(spec => [spec, imports[spec]]));
  };

  const restricted = new Set();
  for (const group of Object.values(groups)) {
    const bindings = Object.fromEntries(group.topics.map(topic => [topic, topics[topic]]));
    const sources = await usedImports(group.topics);
    groupReducers[group.label] = { bindings, imports: sources };
    for (const spec of Object.keys(sources)) restricted.add(spec);
  }
  const shared = await usedImports(Object.keys(defaultTopics));
  const defaultImports = Object.fromEntries(Object.entries(imports).filter(([spec]) => !restricted.has(spec) || Object.hasOwn(shared, spec)));
  return { defaultTopics, defaultImports, groupReducers };
}

const policyOf = decl => ({ label: decl.label, members: [...decl.members], ...(decl.agents === false ? { agents: false } : {}) });
const samePolicy = (a, b) => JSON.stringify(policyOf({ label: a?.label, members: [...(a?.members ?? [])].sort(), agents: a?.agents })) ===
  JSON.stringify(policyOf({ label: b?.label, members: [...(b?.members ?? [])].sort(), agents: b?.agents }));

const KEYS_POLICY_FIELDS = Object.freeze(['minSuite', 'paddingBucketBytes', 'hideEnvelopeAuthor', 'rotateOnRemove', 'maxOpsPerEpoch', 'autoTreeThreshold', 'history', 'distribution']);
function keysPolicyDiff(state, declared) {
  if (!declared || typeof declared !== 'object') return null;
  const curPolicy = state?.policy ?? {};
  const next = {};
  let differs = false;
  for (const field of KEYS_POLICY_FIELDS) {
    if (!Object.hasOwn(declared, field) || declared[field] === undefined) continue;
    const want = declared[field];
    const have = field === 'distribution'
      ? (state?.distribution ?? 'flat')
      : (field === 'history' ? (curPolicy.history ?? 'visible') : curPolicy[field]);
    if (have !== want) {
      next[field] = want;
      differs = true;
    }
  }
  return differs ? next : null;
}

const rosterOf = session => session.admission.roster();
const selfKey = session => session.device.identity.publicKey;

/** Can this replica act on a group itself: an administrator the policy selects? */
function selects(session, decl, publicKey = selfKey(session)) {
  const roster = rosterOf(session);
  const member = roster.members.find(m => m.publicKey === publicKey);
  return Boolean(member && matchesPolicy(policyOf(decl), member, ownerAccountsOf(roster.admission)));
}
const actsFor = (session, decl) => session.isAdministrator(selfKey(session)) && selects(session, decl);

/** Topics a declaration names that the page cannot (re)bind to the group, with the reason. */
export function topicConflicts(session, id, decl) {
  const conflicts = [];
  const defaults = session.topic(privateReducersTopic('default'))?.topics ?? {};
  const publicTopics = session.topic('$reducers')?.topics ?? {};
  for (const name of decl.topics) {
    if (Object.hasOwn(defaults, name) || Object.hasOwn(publicTopics, name)) {
      conflicts.push({ topic: name, reason: 'bound_default', message: `Topic ${name} already exists for every member of the page. A topic's key group is fixed once bound (its history is readable by everyone who could read it), so it cannot move into groups.${decl.label}. Declare a new topic name for the private data (for example ${name}-private) and migrate what should move.` });
      continue;
    }
    const resolved = (() => { try { return session.resolveTopic(name); } catch (error) { return error; } })();
    if (resolved instanceof Error) conflicts.push({ topic: name, reason: 'ambiguous', message: resolved.message });
    else if (resolved !== name && !resolved.startsWith(`g.${id}.`)) conflicts.push({ topic: name, reason: 'bound_other_group', message: `Topic ${name} already belongs to another key group (${resolved.split('.')[1]}). A topic belongs to one group for good.` });
  }
  return conflicts;
}

async function ensureRequestsTopic(session) {
  const bound = session.topic(privateReducersTopic('default'))?.topics ?? {};
  if (Object.hasOwn(bound, GROUP_REQUESTS_TOPIC)) return;
  const op = await session.updatePrivateReducers({ topics: { [GROUP_REQUESTS_TOPIC]: { ...GROUP_REQUESTS_BINDING } } });
  const outcome = await op.materialized();
  if (outcome.outcome !== 'accepted') throw failure('group_requests_unavailable', `Binding ${GROUP_REQUESTS_TOPIC} failed (${outcome.rejectionCode ?? outcome.outcome}).`);
}

/** Pending requests (`{ [id]: { box, author } }`). */
export const groupRequests = session => session.topic(GROUP_REQUESTS_TOPIC)?.requests ?? {};

/** Keep automatic key healing from undoing a pending distributed removal. */
export const pendingGroupRemovals = session => [...new Set(Object.values(groupRequests(session)).map(request => request.removing).filter(pk => SIGNING.test(pk ?? '')))];

async function putRequest(session, id, payload, recipients) {
  await ensureRequestsTopic(session);
  const to = [...new Set([selfKey(session), ...recipients])].filter(pk => pk === selfKey(session) || session.member(pk)?.wrapKey);
  const box = await session.sealFor(to, payload);
  const op = await session.submit({ awaitMaterialized: true, updates: [{ topic: GROUP_REQUESTS_TOPIC, input: { action: 'put', id, box, ...(payload.kind === 'remove' ? { removing: payload.publicKey } : {}) } }] });
  const outcome = await op.materialized();
  if (outcome.outcome !== 'accepted') throw failure('group_request_failed', `Writing the group request failed (${outcome.rejectionCode ?? outcome.outcome}).`);
  return to;
}

async function resolveRequest(session, id) {
  if (!groupRequests(session)[id]) return;
  await (await session.submit({ awaitMaterialized: true, updates: [{ topic: GROUP_REQUESTS_TOPIC, input: { action: 'resolve', id } }] })).materialized();
}

/** Administrator devices a declaration selects: who can materialize it. */
function actingRecipients(session, decl) {
  const roster = rosterOf(session);
  return policyHolders(policyOf(decl), roster.members, ownerAccountsOf(roster.admission)).filter(pk => session.isAdministrator(pk));
}

const randomGroupId = () => [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');

/**
 * Create or reconcile one declared group (idempotent). `id` names an existing group (the
 * workspace's label → id map); without it a fresh opaque id is chosen. `bindings` maps the
 * declared topic names to their reducer bindings and `imports` carries their module sources.
 *
 * Returns `{ id, status, plan?, conflicts?, recipients? }`: `created`, `updated`, `current`,
 * `planned` (removals or rotations wait for `apply`), `pending` (this replica may not hold the
 * group: the request materializes on the owner's next visit) or `conflict`.
 */
export async function declareGroup(session, decl, { id = randomGroupId(), bindings = {}, imports = {}, apply = false } = {}) {
  if (!HEX.test(id)) throw failure('group_id_invalid', 'A group id is 64 lowercase hex digits.');
  const state = session.groups.get(id);
  const conflicts = state ? [] : topicConflicts(session, id, decl);
  if (conflicts.length) return { id, status: 'conflict', conflicts };
  // A new group needs every topic's binding; an existing one only those it does not bind yet.
  const unbound = topic => !state || (() => { try { return session.resolveTopic(topic) !== `g.${id}.${topic}`; } catch { return true; } })();
  for (const topic of decl.topics) if (!bindings[topic] && unbound(topic) && (!state || session.groups.hasKey(id, session.groups.currentEpoch(id)))) throw failure('group_topic_unknown', `groups.${decl.label} names topic ${topic}, which the page's domain does not define.`);
  const topicBindings = Object.fromEntries(decl.topics.filter(t => bindings[t]).map(t => [t, bindings[t]]));
  const held = state ? session.groups.hasKey(id, session.groups.currentEpoch(id)) : false;
  // Removals are destructive (a rotation): report them first, act only with `apply`.
  const plan = state ? session.groups.plan(id, policyOf(decl)) : null;
  if (plan?.remove.length && !apply) {
    return { id, status: 'planned', plan, note: `Applying rotates groups.${decl.label} to a new key without ${plan.remove.length} current holder(s) (${plan.remove.map(pk => pk.slice(0, 8)).join(', ')}); run again with --apply.` };
  }
  if (!state ? !actsFor(session, decl) : !held || !session.isAdministrator(selfKey(session))) {
    const payload = { kind: 'group', id, decl, bindings: topicBindings, imports };
    const recipients = await putRequest(session, id, payload, state ? holdersOf(session, id).filter(pk => session.isAdministrator(pk)) : actingRecipients(session, decl));
    return { id, status: 'pending', recipients, note: `groups.${decl.label} materializes on the owner's next visit: this ${state ? 'member does not hold the group' : 'member is not one of its administrators'}, so it never creates, rotates or grants its key.` };
  }
  if (!state) {
    const roster = rosterOf(session);
    const members = policyHolders(policyOf(decl), roster.members, ownerAccountsOf(roster.admission));
    const created = await session.groups.create({
      id, members, topics: topicBindings, imports, memberPolicy: policyOf(decl),
      ...(decl.keysPolicy ? { policy: decl.keysPolicy } : {}),
    });
    const outcome = await created.operation.materialized();
    if (outcome.outcome !== 'accepted') throw failure('group_create_failed', `Creating groups.${decl.label} failed (${outcome.rejectionCode ?? outcome.outcome}).`);
    await resolveRequest(session, id);
    return { id, status: 'created', members };
  }
  // Compare this group's own pins and bindings before changing its policy or holders.
  const reducerTopic = privateReducersTopic(id);
  const groupSeals = session.topic(`chronolog.seals.${id}`);
  const publicSeals = session.topic('$seals');
  const qualified = Object.fromEntries(Object.entries(topicBindings).map(([topic, { initialState: _initialState, ...binding }]) => [`g.${id}.${topic}`, binding]));
  const rawSources = {}, pinned = {};
  for (const [spec, source] of Object.entries(imports)) {
    (source.startsWith('cas:sha256-') ? pinned : rawSources)[spec] = source;
  }
  const { planReducerSync } = await import('@chronolog/peer-session/kernel');
  const reducers = await planReducerSync({
    current: session.topic(reducerTopic), imports: rawSources, topics: qualified,
    bundle: { imports: pinned, casNodes: [] },
    seals: { reducers: { ...publicSeals?.reducers, ...groupSeals?.reducers } },
  });
  let changed = false;
  if (reducers.input) {
    const sources = Object.fromEntries(reducers.changedImports.map(spec => [spec, imports[spec]]));
    const outcome = await (await session.updatePrivateReducers({ group: id, imports: sources, topics: reducers.input.topics })).materialized();
    if (outcome.outcome !== 'accepted') throw failure('group_reducers_update_failed', `Updating reducers for groups.${decl.label} failed (${outcome.rejectionCode ?? outcome.outcome}).`);
    changed = true;
  }
  if (!samePolicy(session.groups.policy(id), decl)) {
    await (await session.groups.setPolicy(id, policyOf(decl))).materialized();
    changed = true;
  }
  const keysDelta = keysPolicyDiff(state, decl.keysPolicy);
  if (keysDelta && typeof session.setKeysPolicy === 'function') {
    const res = await (await session.setKeysPolicy(keysDelta, { group: id })).materialized();
    if (res.outcome !== 'accepted') throw failure('group_policy_failed', `Updating key policy for groups.${decl.label} failed (${res.rejectionCode ?? res.outcome}).`);
    changed = true;
  }
  const result = await session.groups.reconcile({ groups: [id] });
  await resolveRequest(session, id);
  const rotatesLater = plan?.remove.length > 0 && !result.rotated.includes(id);
  return {
    id, status: changed || result.granted || result.rotated.length ? 'updated' : 'current', plan,
    ...(reducers.blockedBySeals.length ? { blockedBySeals: reducers.blockedBySeals } : {}),
    ...(rotatesLater ? { note: `groups.${decl.label} rotates on the owner's next visit: only an administrator the policy selects rotates it.` } : {}),
  };
}

const holdersOf = (session, id) => {
  const g = session.groups.get(id);
  const entry = g && g.currentEpoch >= 0 ? g.epochs[String(g.currentEpoch)] : null;
  if (!entry) return [];
  return [...new Set([...keyedMapKeys(entry.boxes ?? {}), ...(entry.activeMembers ?? [])])].sort();
};

/**
 * Remove a member, rotating every key group it holds. When a group it holds is one this replica
 * does not hold (an agent excluded from a journal), the removal waits: a request sealed to that
 * group's administrator holders asks them to rotate it, and the removal completes on a later
 * pass (`groupDuties`) once they have, typically on the owner's next visit.
 */
export async function removeMemberRotating(session, publicKey, options = {}) {
  try {
    return { removed: true, operation: await session.removeMember(publicKey, options) };
  } catch (error) {
    if (error?.code !== 'REMOVAL_NEEDS_GROUP_HOLDER' && !String(error?.message).startsWith('REMOVAL_NEEDS_GROUP_HOLDER')) throw error;
    const groups = error.groups ?? String(error.message).split(':')[1]?.split(',') ?? [];
    const recipients = groups.flatMap(g => holdersOf(session, g)).filter(pk => pk !== publicKey && session.isAdministrator(pk));
    await putRequest(session, await removalId(publicKey), { kind: 'remove', publicKey, groups }, recipients);
    return { removed: false, pending: true, groups, note: 'The removal completes on the owner\'s next visit: a group this member holds is one this device must not rotate.' };
  }
}

async function removalId(publicKey) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`tendriller/group-removal:${publicKey}`));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * One pass of group duties for an admitted member, after a control sync: heal and rotate held
 * groups to their policies, act on the requests sealed to it, and keep its own pending requests
 * addressed to the devices that can act on them. Returns how many changes it made.
 */
export async function groupDuties(session) {
  if (!session.genesis?.privateLog) return 0;
  const self = selfKey(session);
  let changes = 0;
  const reconciled = await session.groups.reconcile({ excludeMembers: pendingGroupRemovals(session) }).catch(() => ({ granted: 0, rotated: [] }));
  changes += reconciled.granted + reconciled.rotated.length;
  if (!session.isAdministrator(self)) return changes;
  for (const [id, entry] of Object.entries(groupRequests(session))) {
    const payload = await session.unseal(entry.box).catch(() => null);
    if (!payload || typeof payload !== 'object') continue;
    try {
      if (payload.kind === 'group') {
        const state = session.groups.get(id);
        const canAct = state
          ? session.groups.hasKey(id, session.groups.currentEpoch(id))
          : actsFor(session, payload.decl);
        if (canAct) {
          const result = await declareGroup(session, payload.decl, { id, bindings: payload.bindings ?? {}, imports: payload.imports ?? {}, apply: true });
          if (result.status !== 'pending' && result.status !== 'conflict') changes++;
          continue;
        }
        // The author keeps its request addressed to every administrator device that can act on it.
        if (entry.author === self) {
          const want = state ? holdersOf(session, id).filter(pk => session.isAdministrator(pk)) : actingRecipients(session, payload.decl);
          const have = Object.keys(entry.box?.boxes ?? {});
          if (want.some(pk => !have.includes(pk))) { await putRequest(session, id, payload, want); changes++; }
        }
      } else if (payload.kind === 'remove' && SIGNING.test(payload.publicKey ?? '')) {
        if (!session.member(payload.publicKey)) { await resolveRequest(session, id); changes++; continue; }
        try {
          const op = await session.removeMember(payload.publicKey, { rotateEpoch: true });
          const res = await op.materialized();
          // Do NOT resolve the removal request until a host sync confirms the removal survived
          // any concurrent epoch rotation; the next pass resolves it on the `!session.member(...)` branch.
          if (res?.outcome === 'accepted') changes++;
        } catch (error) {
          if (error?.code !== 'REMOVAL_NEEDS_GROUP_HOLDER') throw error;
          // Rotate the groups this device holds; whoever holds the rest (or the author) finishes.
          for (const group of Object.keys(session.keysState().groups)) {
            if (group === 'default' || !holdersOf(session, group).includes(payload.publicKey)) continue;
            if (!session.groups.hasKey(group, session.groups.currentEpoch(group))) continue;
            await (await session.groups.rotate(group, { excludeMembers: [payload.publicKey] })).operation.materialized();
            changes++;
          }
        }
      }
    } catch { /* retried on the next pass */ }
  }
  return changes;
}

// ---- labels (local and private: never on the public log) ----

const labelsKey = applicationId => `tendriller/group-labels/${applicationId}`;

/** This device's label → group id map for a page (`{}` when none). */
export async function readGroupLabels(store, applicationId) {
  const bytes = await store?.get?.(labelsKey(applicationId)).catch?.(() => null) ?? null;
  if (!bytes) return {};
  try { const value = JSON.parse(new TextDecoder().decode(bytes)); return value && typeof value === 'object' && !Array.isArray(value) ? value : {}; }
  catch { return {}; }
}

async function pageGroupLabels(session, store) {
  const labels = await readGroupLabels(store, session.applicationId);
  if (!session.logId || session.logId === session.applicationId) return labels;
  // Older initialization sessions stored their labels under the log id.
  for (const [label, id] of Object.entries(await readGroupLabels(store, session.logId))) {
    if (!Object.hasOwn(labels, label) || (session.groups.get(id) && !session.groups.get(labels[label]))) labels[label] = id;
  }
  return labels;
}

async function writeGroupLabel(store, applicationId, label, id) {
  if (typeof store?.put !== 'function') return;
  const labels = await readGroupLabels(store, applicationId);
  if (labels[label] === id) return;
  await store.put(labelsKey(applicationId), new TextEncoder().encode(JSON.stringify({ ...labels, [label]: id })));
}

/** The id a label names: this device's map, else a held group whose encrypted policy carries the label. */
export async function groupIdForLabel(session, store, label) {
  const labels = await pageGroupLabels(session, store);
  if (labels[label]) return labels[label];
  for (const id of session.groups.list()) {
    if (id !== 'default' && session.groups.policy(id)?.label === label) return id;
  }
  return null;
}

/** Declare a group by label (see `declareGroup`), remembering label → id on this device. */
export async function declareLabeledGroup(session, store, decl, options = {}) {
  const known = await groupIdForLabel(session, store, decl.label);
  const result = await declareGroup(session, decl, { ...options, ...(known ? { id: known } : {}) });
  if (result.status !== 'conflict') await writeGroupLabel(store, session.applicationId, decl.label, result.id);
  return { label: decl.label, ...result };
}

/**
 * Materialize any declared key groups (`configuration.groups`) that are not yet created on the log
 * when this replica is an administrator selected by the group's policy (for example, an owner's
 * browser visiting a Cloud-Steward-provisioned Home Tendril whose `recovery` group has
 * `agents: false` and could not be created by Steward at genesis). Idempotent.
 */
export async function ensureDeclaredGroups(session, store, { groups, topics = {}, imports = {} } = {}) {
  if (!session?.genesis?.privateLog || !groups || typeof groups !== 'object') return [];
  const self = selfKey(session);
  if (!session.isAdministrator?.(self)) return [];
  const declarations = declaredGroups({ groups });
  const entries = Object.values(declarations);
  if (!entries.length) return [];
  const need = [];
  for (const decl of entries) {
    if (!actsFor(session, decl)) continue;
    const known = await groupIdForLabel(session, store, decl.label);
    const exists = known && Boolean(session.groups.get(known));
    const allBound = exists && decl.topics.every(topic => {
      try { return session.resolveTopic(topic) === `g.${known}.${topic}`; } catch { return false; }
    });
    if (!allBound) need.push(decl);
  }
  if (!need.length) return [];
  const partition = await partitionGroupReducers({ imports, topics, groups: declarations });
  const results = [];
  for (const decl of need) {
    const slice = partition.groupReducers[decl.label] ?? { bindings: {}, imports: {} };
    results.push(await declareLabeledGroup(session, store, decl, slice));
  }
  return results;
}

/**
 * What this device knows about each labeled group: id, whether it holds the key, the policy
 * (holders only), the pending request, and the plan (`grant`, `remove`).
 */
export async function groupStatus(session, store) {
  const labels = await pageGroupLabels(session, store);
  for (const id of session.groups.list()) {
    const label = id === 'default' ? null : session.groups.policy(id)?.label;
    if (label && !labels[label]) labels[label] = id;
  }
  const requests = groupRequests(session);
  return Object.entries(labels).sort(([a], [b]) => a.localeCompare(b)).map(([label, id]) => {
    const exists = Boolean(session.groups.get(id));
    const held = exists && session.groups.hasKey(id, session.groups.currentEpoch(id));
    const policy = held ? session.groups.policy(id) : null;
    return {
      label, id, exists, held,
      ...(policy ? { policy, plan: session.groups.plan(id) } : {}),
      ...(requests[id] ? { pending: 'materializes on the owner\'s next visit' } : {}),
      holders: holdersOf(session, id).length,
    };
  });
}

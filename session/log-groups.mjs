// Declared key groups on a page log (`tendril.json` "groups"), as pure data: a declaration by
// label and who it is for, the genesis domain each group becomes, and the grants on its key group.
//
//   "groups": {
//     "journal": { "members": ["owner"], "agents": false, "topics": ["journal"] },
//     "stats":   { "members": ["owner", "account:acct_bob"], "topics": ["stats"] }
//   }
//
// Each declared group is a domain of the log's genesis (`g-<label>`) encrypted under its own key
// group, and grants on the key group (`keys:<group>`, below a cut of the page's inheritance) say
// who holds it. Domain and topic names and the grants are public metadata on the log (as every
// page log's topic names are); contents are not. The log's creator governs it, so it reads and
// keys every group.

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('./log-primitives.mjs').AuthorityRegisters} AuthorityRegisters */
/** @typedef {import('@chronolog/peer-session/log-service').AuthorityAssertion} AuthorityAssertion */
/** @typedef {{ readonly subject: string, readonly role: string }} KeyGroupGrant A grant on a key group. */
/** @typedef {readonly KeyGroupGrant[] | null} KeyGroupPolicy Who holds a group's keys; null: every member that reads the page. */
/**
 * A declared key group, checked.
 * @typedef {object} GroupDeclaration
 * @property {string} label
 * @property {string[]} members Selectors (`normalizeSelector`), sorted.
 * @property {false} [agents] Set when the group keeps agents out.
 * @property {string[]} topics
 */

/** @param {string} code @param {string} message */
const failure = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const LABEL = /^[a-z][a-z0-9-]{0,63}$/u;
const SELECTOR = /^(?:owner|agents|home-recovery|role:(?:admin|writer|reader)|account:[A-Za-z0-9._:@+-]{1,128}|pk:[0-9a-f]{64})$/u;
const FINGERPRINT = /^[0-9a-f]{64}$/u;
const SIGNING = /^[0-9a-f]{3904}$/u;
/** @type {Readonly<Record<string, string>>} */
const ROLE_ALIASES = Object.freeze({ admin: 'role:admin', writer: 'role:writer', reader: 'role:reader', administrator: 'role:admin' });

/**
 * A device key's principal id, as a `pk:` selector names the device: Chronolog's `pid:` subject of
 * the key (SHA-256 over its bytes with the principal domain tag, 64 hex; a whole ML-DSA-65 key is
 * 3,904 hex).
 * @param {unknown} publicKeyHex
 */
export async function keyFingerprint(publicKeyHex) {
  if (typeof publicKeyHex !== 'string' || !SIGNING.test(publicKeyHex)) throw failure('group_member_invalid', 'A device key is 3,904 lowercase hex.');
  const { deviceSubjectOf } = await import('@chronolog/peer-session');
  return deviceSubjectOf(publicKeyHex).slice('pid:'.length);
}

/**
 * One member selector: `owner`, `agents`, `role:admin|writer|reader` (or `admin`...),
 * `account:<id>`, `pk:<principal id>` (or a bare one; `keyFingerprint` of the device key).
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSelector(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (SIGNING.test(raw.replace(/^pk:/u, ''))) throw failure('group_member_whole_key', 'Name a device by its principal id, pk:<64 hex> (keyFingerprint of the key), not by the whole key.');
  const selector = FINGERPRINT.test(raw) ? `pk:${raw}` : ROLE_ALIASES[raw] ?? raw.replace(/^role:administrator$/u, 'role:admin');
  if (!SELECTOR.test(selector)) throw failure('group_member_invalid', `Group member "${raw}" is not owner, agents, role:admin|writer|reader, account:<id> or pk:<principal id>.`);
  return selector;
}

/**
 * A group declaration as written in `tendril.json` (`groups.<label>`): members, topics, whether
 * agents are included (default true: agents see what their person sees). A page log's key groups
 * take no envelope policy, so a `policy` is refused rather than accepted and ignored.
 * @param {string} label
 * @param {unknown} declaration
 * @returns {GroupDeclaration}
 */
export function normalizeGroupDeclaration(label, declaration) {
  const raw = /** @type {Partial<Record<'members' | 'topics' | 'agents' | 'policy', unknown>> | null | undefined} */ (declaration);
  if (!LABEL.test(label ?? '')) throw failure('group_label_invalid', `Group label "${label}" must be lowercase letters, digits and dashes.`);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw failure('group_declaration_invalid', `groups.${label} must be an object with members and topics.`);
  if (!Array.isArray(raw.members) || raw.members.length === 0) throw failure('group_declaration_invalid', `groups.${label}.members lists who reads it (owner, account:<id>, role:reader, ...).`);
  const topics = raw.topics ?? [];
  if (!Array.isArray(topics) || topics.some(t => typeof t !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_/-]{0,63}$/u.test(t))) {
    throw failure('group_declaration_invalid', `groups.${label}.topics lists topic names of this page's domain.`);
  }
  if (raw.agents !== undefined && typeof raw.agents !== 'boolean') throw failure('group_declaration_invalid', `groups.${label}.agents is true or false.`);
  if (raw.policy !== undefined) throw failure('group_declaration_invalid', `groups.${label}.policy is not supported: a page log's key groups take no envelope policy (padding, hidden authors, rotation rules).`);
  return {
    label,
    members: [...new Set(raw.members.map(normalizeSelector))].sort(),
    ...(raw.agents === false ? { agents: false } : {}),
    topics: [...new Set(topics)].sort(),
  };
}

/**
 * The genesis domain of a declared group.
 * @param {string} label
 */
export const groupDomainName = label => `g-${label}`;
/**
 * The label of a declared group's domain (null for the page's own domain).
 * @param {unknown} domain
 */
export const groupLabelOfDomain = domain => (typeof domain === 'string' && domain.startsWith('g-') ? domain.slice(2) : null);

// The owner's accounts (`grp:owners`, whatever the owner grant), and the passkey keyrings and
// Home's keyring that unlock the owner's own devices: they read what the owner reads. The host's
// central access keyring delivers the group's keys too (`courier`).
const OWNER_KEYRINGS = Object.freeze([['grp:owners', 'reader'], ['keyring:account', 'reader'], ['keyring:page', 'reader'], ['keyring:home', 'reader'], ['keyring:central', 'courier']]);

/**
 * The target of a key group's authority: who reads it (`read` on `keys:<group>`).
 * @param {string} group
 */
export const keysTarget = group => `keys:${group}`;

/**
 * Who holds a declared group's keys, as the grants on its key group (Chronolog's authority model:
 * the page's inheritance is cut at `keys:<group>`, so only grants there, and governing the page,
 * give `read`). `null`: no cut, so every member that reads the page reads the group.
 * - `owner`: the page's owners read it as governors, and its owner accounts (`grp:owners`) whatever
 *   the owner grant; their passkey keyrings, Home's keyring and the central access keyring are
 *   granted it (`keyring:<scope>`);
 * - `home-recovery`: the recovery keyrings (`keyring:recovery`);
 * - `agents`: the page's agents (`grp:agents`, which the page's administrators keep in step with
 *   the host's agents and hosted connections, session/log-page.mjs `syncAgentRoles`);
 * - `role:reader`: every member, so no cut;
 * - `role:writer`, `role:admin`: the subjects `pageGrants` names with that role or a stronger one
 *   (the page's own grants when the policy is written: `@signed-in`'s, an account's);
 * - `account:<id>`: that account (`acct:<id>`); `pk:<principal id>`: that device (`pid:<id>`).
 * `agents: false` grants no agent subject (an agent that governs the page still reads it).
 * Returns the grants sorted, each `{ subject, role }`.
 * @param {GroupDeclaration} decl
 * @param {{ readonly pageGrants?: readonly { readonly subject: string, readonly role: string, readonly target: string }[] }} [options]
 * @returns {KeyGroupPolicy}
 */
export function logGroupPolicy(decl, { pageGrants = [] } = {}) {
  if (decl.members.includes('role:reader')) return null;
  /** @type {Map<string, string>} */
  const grants = new Map();
  const add = (/** @type {string} */ subject, /** @type {string} */ role) => { if (!grants.has(subject) || role === 'courier') grants.set(subject, role); };
  for (const selector of decl.members) {
    if (selector === 'owner') for (const [subject, role] of OWNER_KEYRINGS) add(subject, role);
    else if (selector === 'home-recovery') add('keyring:recovery', 'reader');
    else if (selector === 'agents') { if (decl.agents !== false) add('grp:agents', 'reader'); }
    else if (selector === 'role:writer' || selector === 'role:admin') {
      const strong = selector === 'role:admin' ? ['owner', 'admin'] : ['owner', 'admin', 'writer'];
      for (const g of pageGrants) if (g.target === 'page' && strong.includes(g.role) && !(decl.agents === false && /^acct:(?:agent|mcp):/u.test(g.subject))) add(g.subject, 'reader');
    }
    else if (selector.startsWith('account:')) add(`acct:${selector.slice('account:'.length)}`, 'reader');
    else if (selector.startsWith('pk:')) add(`pid:${selector.slice(3)}`, 'reader');
  }
  return [...grants].map(([subject, role]) => ({ subject, role })).sort((x, y) => (x.subject < y.subject ? -1 : x.subject > y.subject ? 1 : 0));
}

/**
 * The authority assertions that write `policy` (`logGroupPolicy`) for key group `group` on a new log.
 * @param {string} group @param {KeyGroupPolicy} policy
 * @returns {AuthorityAssertion[]}
 */
export function groupPolicyAssertions(group, policy) {
  if (policy === null) return [];
  const target = keysTarget(group);
  return [{ relation: 'target_policy', target, inherit: false }, ...policy.map(g => ({ relation: /** @type {const} */ ('grant'), subject: g.subject, role: g.role, target }))];
}

/**
 * Key group `group`'s policy as the log holds it (`registers`: the authority registers), `logGroupPolicy`'s form.
 * @param {AuthorityRegisters | null | undefined} registers @param {string} group
 * @returns {KeyGroupPolicy}
 */
export function groupPolicyOf(registers, group) {
  const target = keysTarget(group);
  if (!registers?.cuts?.has(target)) return null;
  return [...registers.grants.values()].filter(g => g.target === target && (g.untilMs === undefined || g.untilMs > registers.timeMs))
    .map(g => ({ subject: g.subject, role: g.role })).sort((x, y) => (x.subject < y.subject ? -1 : x.subject > y.subject ? 1 : 0));
}

/**
 * Move key group `group`'s policy on the log to `policy` (`logGroupPolicy`'s form, or null: every
 * member reads it): grants first, then the cut, so the group never stands without its readers.
 * A narrower policy rotates the group's key (Chronolog rotates on a grant that narrows a reader set).
 * @param {LogApplicationSession} app
 * @param {string} group
 * @param {KeyGroupPolicy} policy
 */
export async function setGroupPolicy(app, group, policy) {
  const registers = app.session.authority?.latest().registers;
  const current = groupPolicyOf(registers, group) ?? [];
  const target = keysTarget(group);
  const key = (/** @type {KeyGroupGrant} */ g) => `${g.subject} ${g.role}`;
  const wanted = new Set((policy ?? []).map(key));
  for (const g of policy ?? []) if (!current.some(c => key(c) === key(g))) await app.grant({ subject: g.subject, role: g.role, target });
  for (const g of current) if (!wanted.has(key(g))) await app.revokeGrant({ subject: g.subject, role: g.role, target });
  const cut = registers?.cuts?.has(target) ?? false;
  if (cut !== (policy !== null)) await app.setTargetPolicy(target, { inherit: policy === null });
}

/**
 * Every declared group of a manifest (`{ [label]: declaration }`), validated, with no topic in two groups.
 * @param {{ readonly groups?: unknown } | null | undefined} manifest
 * @returns {Record<string, GroupDeclaration>}
 */
export function declaredGroups(manifest) {
  const raw = manifest?.groups ?? {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw failure('group_declaration_invalid', '"groups" maps labels to { members, topics }.');
  const /** @type {Record<string, GroupDeclaration>} */ out = {}, /** @type {Map<string, string>} */ owner = new Map();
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
export const groupedTopics = (/** @type {Readonly<Record<string, Pick<GroupDeclaration, 'topics'>>> | null | undefined} */ groups) => new Set(Object.values(groups ?? {}).flatMap(group => group.topics));

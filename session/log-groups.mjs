// Declared key groups on a page log (`tendril.json` "groups"), as pure data: a declaration by
// label and who it is for, the genesis domain each group becomes, and the log's `group_policy`.
//
//   "groups": {
//     "journal": { "members": ["owner"], "agents": false, "topics": ["journal"] },
//     "stats":   { "members": ["owner", "account:acct_bob"], "topics": ["stats"] }
//   }
//
// Each declared group is a domain of the log's genesis (`g-<label>`) encrypted under its own key
// group, and a `group_policy` says who holds that key group. Domain and topic names and the
// policy are public metadata on the log (as every page log's topic names are); contents are not.
// Whoever starts a group's epoch knows its key, so the log lets only a member the policy admits
// start one: an excluded creator (an agent, with `agents: false`) leaves the group unkeyed and the
// owner's first device keys it.

const failure = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const LABEL = /^[a-z][a-z0-9-]{0,63}$/u;
const SELECTOR = /^(?:owner|agents|home-recovery|role:(?:admin|writer|reader)|account:[A-Za-z0-9._:@+-]{1,128}|pk:[0-9a-f]{64})$/u;
const FINGERPRINT = /^[0-9a-f]{64}$/u;
const SIGNING = /^[0-9a-f]{3904}$/u;
const ROLE_ALIASES = Object.freeze({ admin: 'role:admin', writer: 'role:writer', reader: 'role:reader', administrator: 'role:admin' });

/**
 * A device key's fingerprint, as a `pk:` selector names the device: SHA-256 of the key's bytes in
 * 64 hex (Chronolog's `keyFingerprint`; a group policy entry holds at most 256 characters, a whole
 * ML-DSA-65 key is 3,904 hex).
 */
export async function keyFingerprint(publicKeyHex) {
  if (typeof publicKeyHex !== 'string' || !SIGNING.test(publicKeyHex)) throw failure('group_member_invalid', 'A device key is 3,904 lowercase hex.');
  const bytes = Uint8Array.from(publicKeyHex.match(/../gu), pair => parseInt(pair, 16));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * One member selector: `owner`, `agents`, `role:admin|writer|reader` (or `admin`...),
 * `account:<id>`, `pk:<fingerprint>` (or a bare fingerprint; `keyFingerprint` of the device key).
 */
export function normalizeSelector(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (SIGNING.test(raw.replace(/^pk:/u, ''))) throw failure('group_member_whole_key', 'Name a device by its key\'s fingerprint, pk:<64 hex> (keyFingerprint of the key), not by the whole key.');
  const selector = FINGERPRINT.test(raw) ? `pk:${raw}` : ROLE_ALIASES[raw] ?? raw.replace(/^role:administrator$/u, 'role:admin');
  if (!SELECTOR.test(selector)) throw failure('group_member_invalid', `Group member "${raw}" is not owner, agents, role:admin|writer|reader, account:<id> or pk:<key fingerprint>.`);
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

/** The genesis domain of a declared group. */
export const groupDomainName = label => `g-${label}`;
/** The label of a declared group's domain (null for the page's own domain). */
export const groupLabelOfDomain = domain => (typeof domain === 'string' && domain.startsWith('g-') ? domain.slice(2) : null);

const ROLES_AT_LEAST = { 'role:admin': ['owner', 'admin'], 'role:writer': ['owner', 'admin', 'writer'], 'role:reader': ['owner', 'admin', 'writer', 'reader'] };
// Passkey keyrings, Home's keyring and the host's central access keyring unlock the owner's own
// devices: they hold what the owner holds
const OWNER_KEYRINGS = ['keyring:account', 'keyring:page', 'keyring:home', 'keyring:central'];

/**
 * The log's `group_policy` for a declaration: `owner` (the owner accounts, their passkey
 * keyrings), `home-recovery` (the recovery keyring), `agents` (agent accounts), `role:X` (X or a
 * stronger role), `account:<id>`, `pk:<fingerprint>` (one device, by `keyFingerprint`); `agents: false`
 * excludes agent and hosted accounts.
 */
export function logGroupPolicy(decl) {
  const roles = new Set(), accounts = new Set(), principals = new Set(), prefixes = new Set();
  let owners = false;
  for (const selector of decl.members) {
    if (selector === 'owner') { owners = true; for (const k of OWNER_KEYRINGS) accounts.add(k); }
    else if (selector === 'home-recovery') accounts.add('keyring:recovery');
    else if (selector === 'agents') prefixes.add('agent:');
    else if (ROLES_AT_LEAST[selector]) for (const r of ROLES_AT_LEAST[selector]) roles.add(r);
    else if (selector.startsWith('account:')) accounts.add(selector.slice('account:'.length));
    else if (selector.startsWith('pk:')) principals.add(selector.slice(3));
  }
  const sorted = set => [...set].sort();
  return {
    ...(roles.size ? { roles: sorted(roles) } : {}),
    ...(owners ? { owners: true } : {}),
    ...(accounts.size ? { accounts: sorted(accounts) } : {}),
    ...(principals.size ? { principals: sorted(principals) } : {}),
    ...(prefixes.size ? { accountPrefixes: sorted(prefixes) } : {}),
    ...(decl.agents === false ? { excludeAccountPrefixes: ['agent:', 'mcp:'] } : {}),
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

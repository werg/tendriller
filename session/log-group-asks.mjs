// An agent asks to be let into a declared key group (`groups.ask`), and someone who may let it in
// answers (`groups.asks`, `groups.answer`; from Home `homePages.asks|answerAsk`, session/log-home.mjs).
//
// Only a member who governs the page admits to a group's keys, so an agent the group's declaration
// names, on a page whose log does not grant it yet, has to ask. The request is a membership of a
// waiting list on the page's own log: `grp:wants.<group>`, a named group that is granted nothing.
// Any administrator (as an agent that publishes is) may join a list that grants nothing, and
// everyone who follows the log's authority sees it without folding a domain. Allowing grants the
// group (`groups.member`) and takes the agent off the list; declining moves it to
// `grp:declined.<group>`, so the same request does not come back until the owner allows it.
//
// The lists are public metadata, as the group's grants are: the group, and which agent asks.
import { groupLabelOfDomain, groupPolicyOf, keysTarget, normalizeGroupDeclaration, normalizeSelector } from './log-groups.mjs';
import { accountSubject, registersOf, submitAssertions } from './log-grants.mjs';
import { domainLabel } from './log-primitives.mjs';
import { governed } from './log-governance.mjs';
import { sourceState } from './log-source.mjs';

/** @typedef {import('@chronolog/peer-session/log-service').LogApplicationSession} LogApplicationSession */
/**
 * @typedef {{ principalHex: string, accountId?: string | null, displayName?: string, capabilities: readonly string[] }} AskMember
 * @typedef {{ group: string, member: string, untilMs?: number }} ListMember
 * @typedef {Extract<import('@chronolog/peer-session/log-service').AuthorityAssertion, { relation: 'group_member' }>} ListChange
 * @typedef {{ group: string, label: string, topics: string[], policy: import('./log-groups.mjs').KeyGroupPolicy }} DeclaredGroup
 * @typedef {{ label?: string, members?: string[], agents?: boolean, topics?: string[] }} GroupDeclarationInput
 */
/**
 * One request, as `groups.asks` lists it.
 * @typedef {object} GroupAsk
 * @property {string} group the key group's id
 * @property {string} label the group's name on the page
 * @property {string} member who asks: `account:agent:<id>`, or `agents` for all the page's agents
 * @property {string | null} accountId the agent's account (null: all agents)
 * @property {string | null} name the name the agent shows on the page
 * @property {boolean} publishes it may publish the page once it is in
 * @property {string[]} reads the topics it would read
 * @property {string[]} closed the page's other private areas, which stay closed to it
 * @property {boolean} declined someone declined it before
 * @property {boolean} answerable this device may answer
 * @property {boolean} unchecked nothing the page itself holds shows that the group is open to agents, so it cannot be allowed
 */
/** @typedef {{ status: 'held' | 'waiting' | 'declined' | 'asked', group: string, label: string, member: string }} GroupAskOutcome */
/** @typedef {{ allowed: boolean, group: string, member: string, keyPending?: boolean } | { proposed: unknown }} GroupAnswer */

const AGENT = /^agent:/u;
const AGENTS_SUBJECT = 'grp:agents';
const PAGE_MANIFEST = 'tendril.json';
const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(new Error(message), { code });

// A named group's name holds at most 64 characters: the key group's first 48 hex digits name its lists
const listName = (/** @type {string} */ kind, /** @type {string} */ group) => `grp:${kind}.${group.slice(0, 48)}`;
const wantsList = (/** @type {string} */ group) => listName('wants', group);
const declinedList = (/** @type {string} */ group) => listName('declined', group);

/** The subject a selector's grant names, for the two selectors a request takes. */
const subjectOf = (/** @type {string} */ member) => (member === 'agents' ? AGENTS_SUBJECT : accountSubject(member.slice('account:'.length)));
/** The selector of a list entry, or null for an entry no request makes. */
const selectorOf = (/** @type {string} */ subject) => (subject === AGENTS_SUBJECT ? 'agents' : subject.startsWith('acct:agent:') ? `account:${subject.slice('acct:'.length)}` : null);

/**
 * How many requests wait on the page and how many were declined, from the log's registers alone
 * (`admission.state`'s `agentAsks`): a view reads `groups.asks` again when it changes.
 * @param {LogApplicationSession} app
 * @returns {{ waiting: number, declined: number }}
 */
export function agentAskCounts(app) {
  const lists = (/** @type {ListMember[]} */ ([...(registersOf(app)?.groupMembers?.values() ?? [])])).map(m => m.group);
  return { waiting: lists.filter(g => g.startsWith('grp:wants.')).length, declined: lists.filter(g => g.startsWith('grp:declined.')).length };
}

/**
 * The selector by which a declaration names an agent's account: the account itself, else `agents`
 * (unless it says `agents: false`), else null.
 * @param {{ members: string[], agents?: boolean }} decl
 * @param {string} accountId
 * @returns {string | null}
 */
export function declaredAgentSelector(decl, accountId) {
  if (decl.members.includes(`account:${accountId}`)) return `account:${accountId}`;
  return decl.agents !== false && decl.members.includes('agents') ? 'agents' : null;
}

/**
 * The groups the page's own source declares (`tendril.json` on its default branch), or null when
 * the page keeps no source or no manifest. Throws when there is one this device cannot read.
 * @param {LogApplicationSession} app
 * @returns {Promise<Record<string, GroupDeclarationInput> | null>}
 */
async function committedGroups(app) {
  if (!sourceState(app).bound) return null;
  const { createSourceRepo, readSourceTreeText } = await import('../contract/source.mjs');
  const repo = createSourceRepo(/** @type {import('../contract/source.mjs').SourceSession} */ (/** @type {unknown} */ ({
    content: app.content,
    query: (/** @type {string} */ topic, /** @type {unknown} */ input) => app.query(topic, input),
    extensions: { call: async (/** @type {string} */ name, /** @type {string[]} */ [topic, ref] = []) => {
      if (name === 'source.tree') return readSourceTreeText(app, ref);
      if (name !== 'source.meta') throw refused('GROUP_ASK_SOURCE_READ_ONLY', 'Checking a request only reads the page\'s source.');
      return sourceState(app, topic);
    } },
  })));
  const { head } = await repo.summary();
  if (!head) return null;
  let file;
  try { file = await repo.read(head, PAGE_MANIFEST); } catch (error) {
    if (/** @type {{ code?: string }} */ (error)?.code === 'source_file_not_found') return null;
    throw error;
  }
  const manifest = JSON.parse(new TextDecoder().decode(file.bytes));
  return manifest?.groups && typeof manifest.groups === 'object' ? manifest.groups : null;
}

/**
 * `groups.asks`, `groups.ask` and `groups.answer`. `admit(group, selector)` lets a member in
 * (`groups.member`, session/log-admission.mjs).
 * @param {LogApplicationSession} app
 * @param {{ admit: (group: string, member: string) => Promise<unknown> }} options
 */
export function groupAskExtensions(app, { admit }) {
  /** @returns {DeclaredGroup[]} */
  const declared = () => app.genesis.domains.flatMap(d => {
    const label = groupLabelOfDomain(d.domain), group = domainLabel(d);
    return label && group && group !== 'public' ? [{ group, label, topics: [...d.topics], policy: groupPolicyOf(registersOf(app), group) }] : [];
  });
  /** @returns {Set<string>} the subjects on a list */
  const onList = (/** @type {string} */ list) => new Set((/** @type {ListMember[]} */ ([...(registersOf(app)?.groupMembers?.values() ?? [])])).filter(m => m.group === list).map(m => m.member));
  /** @returns {readonly AskMember[]} */
  const members = () => app.members();
  const mayAdmit = (/** @type {string} */ group) => {
    const authority = app.session.authority;
    return Boolean(authority?.latest()) && authority?.can(app.publicKeyHex, 'admit', keysTarget(group), authority.latestTimeMs) === true;
  };
  /** @returns {ListChange[]} the changes that put `subject` on `to` (null: on neither list) */
  const moveTo = (/** @type {string} */ group, /** @type {string} */ subject, /** @type {string | null} */ to) => {
    /** @type {ListChange[]} */
    const changes = [];
    if (to !== null && !onList(to).has(subject)) changes.push({ relation: 'group_member', group: to, member: subject });
    for (const list of [wantsList(group), declinedList(group)]) {
      if (list !== to && onList(list).has(subject)) changes.push({ relation: 'group_member', group: list, member: subject, remove: true });
    }
    return changes;
  };

  /** @returns {Promise<GroupAsk[]>} */
  const asks = async () => {
    const all = declared();
    const people = members();
    /** @type {GroupAsk[]} */
    const out = [];
    for (const g of all) {
      if (g.policy === null) continue;
      const wants = onList(wantsList(g.group)), declined = onList(declinedList(g.group));
      for (const subject of [...new Set([...wants, ...declined])].sort()) {
        const member = selectorOf(subject);
        if (member === null) continue;
        const accountId = member === 'agents' ? null : member.slice('account:'.length);
        const devices = people.filter(m => (accountId === null ? AGENT.test(m.accountId ?? '') : m.accountId === accountId));
        // It left the page, or it is in already
        if (!devices.length || g.policy.some(p => p.subject === subject) || devices.every(m => app.holdsGroup(g.group, m.principalHex))) continue;
        out.push({
          group: g.group, label: g.label, member, accountId,
          name: accountId === null ? null : devices.find(m => m.displayName)?.displayName ?? null,
          publishes: devices.some(m => app.can('bind', m.principalHex)),
          reads: g.topics,
          closed: all.filter(o => o.group !== g.group && o.policy !== null && !devices.some(m => app.holdsGroup(o.group, m.principalHex))).map(o => o.label),
          declined: !wants.has(subject),
          answerable: mayAdmit(g.group),
          unchecked: false,
        });
      }
    }
    if (!out.some(a => a.answerable)) return out;
    // What an agent says about the declaration is not enough: a group the page's own source closes
    // to agents is never offered, unless it names this one
    /** @type {Awaited<ReturnType<typeof committedGroups>>} */
    let groups;
    try { groups = await committedGroups(app); } catch { return out.map(a => ({ ...a, unchecked: true })); }
    // A page that saved no declaration of the group: its published app in there, which only the
    // group's members can have put there, shows it is the group the page is published to
    const { readPrivateReleases } = await import('../contract/private-publication.mjs');
    const published = readPrivateReleases(app);
    return out.flatMap(a => {
      const own = groups?.[a.label];
      if (!own) return [{ ...a, unchecked: !Object.hasOwn(published, a.group) }];
      if (own.agents !== false) return [a];
      const named = (own.members ?? []).map(m => normalizeSelector(m));
      return a.accountId !== null && named.includes(a.member) ? [a] : [];
    });
  };

  return {
    methods: {
      /** The agents waiting to be let into one of the page's groups, and those declined before. */
      'groups.asks': asks,
      /**
       * Ask to be let into a group (an agent), with the group's declaration (`tendril.json`
       * `groups.<label>` and its `label`), which must name this agent or the page's agents.
       * @param {GroupDeclarationInput} raw
       * @returns {Promise<GroupAskOutcome>}
       */
      'groups.ask': async raw => {
        // It refuses a missing label
        const decl = normalizeGroupDeclaration(/** @type {string} */ (raw?.label), raw);
        const g = declared().find(x => x.label === decl.label);
        if (!g) throw refused('GROUP_UNKNOWN', `This page has no group ${decl.label}; its groups are fixed when its log is created.`);
        const accountId = members().find(m => m.principalHex === app.publicKeyHex)?.accountId ?? '';
        if (!AGENT.test(accountId)) throw refused('GROUP_ASK_AGENTS_ONLY', 'Only an agent asks to be let into a group.');
        const member = declaredAgentSelector(decl, accountId);
        if (member === null) throw refused('GROUP_ASK_NOT_DECLARED', `groups.${decl.label} in tendril.json does not name this agent (account:${accountId}).`);
        const outcome = (/** @type {GroupAskOutcome['status']} */ status) => ({ status, group: g.group, label: g.label, member });
        await app.sync();
        if (app.holdsGroup(g.group)) return outcome('held');
        const subject = subjectOf(member);
        if (onList(declinedList(g.group)).has(subject)) return outcome('declined');
        if (onList(wantsList(g.group)).has(subject)) return outcome('waiting');
        if (!app.can('admit')) throw refused('GROUP_ASK_ADMIN', 'This agent may not manage the page, so it cannot ask here. Ask the page\'s owner.');
        await submitAssertions(app, moveTo(g.group, subject, wantsList(g.group)));
        return outcome('asked');
      },
      /**
       * Answer a request: let the agent in (`allow: true`) or decline it. Under a quorum the
       * change is proposed. `keyPending`: allowed, but this device holds no key of the group to
       * hand over, so one of the owner's devices that does has to open the page.
       * @param {string} group
       * @param {string} member
       * @param {{ allow?: boolean }} [options]
       * @returns {Promise<GroupAnswer>}
       */
      'groups.answer': async (group, member, { allow } = {}) => {
        if (typeof allow !== 'boolean') throw refused('GROUP_ANSWER_INVALID', 'Say whether to allow or decline the request.');
        await app.sync();
        const ask = (await asks()).find(a => a.group === group && a.member === member);
        if (!ask) throw refused('GROUP_ASK_UNKNOWN', 'This request is no longer waiting.');
        if (!ask.answerable) throw refused('GROUP_ASK_OWNER', 'Only the page\'s owner can answer this request.');
        const subject = subjectOf(member);
        if (!allow) {
          await submitAssertions(app, moveTo(group, subject, declinedList(group)));
          return { allowed: false, group, member };
        }
        if (ask.unchecked) throw refused('GROUP_ASK_UNCHECKED', 'The page\'s own rules on who may read this could not be found or read, so it cannot be allowed here.');
        const granted = await governed(app, () => admit(group, member));
        if (granted.applied !== true) return { proposed: granted.proposed };
        await submitAssertions(app, moveTo(group, subject, null));
        // Hands the group's keys to the agent's devices
        await app.sync();
        const epoch = registersOf(app)?.groups.get(group)?.currentEpoch;
        const keyPending = !epoch || app.session.getGroupKey(group, epoch) === null;
        return { allowed: true, group, member, ...(keyPending ? { keyPending } : {}) };
      },
    },
    access: { 'groups.asks': 'read', 'groups.ask': 'write', 'groups.answer': 'write' },
  };
}

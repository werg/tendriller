// The page log that an assistant starts for a page it made. Such a page has no log until a device of its
// owner opens it, and with no log there is nowhere to keep its source or its app. So the first commit of its
// source starts the log, as an agent program does for the page it made: the connection's device makes it and, in
// the log's first fact, hands it to the owner's account. The first keys go to the host's central access and to the
// owner's Home in the same request, so the owner's devices open the page with nobody else online.
//
// The connection stays an administrator only until the topics of the page's source and releases have their
// programs (`finishHostedPageLog`, in the same call). Then it has what the owner's device gives any assistant
// (session/log-assistants.ts): it writes, and publishes if its owner lets it.
//
// Where neither central access nor Home may hold the page's keys, only this connection could, and it is there only
// while it is called: then the owner opens the page first. A Home, a page whose owners keep the host out of its
// order, and an account that wants every new page paranoid are left to a device too.
import { createLog, generateEpochKey, groupEpoch, notaryPolicy } from '@chronolog/peer-session/log-service';
import { seedStandardModules } from '@chronolog/peer-session/kernel';
import type { AuthorityAssertion, LogApplicationSession, LogPrincipalIdentity, LogServiceApi } from '@chronolog/peer-session/log-service';
import { createAuthorityEntry, decodeEntry, readEntry } from './log-authority';
import { bytesToHex } from '../../contract/codec.ts';
import { publishingRights, publishingRole } from '../../contract/assistant-publishing.ts';
import { initialReleaseBindings } from '../../contract/private-publication.ts';
import { SOURCE_BINDING } from '../../contract/source.ts';
import { firstCentralAccess, firstHomeKeyring, firstLockboxes, type FirstKeyring } from '../../contract/first-keyrings.ts';
import { declaredGroups, groupPolicyAssertions, logGroupPolicy, type KeyGroupPolicy } from '../../contract/page-groups.ts';
import { PAGE_HOST_SETTLEMENT } from '../../contract/page-log-defaults.ts';
import { ROOT } from '../../contract/topic-readers.ts';
import { centralAccessOffer } from './central-access';
import { knownPageOwner } from './host-keys';
import { HttpError } from './http';
import { AGENTS_GROUP, OWNERS_GROUP, PAGE, SIGNED_IN, accountSubject } from './log-authority';
import { logServiceHost, openLogForConnection, pageLogId, pageLogTerms } from './log-service';
import type { AssistantAccount } from './assistant-access';
import type { Tendril } from './tendril';

/** What a log's registers hold of rights before anybody stated any. */
const NEW_LOG = { grants: new Map(), capabilities: new Map(), roleDefs: new Map(), releases: new Map(), routes: new Map(), branchPolicies: new Map(), timeMs: 0 };
/** Everybody, signed in or not. */
const ANYONE = '@anyone';
const newGroup = (): string => bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
const openFirst = (why: string): HttpError => new HttpError(409, 'application_uninitialized', `${why} Its owner opens the page once in a browser, and then this works.`);

/** The connection whose device has yet to finish the log it started. */
const STARTING = 'hosted_log_start';

/**
 * Start the page's log as `identity`, the device of the hosted connection `accountId` (`mcp:<grant>`).
 * `manifest` is the page's `tendril.json`: its key groups exist from the log's start or never. `assistants` are
 * the account's that may use the page (`assistantLogAccounts`), this one among them.
 */
export async function startHostedPageLog(
  t: Tendril,
  identity: LogPrincipalIdentity,
  accountId: string,
  { manifest, assistants }: { readonly manifest: { readonly groups?: unknown } | null; readonly assistants: readonly AssistantAccount[] },
): Promise<void> {
  if (pageLogId(t) !== null) return;
  const terms = pageLogTerms(t), owner = t.db.get<string | null>('owner_account', null);
  if (owner === null) throw openFirst('This page belongs to nobody yet.');
  if (terms.restoring) throw openFirst('This page is waiting for its history to be restored from a device that holds it.');
  if (terms.home) throw openFirst('A Home is started by one of its owner’s devices.');
  if (terms.finality === 'owners') throw openFirst('This page’s owners keep the host out of its order.');
  const account = await t.env.ACCOUNTS.prepare('SELECT a.default_paranoid,t.made_by_assistant FROM tendrils t JOIN accounts a ON a.id=t.owner_account WHERE t.id=?').bind(t.tid).first<{ default_paranoid: number; made_by_assistant: number }>();
  if (account?.made_by_assistant !== 1) throw openFirst('This page has no log yet.');
  if (!assistants.some(at => at.accountId === accountId && at.role === 'writer')) throw new HttpError(403, 'write_not_permitted');
  if (account?.default_paranoid) throw new HttpError(403, 'paranoid_hosted_mcp', 'This account makes its pages paranoid, which turns hosted MCP off.');

  if (manifest === null) throw new HttpError(400, 'manifest_missing', 'The first commit of a page has its tendril.json, such as {"format":"tendriller-page/v1","name":"shop"}: what it says of key groups holds from the start.');
  const privateLog = !t.db.get<boolean>('open_readers', false);
  let groups: ReturnType<typeof declaredGroups>;
  try { groups = declaredGroups(manifest); } catch (error) { throw new HttpError(400, 'group_declaration_invalid', error instanceof Error ? error.message : String(error)); }
  const about = await knownPageOwner(t);
  const central = firstCentralAccess(await centralAccessOffer(t, { owner: about }));
  const homeInbox = about?.homeInbox ?? null;
  const needsKeys = privateLog || Object.keys(groups).length > 0;
  if (needsKeys && central === null && homeInbox === null) throw openFirst('Only its owner’s devices may hold this page’s keys.');

  const agent = accountSubject(accountId);
  const pageGrants = [
    { subject: SIGNED_IN, role: 'writer', target: PAGE },
    { subject: OWNERS_GROUP, role: 'owner', target: PAGE },
    { subject: agent, role: 'admin', target: PAGE },
  ];
  const policies = Object.values(groups).map(decl => ({ label: decl.label, group: newGroup(), agents: decl.agents, policy: logGroupPolicy(decl, { pageGrants }) }));
  // Groups that keep agents out get their first key from the owner's device: this one never sees it
  const holds = (p: { readonly agents?: false; readonly policy: KeyGroupPolicy }): boolean =>
    p.agents !== false && (p.policy === null || p.policy.some(g => g.subject === AGENTS_GROUP || g.subject === agent));
  const pageGroup = newGroup();
  const keys = [...(privateLog ? [pageGroup] : []), ...policies.filter(holds).map(p => p.group)].map(group => ({ group, key: generateEpochKey() }));

  const assertions: AuthorityAssertion[] = [
    ...policies.flatMap(p => groupPolicyAssertions(p.group, p.policy)),
    ...(privateLog ? [] : [{ relation: 'grant' as const, subject: ANYONE, role: 'reader', target: PAGE }]),
    { relation: 'group_member', group: OWNERS_GROUP, member: accountSubject(owner) },
    { relation: 'grant', subject: OWNERS_GROUP, role: 'owner', target: PAGE },
    ...(assistants.some(at => at.publishes) ? publishingRole(NEW_LOG) : []),
    ...assistants.flatMap(({ accountId: id, role, publishes }): AuthorityAssertion[] => {
      const subject = accountSubject(id);
      return [{ relation: 'group_member', group: AGENTS_GROUP, member: subject }, { relation: 'grant', subject, role: subject === agent ? 'admin' : role, target: PAGE },
        ...(publishes ? publishingRights(NEW_LOG, subject).lacking.map(right => ({ relation: 'grant' as const, subject, ...right })) : [])];
    }),
    { relation: 'revoke_grant', subject: agent, role: 'owner', target: PAGE },
    { relation: 'wrap_key', wrapKeyHex: bytesToHex(identity.wrapPublicKey) },
    ...keys.map(k => ({ relation: 'group_epoch' as const, ...groupEpoch(k.group, k.key) })),
  ];
  const service = logServiceHost(t).service;
  const opener = {
    info: () => service.info(),
    openLog: async (params: Parameters<LogServiceApi['openLog']>[0]) => {
      const { logId, createdAtMs } = params.genesis;
      const home = keys.length ? await firstHomeKeyring(homeInbox, logId) : null;
      const keyrings: FirstKeyring[] = [keys.length ? central : null, home].filter(k => k !== null);
      // The keyrings first: once the fact hands the page over, its author names no owner
      const first = createAuthorityEntry({ logId, author: identity, authorTimeMs: createdAtMs, assertions: [...keyrings.flatMap(k => k.assertions), ...assertions] });
      const stated = [...(params.entries ?? []).filter(e => e.domain === 'authority').map(e => readEntry(decodeEntry(e.entry))), first.said];
      // This device keeps nothing between calls but what is sealed to it: its own copy of the keys too
      const self: FirstKeyring = { keyring: identity.publicKeyHex, wrapKey: bytesToHex(identity.wrapPublicKey), assertions: [] };
      const lockboxes = await firstLockboxes({ genesis: params.genesis, entries: stated }, [...keyrings, self], keys);
      return openLogForConnection(t, {
        ...params,
        entries: [...(params.entries ?? []), { domain: 'authority', entry: first.entry, keys: first.keys, ...(lockboxes.length ? { lockboxes } : {}) }],
        ...(home ? { homeSeal: home.seal } : {}),
      }, accountId);
    },
  } as unknown as LogServiceApi;
  // Noted before there is a log: a request can fail with the log already there, and the next call still has to finish it
  t.db.set(STARTING, accountId);
  try {
    await createLog(opener, {
      creator: identity,
      creatorAccountId: accountId,
      finality: notaryPolicy(terms.anchorKeyHex, { ...PAGE_HOST_SETTLEMENT, ...terms.settlementWindows }),
      settings: {
        [ROOT]: { readers: privateLog ? { group: pageGroup } : 'public' },
        ...Object.fromEntries(policies.map(p => [p.label, { readers: { group: p.group } }])),
      },
      trustedIssuers: [terms.issuerPublicKeyHex],
      grants: [{ subject: SIGNED_IN, role: 'writer', target: PAGE }],
    });
  } finally { for (const { key } of keys) key.fill(0); }
}

/** Give the topics of the page's source and releases their programs, and leave the page to its owner. Nothing on any page but one this connection just started. */
export async function finishHostedPageLog(t: Tendril, app: LogApplicationSession, accountId: string): Promise<void> {
  if (t.db.get<string | null>(STARTING, null) !== accountId) return;
  const subject = accountSubject(accountId), refused = (code?: string) => new HttpError(409, 'log_refused', `Setting up the page was refused: ${code}. Try again.`);
  // Its owner's device may have been here first
  if (app.can('bind')) {
    const imports = await seedStandardModules(app.cas), module = imports[SOURCE_BINDING.module];
    if (module === undefined) throw refused('SOURCE_MODULE_MISSING');
    const bound = app.session.authority?.latest().registers.bindings;
    const missing = [{ topic: 'source', module, exportName: SOURCE_BINDING.export, imports }, ...await initialReleaseBindings(app)].filter(({ topic }) => !bound?.has(topic));
    for (const result of missing.length > 0 ? await app.session.bindTopics(missing) : []) if (result.ok === false) throw refused(result.code);
    const left = await app.session.submitAuthority([{ relation: 'grant', subject, role: 'writer', target: PAGE }, { relation: 'revoke_grant', subject, role: 'admin', target: PAGE }]);
    if (left.ok !== true) throw refused(left.code);
  }
  t.db.del(STARTING);
}

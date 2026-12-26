// A page's Git source repository on its page log (`source.*` owner extensions).
//
// Every page log has a `source` topic in its default domain (session/log-page.ts
// `PAGE_SOURCE_TOPIC`): public on a public page, under the page's key on a private one. It is bound
// to the standard `chronolog/source` module (`sourceRepo`) on first use by a device that may bind.
// The repository client (contract/source.ts `createSourceRepo`) asks the page's owner for its
// state here; it stores commits through the topic and trees and files as the page's content.
// Writers push (the module's `writer`; the first push binds the topic, which needs `bind`); published
// branches are the log's releases, routes and read policies (`branches.*`), which need `bind`.
import type { ApprovalRule } from '@chronolog/peer-session';
import { casRef, contentListNodes } from '@chronolog/peer-session/kernel';
import { domainLabel } from './log-primitives.ts';
import type { LogApplicationSession, OwnerAccess } from './log-primitives.ts';
import { bindLogTopics } from './log-bindings.ts';
import { PAGE_SOURCE_TOPIC, contentImports } from './log-page.ts';
import { putContentBatch, sourceContentOptions } from '../contract/content-batch.ts';
import type { ContentBatchItem } from '../contract/content-batch.ts';
import { readSourceTreeText } from '../contract/source.ts';
import { readDriveListText } from '../contract/vfs-write-tree.ts';

export interface SourceState {
  log: true;
  topic: string;
  /** The topic's domain. */
  domain?: string;
  /** The key group the domain is sealed to. */
  group?: string;
  repositories: readonly string[];
  logId: string;
  available: boolean;
  bound: boolean;
  sealed: boolean;
  privateLog: boolean;
  paranoid: boolean;
  canPush: boolean;
  approval: ApprovalRule | null;
  guarded: boolean;
}

const SOURCE_BINDING = Object.freeze({ module: 'chronolog/source', export: 'sourceRepo' });
const refused = (code: string, message: string): Error & { code: string } => Object.assign(Error(message), { code });

/**
 * Whether the page log has a source topic, and whether it is bound to the source module.
 */
export function sourceState(app: LogApplicationSession, topic: string = PAGE_SOURCE_TOPIC): SourceState {
  if (topic !== PAGE_SOURCE_TOPIC && (typeof topic !== 'string' || !/^repo\.[a-z][a-z0-9-]{0,47}$/u.test(topic))) {
    throw refused('source_topic_invalid', 'Use source or a repo.<name> topic.');
  }
  const declared = app.genesis.domains.flatMap(d => d.topics);
  const known = new Set([...declared, ...(app.session.authority?.latest().registers.bindings?.keys() ?? [])]);
  const available = known.has(topic) || (topic.startsWith('repo.') && app.genesis.domains.some(d => d.isDefaultDomain));
  const binding = app.session.authority?.latest().registers.bindings?.get(topic);
  const bound = Boolean(binding && binding.exportName === SOURCE_BINDING.export);
  const topicDomain = app.genesis.domains.find(d => d.topics.includes(topic)) ?? app.genesis.domains.find(d => d.isDefaultDomain) ?? null;
  const label = topicDomain ? domainLabel(topicDomain) : null;
  const approval = app.approval?.() ?? null;
  return {
    log: true,
    topic,
    ...(topicDomain ? { domain: topicDomain.domain } : {}),
    ...(label && label !== 'public' ? { group: label } : {}),
    sealed: app.session.authority?.latest().registers.isSealed?.('bind', topic) === true,
    repositories: [...known].filter(t => t === PAGE_SOURCE_TOPIC || t.startsWith('repo.')).sort(),
    logId: app.genesis.logId,
    available,
    bound,
    privateLog: (app.session.authority?.latest().registers.groups.size ?? 0) > 0 || app.genesis.domains.some(d => domainLabel(d) !== 'public'),
    paranoid: app.admissionMode === 'approval',
    canPush: app.can('writer') && (bound || app.can('bind')),
    approval,
    guarded: Boolean(approval && approval.on.includes(`topic:${topic}`)),
  };
}

/**
 * Bind the page's source topic to the source module (needs `bind`; a no-op when bound).
 */
export async function initSource(
  app: LogApplicationSession,
  topic: string = PAGE_SOURCE_TOPIC,
): Promise<{ readonly topic: string; readonly bound: true; readonly created: boolean }> {
  const state = sourceState(app, topic);
  if (!state.available) throw refused('source_unavailable', 'This page log was created without a source topic; copy the page into a new one to keep its source.');
  if (state.bound) return { topic, bound: true, created: false };
  if (app.session.authority?.latest().registers.bindings?.has(topic)) throw refused('source_topic_bound', 'This topic already has another program.');
  if (!app.can('bind')) throw refused('source_uninitialized', "This page has no source repository yet: an administrator or the page's agent runs `tendril source init` (or pushes first).");
  await bindLogTopics(app, { topics: { [topic]: SOURCE_BINDING } });
  return { topic, bound: true, created: true };
}

/**
 * Store a repository's trees and files (`[{ bytes, mediaType }]`) as the page's content, public on a
 * public log and under the topic's group (convergent) on a private one, and put them on the host
 * together (contract/content-batch.ts). Returns the content references, in order.
 */
export async function putSourceObjects(
  app: LogApplicationSession,
  topic: string | undefined,
  items: readonly ContentBatchItem[],
) {
  const state = sourceState(app, topic);
  if (!state.available) throw refused('source_unavailable', 'This page log was created without a source topic.');
  return putContentBatch(app, items, sourceContentOptions(state.privateLog, state.group));
}

/**
 * Store a drive write's file list (`text`) on a public page as the content list over it and the
 * files it names, and answer the list's root hash. For a session without a CAS of its own
 * (contract/vfs-write-tree.ts).
 */
async function putDriveList(app: LogApplicationSession, text: Uint8Array, names: readonly string[]): Promise<string> {
  const { hash } = (await app.content.store.put(text, { visibility: 'public' })) as { hash: string };
  const { root, nodes } = contentListNodes(casRef(hash), names);
  for (const node of nodes) await app.cas.put(node.bytes, node.links, 'public');
  // What the host does not take now goes with the write that declares the list
  await app.session.publishContent([root]).catch(() => undefined);
  return root;
}

/**
 * The text of a drive write's file list, what this device lacks of it fetched first.
 */
async function readDriveList(app: LogApplicationSession, tree: string): Promise<Uint8Array> {
  if (!(await app.content.has(tree.replace(/^cas:sha256-/u, '')))) await app.session.fetchContent([tree.replace(/^cas:sha256-/u, '')]);
  return readDriveListText(app.cas, tree);
}

/**
 * The `source.*` owner extensions, and `list.*` for the drive's file lists.
 */
export function sourceExtensions(app: LogApplicationSession) {
  return {
    methods: {
      'source.meta': (topic?: string) => sourceState(app, topic),
      'source.init': (topic?: string) => initSource(app, topic),
      'source.put': (topic: string | undefined, items: readonly ContentBatchItem[]) => putSourceObjects(app, topic, items),
      'source.tree': (_topic: string | undefined, ref: string) => readSourceTreeText(app, ref),
      'list.put': (text: Uint8Array, names: readonly string[]) => putDriveList(app, text, names),
      'list.read': (tree: string) => readDriveList(app, tree),
      async 'source.seal'(topic: string) {
        const state = sourceState(app, topic);
        if (!state.bound) throw refused('source_uninitialized', 'Bind the repository first.');
        const standard = await contentImports(app.cas, {});
        const binding = app.session.authority?.latest().registers.bindings.get(topic);
        if (!state.guarded || binding?.module !== standard[SOURCE_BINDING.module]) {
          throw refused('source_seal_refused', 'Guard the repository with setApproval before sealing its program.');
        }
        if (!state.sealed) {
          const result = await app.session.submitAuthority([{ relation: 'seal', action: 'bind', resource: topic }]);
          if (result.ok !== true) throw refused(result.code, 'Could not seal the repository program.');
        }
        return sourceState(app, topic).sealed;
      },
    },
    access: {
      'source.meta': 'read',
      'source.tree': 'read',
      'source.init': 'write',
      'source.put': 'write',
      'source.seal': 'write',
      'list.put': 'write',
      'list.read': 'read',
    } satisfies OwnerAccess,
  };
}

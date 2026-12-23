// A page's Git source repository on its page log (`source.*` owner extensions).
//
// Every page log has a `source` topic in its default domain (session/log-page.mjs
// `PAGE_SOURCE_TOPIC`): public on a public page, under the page's key on a private one. It is bound
// to the standard `chronolog/source` module (`sourceRepo`) on first use by a device that may bind.
// The repository client (contract/source.mjs `createSourceRepo`) asks the page's owner for its
// state here; it stores commits through the topic and trees and files as the page's content.
// Writers push (the module's `writer`; the first push binds the topic, which needs `bind`); published
// branches are the log's releases, routes and read policies (`branches.*`), which need `bind`.
import { domainLabel } from './log-primitives.mjs';
import { bindLogTopics } from './log-bindings.mjs';
import { PAGE_SOURCE_TOPIC, contentImports } from './log-page.mjs';
import { putContentBatch, sourceContentOptions } from '../contract/content-batch.mjs';
import { casRef, contentListNodes, contentResourceHashes } from '@chronolog/peer-session/kernel';
import { readDirectoryText } from '../contract/source.mjs';
import { readDriveListText } from '../contract/vfs-write-tree.mjs';

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/** @typedef {import('./log-primitives.mjs').OwnerAccess} OwnerAccess */
/** @typedef {import('../contract/content-batch.mjs').ContentBatchItem} ContentBatchItem */
/**
 * @typedef {object} SourceState
 * @property {true} log
 * @property {string} topic
 * @property {string} [domain] The topic's domain.
 * @property {string} [group] The key group the domain is sealed to.
 * @property {readonly string[]} repositories
 * @property {string} logId
 * @property {boolean} available
 * @property {boolean} bound
 * @property {boolean} sealed
 * @property {boolean} privateLog
 * @property {boolean} paranoid
 * @property {boolean} canPush
 */

const SOURCE_BINDING = Object.freeze({ module: 'chronolog/source', export: 'sourceRepo' });
const refused = (/** @type {string} */ code, /** @type {string} */ message) => Object.assign(Error(message), { code });

/**
 * Whether the page log has a source topic, and whether it is bound to the source module.
 * @param {LogApplicationSession} app
 * @param {string} [topic]
 * @returns {SourceState}
 */
export function sourceState(app, topic = PAGE_SOURCE_TOPIC) {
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
  return {
    log: true, topic,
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
  };
}

/**
 * Bind the page's source topic to the source module (needs `bind`; a no-op when bound).
 * @param {LogApplicationSession} app
 * @param {string} [topic]
 * @returns {Promise<{ readonly topic: string, readonly bound: true, readonly created: boolean }>}
 */
export async function initSource(app, topic = PAGE_SOURCE_TOPIC) {
  const state = sourceState(app, topic);
  if (!state.available) throw refused('source_unavailable', 'This page log was created without a source topic; copy the page into a new one to keep its source.');
  if (state.bound) return { topic, bound: true, created: false };
  if (app.session.authority?.latest().registers.bindings?.has(topic)) throw refused('source_topic_bound', 'This topic already has another program.');
  if (!app.can('bind')) throw refused('source_uninitialized', 'This page has no source repository yet: an administrator or the page\'s agent runs `tendril source init` (or pushes first).');
  await bindLogTopics(app, { topics: { [topic]: SOURCE_BINDING } });
  return { topic, bound: true, created: true };
}

/**
 * Store a repository's trees and files (`[{ bytes, mediaType }]`) as the page's content, public on a
 * public log and under the topic's group (convergent) on a private one, and put them on the host
 * together (contract/content-batch.mjs). Returns the content references, in order.
 * @param {LogApplicationSession} app
 * @param {string | undefined} topic
 * @param {readonly ContentBatchItem[]} items
 */
export async function putSourceObjects(app, topic, items) {
  const state = sourceState(app, topic);
  if (!state.available) throw refused('source_unavailable', 'This page log was created without a source topic.');
  return putContentBatch(app, items, sourceContentOptions(state.privateLog, state.group));
}

/** @type {WeakMap<LogApplicationSession, { readonly wanted: Set<string>, readonly done: Promise<void> }>} */
const gathering = new WeakMap();
/**
 * Fetch the named nodes, in one request with those asked for at the same moment: the folders of one
 * level of a tree are read side by side.
 * @param {LogApplicationSession} app @param {readonly string[]} hashes
 */
async function fetchTogether(app, hashes) {
  const absent = [];
  for (const hash of hashes) if (!(await app.cas.get(hash, 'public'))) absent.push(hash);
  if (!absent.length) return;
  let next = gathering.get(app);
  if (!next) {
    const wanted = new Set();
    const done = new Promise(resolve => setTimeout(resolve, 0)).then(async () => {
      gathering.delete(app);
      await app.session.fetchContent([...wanted], undefined, { links: false });
    });
    next = { wanted, done };
    gathering.set(app, next);
  }
  for (const hash of absent) next.wanted.add(hash);
  await next.done;
}

/**
 * The text of the source directory `ref`, a content list: its nodes and its text are fetched as this
 * device lacks them, never what the list links besides.
 * @param {LogApplicationSession} app
 * @param {string} ref
 */
export async function readSourceTreeText(app, ref) {
  const missing = (/** @type {string} */ hash) => refused('source_object_unavailable', `${hash} is not available from this device or the page's log.`);
  const { bytes } = await readDirectoryText(ref, {
    nodes: async hashes => {
      await fetchTogether(app, hashes);
      return Promise.all(hashes.map(async hash => {
        const node = await app.cas.get(hash, 'public');
        if (!node) throw missing(hash);
        return node;
      }));
    },
    text: async text => {
      await fetchTogether(app, contentResourceHashes([text]));
      const held = await app.content.get(/** @type {Parameters<LogApplicationSession['content']['get']>[0]} */ (text));
      if (!held) throw missing(ref);
      return held;
    },
  });
  return bytes;
}

/**
 * Store a drive write's file list (`text`) on a public page as the content list over it and the
 * files it names, and answer the list's root hash. For a session without a CAS of its own
 * (contract/vfs-write-tree.mjs).
 * @param {LogApplicationSession} app @param {Uint8Array} text @param {readonly string[]} names
 */
async function putDriveList(app, text, names) {
  const { hash } = /** @type {{ hash: string }} */ (await app.content.store.put(text, { visibility: 'public' }));
  const { root, nodes } = contentListNodes(casRef(hash), names);
  for (const node of nodes) await app.cas.put(node.bytes, node.links, 'public');
  // What the host does not take now goes with the write that declares the list
  await app.session.publishContent([root]).catch(() => undefined);
  return root;
}

/**
 * The text of a drive write's file list, what this device lacks of it fetched first.
 * @param {LogApplicationSession} app @param {string} tree
 */
async function readDriveList(app, tree) {
  if (!(await app.content.has(tree.replace(/^cas:sha256-/u, '')))) await app.session.fetchContent([tree.replace(/^cas:sha256-/u, '')]);
  return readDriveListText(app.cas, tree);
}

/**
 * The `source.*` owner extensions, and `list.*` for the drive's file lists.
 * @param {LogApplicationSession} app
 */
export function sourceExtensions(app) {
  return {
    methods: {
      'source.meta': (/** @type {string | undefined} */ topic) => sourceState(app, topic),
      'source.init': (/** @type {string | undefined} */ topic) => initSource(app, topic),
      'source.put': (/** @type {string | undefined} */ topic, /** @type {readonly ContentBatchItem[]} */ items) => putSourceObjects(app, topic, items),
      'source.tree': (/** @type {string | undefined} */ _topic, /** @type {string} */ ref) => readSourceTreeText(app, ref),
      'list.put': (/** @type {Uint8Array} */ text, /** @type {readonly string[]} */ names) => putDriveList(app, text, names),
      'list.read': (/** @type {string} */ tree) => readDriveList(app, tree),
      async 'source.seal'(/** @type {string} */ topic, /** @type {string} */ server) {
        const state = sourceState(app, topic);
        if (!state.bound) throw refused('source_uninitialized', 'Bind the repository first.');
        const policy = /** @type {{ readonly server?: string, readonly owner?: string } | null} */ (await app.query(topic, { kind: 'mainApproval' }));
        const standard = await contentImports(app.cas, {});
        const binding = app.session.authority?.latest().registers.bindings.get(topic);
        if (!policy || policy.server !== server || policy.owner !== app.publicKeyHex || binding?.module !== standard[SOURCE_BINDING.module]) {
          throw refused('source_seal_refused', 'Check the protected repository, server key and enrolling device.');
        }
        if (!state.sealed) {
          const result = await app.session.submitAuthority([{ relation: 'seal', action: 'bind', resource: topic }]);
          if (result.ok !== true) throw refused(result.code, 'Could not seal the repository program.');
        }
        return sourceState(app, topic).sealed;
      },
    },
    access: /** @type {OwnerAccess} */ ({ 'source.meta': 'read', 'source.tree': 'read', 'source.init': 'write', 'source.put': 'write', 'source.seal': 'write', 'list.put': 'write', 'list.read': 'read' }),
  };
}

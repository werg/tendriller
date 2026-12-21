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
import { putContentBatch } from '../contract/content-batch.mjs';

const SOURCE_BINDING = Object.freeze({ module: 'chronolog/source', export: 'sourceRepo' });
const refused = (code, message) => Object.assign(Error(message), { code });

/** Whether the page log has a source topic, and whether it is bound to the source module. */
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

/** Bind the page's source topic to the source module (needs `bind`; a no-op when bound). */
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
 */
export async function putSourceObjects(app, topic, items) {
  const state = sourceState(app, topic);
  if (!state.available) throw refused('source_unavailable', 'This page log was created without a source topic.');
  return putContentBatch(app, items, state.privateLog
    ? { visibility: 'private', ...(state.group ? { group: state.group } : {}), deduplicate: true }
    : { visibility: 'public' });
}

/** The `source.*` owner extensions. */
export function sourceExtensions(app) {
  return {
    methods: {
      'source.meta': topic => sourceState(app, topic),
      'source.init': topic => initSource(app, topic),
      'source.put': (topic, items) => putSourceObjects(app, topic, items),
      async 'source.seal'(topic, server) {
        const state = sourceState(app, topic);
        if (!state.bound) throw refused('source_uninitialized', 'Bind the repository first.');
        const policy = await app.query(topic, { kind: 'mainApproval' });
        const standard = await contentImports(app.cas, {});
        const binding = app.session.authority.latest().registers.bindings.get(topic);
        if (!policy || policy.server !== server || policy.owner !== app.publicKeyHex || binding.module !== standard[SOURCE_BINDING.module]) {
          throw refused('source_seal_refused', 'Check the protected repository, server key and enrolling device.');
        }
        if (!state.sealed) {
          const result = await app.session.submitAuthority([{ relation: 'seal', action: 'bind', resource: topic }]);
          if (!result.ok) throw refused(result.code, 'Could not seal the repository program.');
        }
        return sourceState(app, topic).sealed;
      },
    },
    access: { 'source.meta': 'read', 'source.init': 'write', 'source.put': 'write', 'source.seal': 'write' },
  };
}

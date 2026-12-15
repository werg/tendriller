// A page's Git source repository on its page log (`source.*` owner extensions).
//
// Every page log has a `source` topic in its default domain (session/log-page.mjs
// `PAGE_SOURCE_TOPIC`): public on a public page, under the page's key on a private one. It is bound
// to the standard `chronolog/source` module (`sourceRepo`) on first use by a device that may bind.
// The repository client (contract/source.mjs `createSourceRepo`) asks the page's owner for its
// state here; it stores commits through the topic and trees and files as the page's content.
// Writers push (the module's `writer`; the first push binds the topic, which needs `bind`); published
// branches are the log's releases, routes and read policies (`branches.*`), which need `bind`.
import { domainLabel } from '@chronolog/peer-session';
import { bindLogTopics } from './log-bindings.mjs';
import { PAGE_SOURCE_TOPIC } from './log-page.mjs';

const SOURCE_BINDING = Object.freeze({ module: 'chronolog/source', export: 'sourceRepo' });
const refused = (code, message) => Object.assign(Error(message), { code });

/** Whether the page log has a source topic, and whether it is bound to the source module. */
export function sourceState(app) {
  const available = app.genesis.domains.some(d => d.topics.includes(PAGE_SOURCE_TOPIC));
  const binding = app.session.authority?.latest().registers.bindings?.get(PAGE_SOURCE_TOPIC);
  const bound = Boolean(binding && binding.exportName === SOURCE_BINDING.export);
  return {
    log: true,
    logId: app.genesis.logId,
    available,
    bound,
    privateLog: (app.session.authority?.latest().registers.groups.size ?? 0) > 0 || app.genesis.domains.some(d => domainLabel(d) !== 'public'),
    paranoid: app.admissionMode === 'approval',
    canPush: app.can('writer') && (bound || app.can('bind')),
  };
}

/** Bind the page's source topic to the source module (needs `bind`; a no-op when bound). */
export async function initSource(app) {
  const state = sourceState(app);
  if (!state.available) throw refused('source_unavailable', 'This page log was created without a source topic; copy the page into a new one to keep its source.');
  if (state.bound) return { topic: PAGE_SOURCE_TOPIC, bound: true, created: false };
  if (!app.can('bind')) throw refused('source_uninitialized', 'This page has no source repository yet: an administrator or the page\'s agent runs `tendril source init` (or pushes first).');
  await bindLogTopics(app, { topics: { [PAGE_SOURCE_TOPIC]: SOURCE_BINDING } });
  return { topic: PAGE_SOURCE_TOPIC, bound: true, created: true };
}

/** The `source.*` owner extensions. */
export function sourceExtensions(app) {
  return {
    methods: {
      'source.meta': () => sourceState(app),
      'source.init': () => initSource(app),
    },
    access: { 'source.meta': 'read', 'source.init': 'write' },
  };
}

// The pages this page builds on (`upstreams.*` owner extensions; contract/source-upstreams.mjs), run
// where the page log is open: they fetch from other pages and read their logs, which a tab does not.
//
// `upstreams.list`, `files`, `add`, `update` and `remove` take the arguments of the source tools of the
// same name (contract/source-tools.mjs). `upstreams.start` gives a page made by "Use this app" its
// source, once: a tendril.json that lists that app.
import { notedWrites } from './log-refusals.mjs';
import { sourceExtensions } from './log-source.mjs';

/** @typedef {import('@chronolog/peer-session/log-service').LogApplicationSession} LogApplicationSession */
/**
 * @typedef {Record<'upstreams.list' | 'upstreams.files' | 'upstreams.add' | 'upstreams.update' | 'upstreams.remove', (args?: Record<string, unknown>) => Promise<unknown>> & { 'upstreams.start': (options?: Readonly<Record<string, unknown>>) => ReturnType<typeof import('../contract/source-upstreams.mjs').startOnUpstream> }} UpstreamMethods
 */
/**
 * How it reaches other pages: `sandbox` makes the sandbox one upstream's log runs in (closing that log
 * disposes it: never the page's own) over `builtins`, default the runtime's own; `fetch`, default `fetch`.
 * @typedef {Pick<import('../contract/source-upstreams-types.mjs').UpstreamContext, 'sandbox' | 'builtins' | 'fetch'>} UpstreamReach
 */

const TOOLS = { 'upstreams.list': 'source_upstreams', 'upstreams.files': 'source_upstream_files', 'upstreams.add': 'source_upstream_add', 'upstreams.update': 'source_upstream_update', 'upstreams.remove': 'source_upstream_remove' };
const READS = new Set(['upstreams.list', 'upstreams.files']);

/**
 * `upstreams.list`, `files`, `add`, `update`, `remove` (contract/source-tools.mjs arguments) and `upstreams.start`.
 * @param {LogApplicationSession} app @param {UpstreamReach} [reach]
 * @returns {{ readonly methods: UpstreamMethods, readonly access: Readonly<Record<string, 'read' | 'write'>> }}
 */
export function upstreamExtensions(app, { sandbox, builtins, fetch: reach } = {}) {
  const source = sourceExtensions(app).methods;
  const context = { ...(sandbox ? { sandbox } : {}), ...(builtins ? { builtins } : {}), ...(reach ? { fetch: reach } : {}) };
  // A refused commit throws to whoever called, who tells it
  const noted = notedWrites(id => app.acknowledgeRefusal(id));
  // The `source.*` methods by name, as a repository calls them
  const owner = /** @type {Record<string, (...args: unknown[]) => unknown>} */ (/** @type {unknown} */ (source));
  const repository = async () => (await import('../contract/source.mjs')).createSourceRepo(/** @type {import('../contract/source-types.mjs').SourceSession} */ (/** @type {unknown} */ ({
    identity: { publicKey: app.publicKeyHex }, content: app.content,
    query: (/** @type {string} */ topic, /** @type {unknown} */ input) => app.query(topic, input),
    submit: (/** @type {Parameters<LogApplicationSession['submit']>[0]} */ params) => app.submit(params).then(noted),
    extensions: { call: async (/** @type {string} */ name, /** @type {unknown[]} */ args = []) => owner[name](...args) },
  })));
  /** @type {ReturnType<UpstreamMethods['upstreams.start']> | null} */
  let starting = null;
  // The five below from `TOOLS`, and `upstreams.start`
  const methods = /** @type {UpstreamMethods} */ (Object.fromEntries(Object.entries(TOOLS).map(([method, tool]) => [method, async (/** @type {Record<string, unknown>} */ args = {}) => {
    const { runSourceTool } = await import('../contract/source-tools.mjs');
    return runSourceTool(tool, await repository(), READS.has(method) ? args : { operationId: `upstreams-${globalThis.crypto.randomUUID()}`, ...args }, { upstreams: context });
  }])));
  methods['upstreams.start'] = options => (starting ??= (async () => {
    const { startOnUpstream } = await import('../contract/source-upstreams.mjs');
    // As the caller sent them: `startOnUpstream` and `addUpstream` check the address, log and config
    const { from, log, name, title, config } = /** @type {Partial<import('../contract/source-upstreams-types.mjs').StartOnUpstreamOptions>} */ (options ?? {});
    return startOnUpstream(await repository(), { from: /** @type {string} */ (from), log, name, title, config, operationId: `use-app-${String(log).slice(0, 64)}` }, context);
  })().finally(() => { starting = null; }));
  return { methods, access: Object.fromEntries(Object.keys(methods).map(method => [method, READS.has(method) ? 'read' : 'write'])) };
}

// The pages this page builds on (`upstreams.*` owner extensions; contract/source-upstreams.mjs), run
// where the page log is open: they fetch from other pages and read their logs, which a tab does not.
//
// `upstreams.list`, `files`, `add`, `update` and `remove` take the arguments of the source tools of the
// same name (contract/source-tools.mjs). `upstreams.start` gives a page made by "Use this app" its
// source, once: a tendril.json that lists that app.
import { sourceExtensions } from './log-source.mjs';

const TOOLS = { 'upstreams.list': 'source_upstreams', 'upstreams.files': 'source_upstream_files', 'upstreams.add': 'source_upstream_add', 'upstreams.update': 'source_upstream_update', 'upstreams.remove': 'source_upstream_remove' };
const READS = new Set(['upstreams.list', 'upstreams.files']);

/** `sandbox()` makes the sandbox each upstream's log runs in, over `builtins` (default: the runtime's own); `fetch`: how it reaches other pages. */
export function upstreamExtensions(app, { sandbox, builtins, fetch: reach } = /** @type {any} */ ({})) {
  const source = sourceExtensions(app).methods;
  const context = { ...(sandbox ? { sandbox } : {}), ...(builtins ? { builtins } : {}), ...(reach ? { fetch: reach } : {}) };
  const repository = async () => (await import('../contract/source.mjs')).createSourceRepo(/** @type {any} */ ({
    identity: { publicKey: app.publicKeyHex }, content: app.content,
    query: (topic, input) => app.query(topic, input), submit: params => app.submit(params),
    extensions: { call: async (name, args = []) => source[name](...args) },
  }));
  let starting = null;
  const methods = Object.fromEntries(Object.entries(TOOLS).map(([method, tool]) => [method, async (args = {}) => {
    const { runSourceTool } = await import('../contract/source-tools.mjs');
    return runSourceTool(tool, await repository(), READS.has(method) ? args : { operationId: `upstreams-${globalThis.crypto.randomUUID()}`, ...args }, { upstreams: context });
  }]));
  methods['upstreams.start'] = options => (starting ??= (async () => {
    const { startOnUpstream } = await import('../contract/source-upstreams.mjs');
    const { from, log, name, title, config } = options ?? {};
    return startOnUpstream(await repository(), { from, log, name, title, config, operationId: `use-app-${String(log).slice(0, 64)}` }, context);
  })().finally(() => { starting = null; }));
  return { methods, access: Object.fromEntries(Object.keys(methods).map(method => [method, READS.has(method) ? 'read' : 'write'])) };
}

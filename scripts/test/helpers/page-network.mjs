// Several pages at addresses of their own, each on the in-process host (log-page-host.mjs), and the
// network an anonymous visitor reaches them by.
import { MemoryBytesStore, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { createSourceRepo } from '../../../contract/source.mjs';
import { admissionExtensions } from '../../../session/log-admission.mjs';
import { sourceExtensions } from '../../../session/log-source.mjs';
import { imports, openLogPage, pageHost, topics } from './log-page-host.mjs';

const builtins = createBuiltinRuntime();

/** Pages by address. `net.fetch` is an anonymous visitor's network; `net.requests` what it asked. */
export function network() {
  const hosts = new Map(), opened = [], requests = [];
  let tamper = null;
  const fetch = async (input, init = {}) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    requests.push(`${url.hostname} ${url.pathname.split('/').at(-1)}`);
    const host = hosts.get(url.hostname);
    if (!host) throw new TypeError('fetch failed');
    const response = await host.fetchAs(null)(input, init);
    return tamper ? tamper(url, response) : response;
  };
  return {
    fetch, requests, hosts,
    // As a page's Worker gives them: a sandbox for each upstream log opened
    context: { fetch, builtins, sandbox: () => new QuickJsSandbox({ builtins }) },
    set tamper(value) { tamper = value; },
    async page(name, { privateLog = false } = {}) {
      const host = pageHost(), address = `https://${name}.pages.test/`, store = new MemoryBytesStore();
      hosts.set(`${name}.pages.test`, host);
      const page = await openLogPage({ base: address, store, imports, topics, privateLog, fetch: host.fetchAs('acct:owner'), builtins, syncIntervalMs: 0 });
      if (!privateLog) await admissionExtensions(page.app).methods['admission.access']('read');
      opened.push(page);
      const methods = sourceExtensions(page.app).methods;
      const session = { identity: { publicKey: page.app.publicKeyHex }, content: page.app.content, query: (topic, input) => page.app.query(topic, input), submit: params => page.app.submit(params),
        extensions: { call: async (method, args = []) => methods[method](...args) } };
      const repo = createSourceRepo(/** @type {any} */ (session));
      const push = async (patch, options = {}) => { const done = await repo.commit({ patch, message: 'change', ...options }); await page.app.sync(); return done; };
      return { address, host, page, session, repo, push, log: page.app.logId };
    },
    async close() { for (const page of opened) await page.app.close().catch(() => {}); },
  };
}

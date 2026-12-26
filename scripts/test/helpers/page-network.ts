// Several pages at addresses of their own, each on the in-process host (log-page-host.ts), and the
// network an anonymous visitor reaches them by.
import { MemoryBytesStore, createBuiltinRuntime } from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { createSourceRepo } from '../../../contract/source.ts';
import { admissionExtensions } from '../../../session/log-admission.ts';
import { sourceExtensions } from '../../../session/log-source.ts';
import { imports, openLogPage, pageHost, topics, type TestPage } from './log-page-host.ts';

const builtins = createBuiltinRuntime();

export type TamperFn = (url: URL, response: Response) => Response | Promise<Response>;

export interface NetworkPage {
  address: string;
  host: ReturnType<typeof pageHost>;
  page: TestPage;
  session: {
    identity: { publicKey: string };
    content: unknown;
    query(topic: string, input?: unknown): unknown;
    submit(params: unknown): unknown;
    extensions: { call(method: string, args?: unknown[]): Promise<unknown> };
  };
  repo: ReturnType<typeof createSourceRepo>;
  push(patch: unknown, options?: Record<string, unknown>): Promise<unknown>;
  log: string;
}

/** Pages by address. `net.fetch` is an anonymous visitor's network; `net.requests` what it asked. */
export function network() {
  const hosts = new Map<string, ReturnType<typeof pageHost>>();
  const opened: TestPage[] = [];
  const requests: string[] = [];
  let tamper: TamperFn | null = null;
  const fetchFn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    requests.push(`${url.hostname} ${url.pathname.split('/').at(-1)}`);
    const host = hosts.get(url.hostname);
    if (!host) throw new TypeError('fetch failed');
    const response = await host.fetchAs(null)(input, init);
    return tamper ? tamper(url, response) : response;
  };
  return {
    fetch: fetchFn,
    requests,
    hosts,
    // As a page's Worker gives them: a sandbox for each upstream log opened
    context: { fetch: fetchFn, builtins, sandbox: () => new QuickJsSandbox({ builtins }) },
    set tamper(value: TamperFn | null) { tamper = value; },
    async page(name: string, { privateLog = false }: { privateLog?: boolean } = {}): Promise<NetworkPage> {
      const host = pageHost();
      const address = `https://${name}.pages.test/`;
      const store = new MemoryBytesStore();
      hosts.set(`${name}.pages.test`, host);
      const page = await openLogPage({
        base: address,
        store,
        imports,
        topics,
        privateLog,
        fetch: host.fetchAs('acct:owner'),
        builtins,
        syncIntervalMs: 0,
      });
      if (!privateLog) await admissionExtensions(page.app).methods['admission.access']('read');
      opened.push(page);
      const methods = sourceExtensions(page.app).methods as Record<string, (...args: unknown[]) => unknown>;
      const session = {
        identity: { publicKey: page.app.publicKeyHex as string },
        content: page.app.content,
        query: (topic: string, input?: unknown) => page.app.query(topic, input),
        submit: (params: unknown) => page.app.submit(params),
        extensions: { call: async (method: string, args: unknown[] = []) => methods[method](...args) },
      };
      const repo = createSourceRepo(session as unknown as Parameters<typeof createSourceRepo>[0]);
      const push = async (patch: unknown, options: Record<string, unknown> = {}): Promise<unknown> => {
        const done = await repo.commit({ patch, message: 'change', ...options } as Parameters<typeof repo.commit>[0]);
        await page.app.sync();
        return done;
      };
      return { address, host, page, session, repo, push, log: page.app.logId as string };
    },
    async close(): Promise<void> {
      for (const page of opened) await page.app.close().catch(() => {});
    },
  };
}

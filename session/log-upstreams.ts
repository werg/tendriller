// The pages this page builds on (`upstreams.*` owner extensions; contract/source-upstreams.ts), run
// where the page log is open: they fetch from other pages and read their logs, which a tab does not.
//
// `upstreams.list`, `files`, `add`, `update` and `remove` take the arguments of the source tools of the
// same name (contract/source-tools.ts). `upstreams.start` gives a page made by "Use this app" its
// source, once: a tendril.json that lists that app.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { SourceSession } from '../contract/source-types.d.mts';
import type { StartOnUpstreamOptions, UpstreamContext } from '../contract/source-upstreams-types.d.mts';
import type { startOnUpstream } from '../contract/source-upstreams.ts';
import { notedWrites } from './log-refusals.ts';
import { sourceExtensions } from './log-source.ts';

export type { LogApplicationSession };

export type UpstreamMethods = Record<
  'upstreams.list' | 'upstreams.files' | 'upstreams.add' | 'upstreams.update' | 'upstreams.remove',
  (args?: Record<string, unknown>) => Promise<unknown>
> & {
  'upstreams.start': (options?: Readonly<Record<string, unknown>>) => ReturnType<typeof startOnUpstream>;
};

/**
 * How it reaches other pages: `sandbox` makes the sandbox one upstream's log runs in (closing that log
 * disposes it: never the page's own) over `builtins`, default the runtime's own; `fetch`, default `fetch`.
 */
export type UpstreamReach = Pick<UpstreamContext, 'sandbox' | 'builtins' | 'fetch'>;

const TOOLS = {
  'upstreams.list': 'source_upstreams',
  'upstreams.files': 'source_upstream_files',
  'upstreams.add': 'source_upstream_add',
  'upstreams.update': 'source_upstream_update',
  'upstreams.remove': 'source_upstream_remove',
} as const;
const READS = new Set<string>(['upstreams.list', 'upstreams.files']);

/**
 * `upstreams.list`, `files`, `add`, `update`, `remove` (contract/source-tools.ts arguments) and `upstreams.start`.
 */
export function upstreamExtensions(
  app: LogApplicationSession,
  { sandbox, builtins, fetch: reach }: UpstreamReach = {},
): { readonly methods: UpstreamMethods; readonly access: Readonly<Record<string, 'read' | 'write'>> } {
  const source = sourceExtensions(app).methods;
  const context: UpstreamReach = {
    ...(sandbox ? { sandbox } : {}),
    ...(builtins ? { builtins } : {}),
    ...(reach ? { fetch: reach } : {}),
  };
  // A refused commit throws to whoever called, who tells it
  const noted = notedWrites((id) => app.acknowledgeRefusal(id));
  // The `source.*` methods by name, as a repository calls them
  const owner = source as unknown as Record<string, (...args: unknown[]) => unknown>;
  const repository = async () =>
    (await import('../contract/source.ts')).createSourceRepo({
      identity: { publicKey: app.publicKeyHex },
      content: app.content,
      query: (topic: string, input?: unknown) => app.query(topic, input),
      submit: (params: Parameters<LogApplicationSession['submit']>[0]) => app.submit(params).then(noted),
      extensions: {
        call: async (name: string, args: unknown[] = []) => {
          const method = owner[name];
          if (!method) throw new Error(`Unknown source method: ${name}`);
          return method(...args);
        },
      },
    } as unknown as SourceSession);
  let starting: ReturnType<UpstreamMethods['upstreams.start']> | null = null;
  // The five below from `TOOLS`, and `upstreams.start`
  const methods = Object.fromEntries(
    Object.entries(TOOLS).map(([method, tool]) => [
      method,
      async (args: Record<string, unknown> = {}) => {
        const { runSourceTool } = await import('../contract/source-tools.ts');
        return runSourceTool(
          tool,
          await repository(),
          READS.has(method) ? args : { operationId: `upstreams-${globalThis.crypto.randomUUID()}`, ...args },
          { upstreams: context },
        );
      },
    ]),
  ) as UpstreamMethods;
  methods['upstreams.start'] = (options) =>
    (starting ??= (async () => {
      const { startOnUpstream: start } = await import('../contract/source-upstreams.ts');
      // As the caller sent them: `startOnUpstream` and `addUpstream` check the address, log and config
      const { from, log, name, title, config } = (options ?? {}) as Partial<StartOnUpstreamOptions>;
      return start(
        await repository(),
        {
          from: from as string,
          log,
          name,
          title,
          config,
          operationId: `use-app-${String(log).slice(0, 64)}`,
        },
        context,
      );
    })().finally(() => {
      starting = null;
    }));
  const access: Record<string, 'read' | 'write'> = Object.fromEntries(
    Object.keys(methods).map((method) => [method, READS.has(method) ? 'read' : 'write']),
  );
  return { methods, access };
}

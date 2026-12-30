// What `tendril` does on this page, offered by the device that holds its log (`tendril.read`,
// `tendril.write`): the CLI and a terminal on the page send the operation and its arguments here, and
// it runs beside the log with this device's rights (contract/page-operations.ts). `tendril.read` runs
// only what changes nothing, so an attachment that may only read gets no more by it.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { ApplicationDefinition } from '@chronolog/peer-session';
import type { PageAgent, PageHost } from '../contract/page-operations.ts';
import { accessOf, runPageOperation } from '../contract/page-operations.ts';
import { Refusal } from '../contract/error-codes.ts';
import { privateReleaseExtensions } from '../contract/private-publication.ts';
import { checkReducerModule } from '../contract/source-tools.ts';
import type { OwnerAccess } from './log-primitives.ts';
import { sourceExtensions } from './log-source.ts';
import type { UpstreamReach } from './log-upstreams.ts';
import { branchExtensions } from './publication.ts';

export interface TendrilOptions {
  readonly definition?: unknown;
  /** The page, by its host's id. */
  readonly pageId?: string;
  /** What this device is called beside what it writes. */
  readonly label?: string | (() => string);
  /** The page's agents; without it, those its log names. */
  readonly agents?: () => Promise<readonly PageAgent[]>;
  readonly envKit?: PageHost['envKit'];
  readonly upstreams?: UpstreamReach;
}

/** Agents as the log has them: an account `agent:<id>` or a connection `mcp:<id>`, by the name it shows. */
const agentsOnLog = (app: LogApplicationSession): PageAgent[] => app.members().flatMap(({ accountId, displayName, principalHex }) =>
  /^(?:agent|mcp):/u.test(accountId ?? '') ? [{ id: accountId!.replace(/^agent:/u, ''), handle: displayName ?? null, publicKey: principalHex }] : []);

/** The chat, on a page whose declared commands and queries this device was not told. */
const CHAT = {
  id: 'chat', version: 1,
  commands: { agentMessage: { topic: 'agent/message', command: 'agentMessage', description: 'Post in the chat.' } },
  queries: { agentFeed: { topic: 'agent/message', query: 'agentFeed', description: 'Read the chat.' } },
} as unknown as ApplicationDefinition;
const chatOf = (app: LogApplicationSession): ApplicationDefinition | null =>
  app.session.authority?.latest().registers.bindings?.has('agent/message') ? CHAT : null;

export function tendrilExtensions(app: LogApplicationSession, { definition = null, pageId = app.genesis.logId, label = 'Member', agents, envKit, upstreams = {} }: TendrilOptions = {}) {
  const owner = { ...sourceExtensions(app).methods, ...branchExtensions(app).methods, ...privateReleaseExtensions(app).methods } as unknown as Readonly<Record<string, ((...args: unknown[]) => unknown) | undefined>>;
  const host = (): PageHost => ({
    app, definition: definition as ApplicationDefinition | null ?? chatOf(app), pageId,
    ownDevice: true, self: { key: app.publicKeyHex, label: typeof label === 'function' ? label() : label },
    agents: agents ?? (() => agentsOnLog(app)),
    envKit: envKit ?? (() => Promise.reject(new Refusal(409, 'os_unavailable', 'This device cannot read the package catalogue.'))),
    withUpstreams: work => work(upstreams),
    commits: {
      dryRunReducer: async (path, source) => {
        const dry = await checkReducerModule({ specifier: `@app/${path}`, source });
        if (!dry.ok) throw new Refusal(409, 'reducer_dry_run_failed', `Reducer dry-run failed for ${path}: ${dry.error}`);
      },
    },
    source: {
      identity: { publicKey: app.publicKeyHex }, content: app.content,
      query: (topic: string, input?: unknown) => app.query(topic, input),
      submit: (params: Parameters<LogApplicationSession['submit']>[0]) => app.submit(params),
      extensions: {
        call: async (name: string, args: unknown[] = []) => {
          const method = owner[name];
          if (!method) throw new Refusal(409, 'source_method_unavailable', `This device does not serve ${name}.`);
          return method(...args);
        },
      },
    } as unknown as PageHost['source'],
  });
  const run = (allowed: 'read' | 'write') => async (operation: string, args: Record<string, unknown> = {}): Promise<object> => {
    if (allowed === 'read' && accessOf(operation, args) === 'write') throw new Refusal(403, 'write_not_permitted', `${operation} changes the page, and this asked only to read.`);
    return runPageOperation(host(), operation, args);
  };
  return { methods: { 'tendril.read': run('read'), 'tendril.write': run('write') }, access: { 'tendril.read': 'read', 'tendril.write': 'write' } satisfies OwnerAccess };
}

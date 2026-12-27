import type { LogBranch } from '@chronolog/peer-session';
import type { App, Comparison } from './step-grants.ts';
import type { LiveRuns } from './live-runs.ts';

let stepGrantsPromise: Promise<typeof import('./step-grants.ts')> | null = null;
const loadStepGrants = () => (stepGrantsPromise ??= import('./step-grants.ts'));

/** What a page may ask of the games that run live, by name `live.*`: each acts as this device, with its rights in the log. */
const LIVE_METHODS = ['state', 'start', 'seat', 'loaded', 'open', 'step', 'seal', 'close', 'stretches', 'before', 'content', 'file', 'sounds', 'digest'] as const satisfies readonly (keyof LiveRuns)[];

/** Desktop's app-specific Worker methods: portable WASI step programs' grants and audits, and the games that run live. */
export default function registerDesktopExtensions({ app, privateBranch }: { app: App; privateBranch: (fork?: string | null) => Promise<LogBranch> }) {
  let compareHandler: ReturnType<typeof import('./step-grants.ts').stepExperiments> | null = null;
  let live: Promise<LiveRuns> | null = null;
  /** live-runs.ts is a module of its own, which the page gives with its first game: no other visit loads it. */
  const loadLive = (url: string) => (live ??= (import(/* @vite-ignore */ url) as Promise<typeof import('./live-runs.ts')>)
    .then(({ liveRuns }) => liveRuns({ app, privateBranch }))
    .catch(error => { live = null; throw error; }));
  const loaded = () => live ?? Promise.reject(new Error('The live games are not loaded.'));
  return {
    methods: {
      ...Object.fromEntries(LIVE_METHODS.map(name => [`live.${name}`, async (input: never) => (await loaded())[name](input)])),
      'live.load': async (url: string) => { await loadLive(url); },
      'compute.grant': async (bytes: Uint8Array) => (await loadStepGrants()).grantStep(app, bytes),
      'compute.compare': async (input: Comparison) => {
        if (!compareHandler) compareHandler = (await loadStepGrants()).stepExperiments(app);
        return compareHandler(input);
      },
      'compute.audit': async (input: { id: string; point: string }) => (await loadStepGrants()).auditStep(app, input),
      'compute.enabled': (build: string) =>
        Object.hasOwn(
          ((app.session.authority as NonNullable<typeof app.session.authority>).latest().registers.bindings.get('runs')?.config as { grants?: object } | undefined)?.grants ?? {},
          build,
        ),
    },
    access: {
      ...Object.fromEntries(LIVE_METHODS.map(name => [`live.${name}`, 'read' as const])),
      'live.load': 'read',
      'compute.compare': 'read',
      'compute.audit': 'read',
      'compute.grant': 'admin',
      'compute.enabled': 'read',
    },
    close: async () => { (await live)?.closeAll(); },
  };
}

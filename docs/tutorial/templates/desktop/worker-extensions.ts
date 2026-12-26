import type { App, Comparison } from './step-grants.ts';

let stepGrantsPromise: Promise<typeof import('./step-grants.ts')> | null = null;
const loadStepGrants = () => (stepGrantsPromise ??= import('./step-grants.ts'));

/** Desktop's app-specific Worker methods (portable WASI step-program grants & audits, lazily loaded). */
export default function registerDesktopExtensions({ app }: { app: App }) {
  let compareHandler: ReturnType<typeof import('./step-grants.ts').stepExperiments> | null = null;
  return {
    methods: {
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
      'compute.compare': 'read',
      'compute.audit': 'read',
      'compute.grant': 'admin',
      'compute.enabled': 'read',
    },
  };
}

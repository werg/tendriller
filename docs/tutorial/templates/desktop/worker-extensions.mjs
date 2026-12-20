let stepGrantsPromise = null;
const loadStepGrants = () => (stepGrantsPromise ??= import('./step-grants.mjs'));

/** Desktop's app-specific Worker methods (portable WASI step-program grants & audits, lazily loaded). */
export default function registerDesktopExtensions({ app }) {
  let compareHandler = null;
  return {
    methods: {
      'compute.grant': async bytes => (await loadStepGrants()).grantStep(app, bytes),
      'compute.compare': async input => {
        if (!compareHandler) compareHandler = (await loadStepGrants()).stepExperiments(app);
        return compareHandler(input);
      },
      'compute.audit': async input => (await loadStepGrants()).auditStep(app, input),
      'compute.enabled': build =>
        Object.hasOwn(
          app.session.authority.latest().registers.bindings.get('runs')?.config?.grants ?? {},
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

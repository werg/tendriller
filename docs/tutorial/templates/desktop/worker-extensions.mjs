let stepGrantsPromise = null;
const loadStepGrants = () => (stepGrantsPromise ??= import('./step-grants.mjs'));

/** Desktop's app-specific Worker methods (portable WASI step-program grants & audits, lazily loaded). */
/**
 * @param {{ app: import('./step-grants.mjs').App }} context
 */
export default function registerDesktopExtensions({ app }) {
  /** @type {ReturnType<typeof import('./step-grants.mjs').stepExperiments> | null} */
  let compareHandler = null;
  return {
    methods: {
      'compute.grant': async (/** @type {Uint8Array} */ bytes) => (await loadStepGrants()).grantStep(app, bytes),
      'compute.compare': async (/** @type {import('./step-grants.mjs').Comparison} */ input) => {
        if (!compareHandler) compareHandler = (await loadStepGrants()).stepExperiments(app);
        return /** @type {NonNullable<typeof compareHandler>} just set */ (compareHandler)(input);
      },
      'compute.audit': async (/** @type {{ id: string, point: string }} */ input) => (await loadStepGrants()).auditStep(app, input),
      'compute.enabled': (/** @type {string} */ build) =>
        Object.hasOwn(
          /** @type {{ grants?: object } | undefined} */ (/** @type {NonNullable<typeof app.session.authority>} a page log has authority */ (app.session.authority).latest().registers.bindings.get('runs')?.config)?.grants ?? {},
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

// Rows of this page that another page's program checks for itself, as the page's owner serves them
// (`shown.*`; Chronolog's docs/SHOWN.md). The page session offers them as `session.show`,
// `session.setSource` and `session.sources` (session/page-session.mjs).

/** @typedef {import('./log-primitives.mjs').LogApplicationSession} LogApplicationSession */
/**
 * @typedef {object} PageShown
 * @property {LogApplicationSession['show']} show Rows of a domain here, under its signers' newest statement: they go into a write on another page as `shown`. Null while nothing signed can be shown.
 * @property {LogApplicationSession['setSource']} setSource Go by another page's log and name it here; administrators only.
 * @property {() => Promise<ReturnType<LogApplicationSession['sources']>>} sources The logs this page goes by for people's rights.
 */

/** @param {LogApplicationSession} app */
export function shownExtensions(app) {
  return {
    methods: {
      'shown.show': /** @type {PageShown['show']} */ ((domain, rows, options) => app.show(domain, rows, options)),
      'shown.setSource': /** @type {PageShown['setSource']} */ ((name, source, options) => app.setSource(name, source, options)),
      'shown.sources': async () => app.sources(),
    },
    access: /** @type {const} */ ({ 'shown.show': 'read', 'shown.setSource': 'admin', 'shown.sources': 'read' }),
  };
}

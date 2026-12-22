// What a page's `domain.mjs` may say. A page log reads five declarations from it, and the rest of
// the module is the page's own code. Anything else is a setting no page log reads, and a setting
// that nothing reads must fail by name, never be ignored.
//
//   definition  the application's commands and queries (`defineApplication`)
//   imports     the pinned reducer sources, by specifier
//   topics      the topic bindings: `{ module, export?, initialState?, config?, domain? }`
//               `module: null` reserves a domain slot for a reducer installed by setup.
//   groups      the declared key groups: `{ members, agents?, topics?, policy? }`
//   observations  verified observations: `{ exports?, connections?, outbox? }`
//               (session/log-observations.mjs, docs/INFORMATION_SHARING.md)
//
// The module's other exports are code or constants the page's own files import (a view, a reducer
// source, a helper, or an UPPER_SNAKE_CASE constant like `MAX_LENGTH`): functions, strings, and
// UPPER_SNAKE_CASE constants. Any lowercase/camelCase data export (an object, array, number, or
// boolean) could be a setting intended for the host, so it is refused by name.

const APP_CONSTANT = /^[A-Z][A-Z0-9_]+$/u;

/** Declarations a page log reads from `domain.mjs`, with the fields each may carry. */
export const PAGE_DOMAIN_DECLARATIONS = Object.freeze({
  definition: Object.freeze(['id', 'version', 'commands', 'queries', 'execution']),
  imports: null,
  topics: Object.freeze(['module', 'export', 'initialState', 'config', 'domain']),
  groups: Object.freeze(['label', 'members', 'agents', 'topics', 'policy']),
  observations: Object.freeze(['exports', 'connections', 'outbox']),
});

/** @param {string} code @param {string} message */
const failure = (code, message, exit = 64) => Object.assign(Error(message), { code, exit });
const plain = (/** @type {unknown} */ value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const quoted = (/** @type {string} */ name) => `'${name}'`;

const unknownExport = (/** @type {string} */ slug, /** @type {string} */ name) => failure('DOMAIN_EXPORT_UNKNOWN',
  `${slug ? `pages/${slug}/` : ''}domain.mjs exports ${quoted(name)}, which page logs do not support. A page log reads ${Object.keys(PAGE_DOMAIN_DECLARATIONS).join(', ')} from it; ` +
  'its other exports must be functions, strings, or UPPER_SNAKE_CASE constants that the page\'s own files import.');
const unknownField = (/** @type {string} */ slug, /** @type {string} */ what, /** @type {string} */ name) => failure('DOMAIN_EXPORT_UNKNOWN',
  `${slug ? `pages/${slug}/` : ''}domain.mjs ${what} sets ${quoted(name)}, which page logs do not support. Remove it, or move it into the reducer module the page pins.`);

/**
 * Check a page's imported `domain.mjs` against what a page log supports. Throws
 * `DOMAIN_EXPORT_UNKNOWN` (exit 64) naming the first export, or field of a declaration, that no
 * page log reads. Returns the module namespace unchanged when it is fine.
 * @template {object} T
 * @param {T} domain @returns {T}
 */
export function assertPageDomain(domain, { slug = '' } = {}) {
  for (const [name, value] of Object.entries(domain ?? {})) {
    if (name === 'default') throw unknownExport(slug, name);
    if (!Object.hasOwn(PAGE_DOMAIN_DECLARATIONS, name)) {
      if (typeof value !== 'function' && typeof value !== 'string' && !APP_CONSTANT.test(name)) throw unknownExport(slug, name);
      continue;
    }
    const fields = PAGE_DOMAIN_DECLARATIONS[/** @type {keyof typeof PAGE_DOMAIN_DECLARATIONS} */ (name)];
    if (value === undefined || value === null) continue;
    if (!plain(value)) throw failure('DOMAIN_EXPORT_UNKNOWN', `${slug ? `pages/${slug}/` : ''}domain.mjs exports ${quoted(name)} as something other than an object.`);
    if (name === 'definition' || name === 'observations') {
      for (const key of Object.keys(/** @type {object} */ (value))) if (!fields?.includes(key)) throw unknownField(slug, name, key);
    } else if (fields) {
      // topics and groups map a name to one declaration each
      for (const [label, declaration] of Object.entries(/** @type {object} */ (value))) {
        if (!plain(declaration)) continue;
        for (const key of Object.keys(/** @type {object} */ (declaration))) if (!fields.includes(key)) throw unknownField(slug, `${name === 'topics' ? 'topic' : 'group'} ${quoted(label)}`, key);
      }
    }
  }
  return domain;
}

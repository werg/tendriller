// What a page's `domain.ts` (or `domain.mjs`) may say. A page log reads five declarations from it, and the rest of
// the module is the page's own code. Anything else is a setting no page log reads, and a setting
// that nothing reads must fail by name, never be ignored.
//
//   definition  the application's commands and queries (`defineApplication`)
//   imports     the pinned reducer sources, by specifier
//   topics      the topic bindings: `{ module, export?, initialState?, config?, builtins?, settings? }`
//               `module: null` reserves a domain slot for a reducer installed by setup.
//   groups      the declared key groups, by label: `{ members, agents? }`. A group holds the topic of
//               its label and all below it, so a topic's name says which group it is in. (`topics`
//               and `policy` pass here so that the group's own check says what to do instead.)
//
// The module's other exports are code or constants the page's own files import (a view, a reducer
// source, a helper, or an UPPER_SNAKE_CASE constant like `MAX_LENGTH`): functions, strings, and
// UPPER_SNAKE_CASE constants. Any lowercase/camelCase data export (an object, array, number, or
// boolean) could be a setting intended for the host, so it is refused by name.

const APP_CONSTANT = /^[A-Z][A-Z0-9_]+$/u;

/** Declarations a page log reads from `domain.ts` / `domain.mjs`, with the fields each may carry. */
export const PAGE_DOMAIN_DECLARATIONS = Object.freeze({
  definition: Object.freeze(['id', 'version', 'commands', 'queries', 'execution'] as const),
  imports: null,
  topics: Object.freeze(['module', 'export', 'initialState', 'config', 'builtins', 'settings'] as const),
  groups: Object.freeze(['label', 'members', 'agents', 'topics', 'policy'] as const),
});

type DeclarationKey = keyof typeof PAGE_DOMAIN_DECLARATIONS;

const failure = (code: string, message: string, exit = 64): Error & { code: string; exit: number } =>
  Object.assign(Error(message), { code, exit });
const plain = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const quoted = (name: string): string => `'${name}'`;

const unknownExport = (slug: string, fileName: string, name: string): Error & { code: string; exit: number } =>
  failure(
    'DOMAIN_EXPORT_UNKNOWN',
    `${slug ? `pages/${slug}/` : ''}${fileName} exports ${quoted(name)}, which page logs do not support. A page log reads ${Object.keys(PAGE_DOMAIN_DECLARATIONS).join(', ')} from it; ` +
      'its other exports must be functions, strings, or UPPER_SNAKE_CASE constants that the page\'s own files import.',
  );

const unknownField = (slug: string, fileName: string, what: string, name: string): Error & { code: string; exit: number } =>
  failure(
    'DOMAIN_EXPORT_UNKNOWN',
    `${slug ? `pages/${slug}/` : ''}${fileName} ${what} sets ${quoted(name)}, which page logs do not support. Remove it, or move it into the reducer module the page pins.`,
  );

/**
 * Check a page's imported `domain.ts` / `domain.mjs` against what a page log supports. Throws
 * `DOMAIN_EXPORT_UNKNOWN` (exit 64) naming the first export, or field of a declaration, that no
 * page log reads. Returns the module namespace unchanged when it is fine.
 */
export function assertPageDomain<T extends object>(
  domain: T,
  { slug = '', fileName = 'domain.mjs' }: { slug?: string; fileName?: string } = {},
): T {
  for (const [name, value] of Object.entries(domain ?? {})) {
    if (name === 'default') throw unknownExport(slug, fileName, name);
    if (!Object.hasOwn(PAGE_DOMAIN_DECLARATIONS, name)) {
      if (typeof value !== 'function' && typeof value !== 'string' && !APP_CONSTANT.test(name)) {
        throw unknownExport(slug, fileName, name);
      }
      continue;
    }
    const fields = PAGE_DOMAIN_DECLARATIONS[name as DeclarationKey];
    if (value === undefined || value === null) continue;
    if (!plain(value)) {
      throw failure('DOMAIN_EXPORT_UNKNOWN', `${slug ? `pages/${slug}/` : ''}${fileName} exports ${quoted(name)} as something other than an object.`);
    }
    if (name === 'definition') {
      for (const key of Object.keys(value)) {
        if (!fields?.includes(key as never)) throw unknownField(slug, fileName, name, key);
      }
    } else if (fields) {
      // topics and groups map a name to one declaration each
      for (const [label, declaration] of Object.entries(value)) {
        if (!plain(declaration)) continue;
        for (const key of Object.keys(declaration)) {
          if (!fields.includes(key as never)) {
            throw unknownField(slug, fileName, `${name === 'topics' ? 'topic' : 'group'} ${quoted(label)}`, key);
          }
        }
      }
    }
  }
  return domain;
}

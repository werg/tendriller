import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertPageDomain } from '../lib/page-domain.mjs';

/** The error the check refuses `domain` with. @returns {Error & { code?: string, exit?: number }} */
const refused = (domain, slug = 'notes') => {
  try { assertPageDomain(domain, { slug }); } catch (error) { return /** @type {Error} */ (error); }
  assert.fail('the domain was accepted');
};

test('a domain with the declarations and its own code is accepted as it is', () => {
  const domain = {
    definition: { id: 'app', version: '1', commands: {}, queries: {} },
    imports: { 'app/x': 'export default {};' },
    topics: { x: { module: 'app/x', export: 'default', initialState: {}, config: { n: 1 } } },
    groups: { journal: { members: ['owner'], agents: false, topics: ['x'] } },
    observations: { exports: [{ name: 'count', topic: 'x', path: ['n'], to: '*' }], connections: [], outbox: true },
    deriveView: () => null, VIEW_REDUCER_SOURCE: 'export default {};',
    MAX_ITEMS: 100, DEFAULT_TAGS: ['work'], PATTERN_RE: /^[a-z]+$/,
  };
  assert.equal(assertPageDomain(domain, { slug: 'notes' }), domain);
});

test('a field a declaration does not carry fails by name too', () => {
  assert.match(refused({ topics: { notes: { module: 'app/notes', seals: ['x'] } } }).message, /domain\.mjs topic 'notes' sets 'seals', which page logs do not support/u);
  assert.match(refused({ groups: { journal: { members: ['owner'], topics: [], fuel: 1 } } }).message, /group 'journal' sets 'fuel', which page logs do not support/u);
  assert.match(refused({ definition: { id: 'a', version: '1', commands: {}, queries: {}, admission: {} } }).message, /definition sets 'admission', which page logs do not support/u);
  assert.equal(refused({ topics: { notes: { module: 'app/notes', seals: 1 } } }).code, 'DOMAIN_EXPORT_UNKNOWN');
  assert.match(refused({ observations: { exports: [], inbox: true } }).message, /domain\.mjs observations sets 'inbox', which page logs do not support/u);
});

test('every bundled template\'s domain.mjs passes, so a template cannot carry a setting nothing reads', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const folders = [join(root, 'docs/tutorial/templates'), join(root, 'test/fixtures/templates'), join(root, '.tendriller/templates')];
  const domains = [join(root, 'scripts/copy-editor-app/domain.mjs')];
  for (const folder of folders) {
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder)) if (existsSync(join(folder, name, 'domain.mjs'))) domains.push(join(folder, name, 'domain.mjs'));
  }
  for (const file of domains) {
    const module = await import(pathToFileURL(file).href);
    assert.doesNotThrow(() => assertPageDomain(module, { slug: file }), file);
  }
});

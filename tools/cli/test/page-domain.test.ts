import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { assertPageDomain } from '../lib/page-domain.ts';

/** The error the check refuses `domain` with. */
const refused = (domain: Record<string, unknown>, slug = 'notes'): Error & { code?: string; exit?: number } => {
  try { assertPageDomain(domain, { slug }); } catch (error) { return error as Error & { code?: string; exit?: number }; }
  assert.fail('the domain was accepted');
};

test('a domain with the declarations and its own code is accepted as it is', () => {
  const domain = {
    definition: { id: 'app', version: '1', commands: {}, queries: {} },
    imports: { 'app/x': 'export default {};' },
    topics: { x: { module: 'app/x', export: 'default', initialState: {}, config: { n: 1 } } },
    groups: { journal: { members: ['owner'], agents: false, topics: ['x'] } },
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
  assert.match(refused({ observations: { exports: [] } }).message, /exports 'observations', which page logs do not support/u);
});

test('every bundled template\'s domain.ts passes, so a template cannot carry a setting nothing reads', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const folders = [join(root, 'docs/tutorial/templates'), join(root, 'test/fixtures/templates'), join(root, '.tendriller/templates')];
  const domains = [join(root, 'scripts/copy-editor-app/domain.ts')];
  for (const folder of folders) {
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder)) {
      const tsPath = join(folder, name, 'domain.ts');
      const mjsPath = join(folder, name, 'domain.mjs');
      if (existsSync(tsPath)) domains.push(tsPath);
      else if (existsSync(mjsPath)) domains.push(mjsPath);
    }
  }
  for (const file of domains) {
    const module = await import(pathToFileURL(file).href);
    assert.doesNotThrow(() => assertPageDomain(module, { slug: file }), file);
  }
});

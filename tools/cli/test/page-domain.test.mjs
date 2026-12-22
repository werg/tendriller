import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { diagnosticFinding } from '@tendriller/core/diagnostics';
import { assertPageDomain, PAGE_DOMAIN_DECLARATIONS } from '../lib/page-domain.mjs';

const GENERIC = /Inspect the original error locally and reconnect the retained owner/u;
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
  assert.deepEqual(Object.keys(PAGE_DOMAIN_DECLARATIONS), ['definition', 'imports', 'topics', 'groups', 'observations']);
});

test('an export no page log reads fails by name, whatever it is called', () => {
  for (const name of ['seals', 'admission', 'consensus', 'anythingElse']) {
    const error = refused({ imports: {}, topics: {}, [name]: { frozen: ['x'] } });
    assert.equal(error.code, 'DOMAIN_EXPORT_UNKNOWN');
    assert.equal(error.exit, 64);
    assert.equal(error.message.split(', which page logs do not support')[0], `pages/notes/domain.mjs exports '${name}'`);
  }
  // Data of any shape is a setting for the host, so a number or a flag is refused as well
  assert.equal(refused({ fuel: 1_000_000 }).code, 'DOMAIN_EXPORT_UNKNOWN');
  assert.equal(refused({ signalPolicy: true }).code, 'DOMAIN_EXPORT_UNKNOWN');
  assert.equal(refused({ list: ['a'] }).code, 'DOMAIN_EXPORT_UNKNOWN');
  assert.equal(refused({ default: () => null }).code, 'DOMAIN_EXPORT_UNKNOWN');
  assert.match(refused({ seals: {} }).message, /^pages\/notes\/domain\.mjs exports 'seals', which page logs do not support\./u);
  assert.match(refused({ seals: {} }, '').message, /^domain\.mjs exports 'seals', which page logs do not support\./u);
});

test('a field a declaration does not carry fails by name too', () => {
  assert.match(refused({ topics: { notes: { module: 'app/notes', seals: ['x'] } } }).message, /domain\.mjs topic 'notes' sets 'seals', which page logs do not support/u);
  assert.match(refused({ groups: { journal: { members: ['owner'], topics: [], fuel: 1 } } }).message, /group 'journal' sets 'fuel', which page logs do not support/u);
  assert.match(refused({ definition: { id: 'a', version: '1', commands: {}, queries: {}, admission: {} } }).message, /definition sets 'admission', which page logs do not support/u);
  assert.equal(refused({ topics: { notes: { module: 'app/notes', seals: 1 } } }).code, 'DOMAIN_EXPORT_UNKNOWN');
  assert.match(refused({ observations: { exports: [], inbox: true } }).message, /domain\.mjs observations sets 'inbox', which page logs do not support/u);
});

test('the refusal has a specific next action, never the generic one', () => {
  const finding = diagnosticFinding(refused({ seals: {} }));
  assert.doesNotMatch(finding.nextAction, GENERIC);
  assert.match(finding.nextAction, /definition, imports, topics, groups and observations/u);
});

test('every bundled template\'s domain.mjs passes, so a template cannot carry a setting nothing reads', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const folders = [join(root, 'docs/tutorial/templates'), join(root, 'test/fixtures/templates'), join(root, '.tendriller/templates')];
  const domains = [join(root, 'scripts/copy-editor-app/domain.mjs')];
  for (const folder of folders) {
    if (!existsSync(folder)) continue;
    for (const name of readdirSync(folder)) if (existsSync(join(folder, name, 'domain.mjs'))) domains.push(join(folder, name, 'domain.mjs'));
  }
  assert.ok(domains.length >= 8, `found ${domains.length} template domains`);
  for (const file of domains) {
    const module = await import(pathToFileURL(file).href);
    assert.doesNotThrow(() => assertPageDomain(module, { slug: file }), file);
  }
});

test('every bundled setup.mjs hands each genesis option to initializePageData, so none is dropped', async () => {
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const setups = [];
  for (const folder of [join(root, 'docs/tutorial/templates'), join(root, 'test/fixtures/templates'), join(root, '.tendriller/templates')]) {
    for (const name of readdirSync(folder)) if (existsSync(join(folder, name, 'setup.mjs'))) setups.push(join(folder, name, 'setup.mjs'));
  }
  assert.ok(setups.length >= 1, `found ${setups.length} custom setup scripts`);
  const { readFile } = await import('node:fs/promises');
  for (const file of setups) {
    const source = await readFile(file, 'utf8');
    const [, signature, call] = /initializePage\(context, \{([^}]*)\}[^]*?initializePageData\(context, \{([^}]*)\}/u.exec(source) ?? [];
    assert.ok(signature && call, `${file} reads its options and calls initializePageData`);
    for (const option of ['groups', 'browserFirst', 'ownerGrant', 'access', 'paranoid']) {
      assert.match(signature, new RegExp(`\\b${option}\\b`, 'u'), `${file} takes ${option}`);
      assert.match(call, new RegExp(`\\b${option}\\b`, 'u'), `${file} passes ${option}`);
    }
  }
});

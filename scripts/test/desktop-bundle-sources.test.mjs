// Every Desktop app bundle records what it was built from (chronolog-os scripts/desktop-apps/provenance.mjs:
// the app's sources, the bridge it embeds, the design CSS and lenses it takes from this repo, the upstream
// package versions) beside its digest. A bundle packed before a source changed ships the old behavior and
// nothing says so: the puzzles, Fifteen and NetHack went a week with a bridge that never labelled their
// documents (desktop-bundle-bridge.test.mjs checks that one feature; this checks every input of every app).
//
//   - With a Chronolog OS checkout beside this one (../chronolog-os, or CHRONOLOG_OS_DIR) each bundle's
//     record is compared with the hash of the sources on disk now, and the stale bundles are named.
//   - Without one, only what the committed bundles record can be checked: that each has a record, that the
//     record is consistent, and that no bundle sits in both template directories. The test says so out
//     loud, and DESKTOP_BUNDLES_REQUIRE_CHRONOLOG_OS=1 (for a CI that checks the sibling out) makes the
//     missing checkout a failure.
// To rebuild: cd ../chronolog-os && npm run desktop-apps:build -- [ids…] --tendriller ../tendriller
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { puzzleGames } from '../../docs/tutorial/templates/desktop/gui-catalog.mjs';

const root = resolve(import.meta.dirname, '../..');
const templates = join(root, 'docs/tutorial/templates');
const inline = join(templates, 'desktop');
const external = join(templates, 'desktop-assets');
const sibling = resolve(root, process.env.CHRONOLOG_OS_DIR || '../chronolog-os');
const SCHEME = 1;

/** Every `{ digest, … }` document in a directory: the app bundles (parts are bare strings, licenses have no digest). */
function bundlesIn(directory) {
  const found = {};
  for (const file of readdirSync(directory).filter(name => name.endsWith('.json')).sort()) {
    const content = JSON.parse(readFileSync(join(directory, file), 'utf8'));
    if (typeof content?.digest === 'string') found[file] = content;
  }
  return found;
}

/** What a bundle's record lacks without the sources to compare it with (the hash is provenance.mjs's sourceRecord). */
function recordProblems(bundle) {
  const source = bundle.source;
  if (!source) return ['records no source: it was not built by `npm run desktop-apps:build`'];
  const problems = [];
  if (source.scheme !== SCHEME) problems.push(`records hashing scheme ${source.scheme}, this test knows ${SCHEME}`);
  if (!source.files || !Object.keys(source.files).length) problems.push('records no input files');
  else {
    for (const [name, digest] of Object.entries(source.files)) if (!/^[a-f0-9]{64}$/.test(digest)) problems.push(`records a bad hash for ${name}`);
    if (!Object.keys(source.files).some(name => name.startsWith('chronolog-os/scripts/desktop-apps/'))) problems.push('records no chronolog-os app source');
  }
  const hash = createHash('sha256').update(JSON.stringify({ scheme: source.scheme, files: source.files, packages: source.packages })).digest('hex');
  if (hash !== source.sha256) problems.push('its recorded hash is not the hash of its recorded files and packages (edited by hand?)');
  return problems;
}

const goodRecord = () => {
  const files = { 'chronolog-os/scripts/desktop-apps/bridge.mjs': 'a'.repeat(64), 'tendriller/docs/x.mjs': 'b'.repeat(64) };
  const packages = { esbuild: '0.28.2' };
  return { scheme: SCHEME, sha256: createHash('sha256').update(JSON.stringify({ scheme: SCHEME, files, packages })).digest('hex'), files, packages };
};

test('recordProblems tells a consistent record from one that is missing, edited or empty', () => {
  assert.deepEqual(recordProblems({ digest: 'd', source: goodRecord() }), []);
  assert.match(recordProblems({ digest: 'd' })[0], /records no source/);
  const edited = goodRecord();
  edited.files['tendriller/docs/x.mjs'] = 'c'.repeat(64);
  assert.match(recordProblems({ digest: 'd', source: edited }).join(), /not the hash of its recorded files/);
  const empty = { ...goodRecord(), files: {} };
  assert.match(recordProblems({ digest: 'd', source: empty }).join(), /no input files/);
  const foreign = { ...goodRecord(), files: { 'tendriller/docs/x.mjs': 'b'.repeat(64) } };
  assert.match(recordProblems({ digest: 'd', source: foreign }).join(), /no chronolog-os app source/);
});

test('every Desktop app bundle records its sources consistently and sits in one template directory only', () => {
  const inlineBundles = bundlesIn(inline);
  const externalBundles = bundlesIn(external);
  const both = Object.keys(inlineBundles).filter(name => name in externalBundles);
  assert.deepEqual(both, [], 'a bundle in both directories: the page loads the one build.mjs ships, so the other changes nothing');
  const problems = [];
  for (const [file, bundle] of Object.entries({ ...inlineBundles, ...externalBundles }))
    for (const problem of recordProblems(bundle)) problems.push(`${file} ${problem}`);
  // A walk that found nothing is no evidence
  const names = [...Object.keys(inlineBundles), ...Object.keys(externalBundles)];
  for (const id of ['fifteen', 'notebook', 'life', 'life-engine', 'chess', 'excalidraw', 'nethack', 'freedoom', 'doom-engine', 'doom-source', ...puzzleGames.map(game => game.id)])
    assert.ok(names.includes(`${id}.json`), `${id}.json is a bundle with a digest`);
  assert.deepEqual(problems, [], `${problems.length} bundle problem(s). Rebuild with: cd ../chronolog-os && npm run desktop-apps:build -- --tendriller ../tendriller`);
});

test('every Desktop app bundle was built from the sources on disk', async t => {
  if (!existsSync(sibling)) {
    const message = `${sibling} is not here, so this run cannot tell whether any bundle is older than the Chronolog OS sources, ` +
      'the bridge or the design CSS it was built from. It checked only what the committed bundles record ' +
      '(the test before this one). Put a Chronolog OS checkout beside this one, or set CHRONOLOG_OS_DIR, to check them.';
    assert.notEqual(process.env.DESKTOP_BUNDLES_REQUIRE_CHRONOLOG_OS, '1', `DESKTOP_BUNDLES_REQUIRE_CHRONOLOG_OS=1 but ${message}`);
    t.diagnostic(`NOT CHECKED against sources: ${message}`);
    console.warn(`\nNOT CHECKED: Desktop bundles against their sources. ${message}\n`);
    return;
  }
  const module = join(sibling, 'scripts/desktop-apps/bundles.mjs');
  assert.ok(existsSync(module), `${sibling} is a checkout without scripts/desktop-apps/bundles.mjs: update it (git pull) so it can hash the sources`);
  const { checkBundles, describeFindings } = await import(pathToFileURL(module).href);
  const findings = await checkBundles({ tendriller: root });
  assert.equal(findings.length, 0, `${findings.length} Desktop bundle(s) are not built from the sources on disk:\n` +
    describeFindings(findings, { chronologOs: '../chronolog-os', tendriller: '../tendriller' }));
});

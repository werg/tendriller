// A browser e2e refuses to run on a dist built from another revision than the checkout it tests
// (scripts/test/browser/dist-provenance.mjs): the Desktop e2e's wm17 and wm18 ran c06d21ca's pages on a kit
// built from 11ffcc43 with uncommitted changes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { staleDist } from './browser/dist-provenance.mjs';

function repository(t) {
  const root = mkdtempSync(join(tmpdir(), 'dist-provenance-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const write = (path, text) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
  const commit = message => { git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--no-gpg-sign', '-m', message); return git('rev-parse', 'HEAD'); };
  git('init', '-q');
  write('.gitignore', 'dist/\nserver/public/\n');
  write('docs/tutorial/shared/helpers/proc-operation.mjs', 'export const assumes = [];\n');
  write('scripts/test/browser/desktop-wm-e2e.test.mjs', '// e2e\n');
  write('README.md', '# readme\n');
  write('scripts/build.mjs', "import { pack } from './lib/pack.mjs';\n");
  write('scripts/lib/pack.mjs', "import { list } from './files.mjs';\nexport const pack = list;\n");
  write('scripts/lib/files.mjs', 'export const list = [];\n');
  write('scripts/lib/test-inventory.mjs', 'export const tests = [];\n');
  write('test/artifacts/external.json', '{}\n');
  const built = commit('build');
  const provenance = value => write('dist/provenance.json', JSON.stringify(value));
  return { root, git, write, commit, built, provenance };
}

test('a dist built clean from this checkout, or from a commit that differs only in tests and notes, runs', t => {
  const r = repository(t);
  r.provenance({ source: r.built, dirty: false });
  assert.equal(staleDist(r.root), null);
  // The e2e's own commit on top of the build, a README edit and an uncommitted test edit change nothing dist holds
  r.write('scripts/test/browser/desktop-wm-e2e.test.mjs', '// e2e, stricter\n');
  r.write('README.md', '# readme, longer\n');
  r.commit('e2e only');
  r.write('scripts/test/browser/desktop-wm-e2e.test.mjs', '// e2e, uncommitted\n');
  // A package's own tests and their config, test files, and a scripts/lib module the build never imports
  r.write('runtime/test/playwright.config.ts', 'export default {};\n');
  r.write('tools/cli/test/chronolog-os.test.mjs', '// test\n');
  r.write('session/log-page.test.mjs', '// test\n');
  r.write('scripts/lib/test-inventory.mjs', 'export const tests = ["more"];\n');
  // A mutation catalogue, and dist as a link to another checkout's build (a link the ignored dist/ does not match)
  r.write('scripts/desktop-mutations.mjs', 'export const sites = [];\n');
  const elsewhere = mkdtempSync(join(tmpdir(), 'dist-provenance-build-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  renameSync(join(r.root, 'dist'), join(elsewhere, 'dist'));
  symlinkSync(join(elsewhere, 'dist'), join(r.root, 'dist'));
  assert.equal(staleDist(r.root), null);
});

test('a dist built dirty, from an unknown commit, or from a commit whose built files differ, fails naming why', t => {
  const r = repository(t);
  assert.match(staleDist(r.root), /provenance\.json is unreadable/u);
  r.provenance({ source: r.built, dirty: true });
  assert.match(staleDist(r.root) ?? '', /with uncommitted changes/u, 'a dist built dirty is refused');
  r.provenance({ source: 'f'.repeat(40), dirty: false });
  assert.match(staleDist(r.root), /which this repository does not have/u);
  r.provenance({ source: r.built, dirty: false });
  // An uncommitted change to a file the kit ships
  r.write('docs/tutorial/shared/helpers/proc-operation.mjs', 'export const assumes = ["procs"];\n');
  assert.match(staleDist(r.root), /differs in 1 file\(s\) dist is built from: docs\/tutorial\/shared\/helpers\/proc-operation\.mjs/u);
  // The same change committed after the build
  r.commit('helpers');
  assert.match(staleDist(r.root) ?? '', new RegExp(`dist was built from ${r.built.slice(0, 8)}, but this checkout \\(${r.git('rev-parse', '--short=8', 'HEAD')}`, 'u'), 'a built file committed after the build is refused');
  // The build's own scripts make what dist holds
  r.provenance({ source: r.git('rev-parse', 'HEAD'), dirty: false });
  r.write('scripts/build.mjs', "import { pack } from './lib/pack.mjs';\npack();\n");
  assert.match(staleDist(r.root) ?? '', /scripts\/build\.mjs/u, 'a change to a build script is refused');
  r.write('scripts/build.mjs', "import { pack } from './lib/pack.mjs';\n");
  // A scripts/lib module the build imports, through another, and the artifact pins under test/
  for (const path of ['scripts/lib/files.mjs', 'test/artifacts/external.json']) {
    r.provenance({ source: r.git('rev-parse', 'HEAD'), dirty: false });
    r.write(path, path.endsWith('.json') ? '{"pin":2}\n' : 'export const list = [1];\n');
    assert.match(staleDist(r.root) ?? '', new RegExp(path.replace(/[./]/gu, '\\$&'), 'u'), `a change to ${path} is refused`);
    r.commit(path);
  }
  // Markdown inside the tutorial is shipped with the kit
  r.provenance({ source: r.git('rev-parse', 'HEAD'), dirty: false });
  r.write('docs/tutorial/README.md', 'shipped\n');
  assert.match(staleDist(r.root), /docs\/tutorial\/README\.md/u);
});

test('the packed host must serve the runtime dist names from server/public, as built or as a link to the build', t => {
  const r = repository(t);
  r.provenance({ source: r.built, dirty: false });
  const runtime = 'ab'.repeat(32);
  r.write('dist/runtime/package.json', JSON.stringify({ tendriller: { runtime } }));
  r.write('server/public/_tendril/runtime/' + 'cd'.repeat(32) + '/tendril.js', '// an older build\n');
  assert.match(staleDist(r.root) ?? '', /server\/public does not serve the runtime dist names \(abababab\)/u, 'a server/public without dist\'s runtime is refused');
  // Another checkout's server/public, built with dist, linked here
  const elsewhere = mkdtempSync(join(tmpdir(), 'dist-provenance-public-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  mkdirSync(join(elsewhere, 'public/_tendril/runtime', runtime), { recursive: true });
  writeFileSync(join(elsewhere, 'public/_tendril/runtime', runtime, 'tendril.js'), '// built with dist\n');
  rmSync(join(r.root, 'server/public'), { recursive: true });
  symlinkSync(join(elsewhere, 'public'), join(r.root, 'server/public'));
  assert.equal(staleDist(r.root), null);
});

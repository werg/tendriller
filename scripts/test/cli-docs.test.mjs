// The CLI is the standalone `tendril` binary: guides and onboarding run `tendril …`. Running it through npm or Node is the
// npm kit's route, written only in a marked npm-route section that names Node 24, and nothing claims Node 22 support.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { cliDocumentFiles, lintCliDocument, lintCliDocuments } from '../lib/cli-docs-lint.mjs';

const root = resolve(import.meta.dirname, '../..');
const json = path => JSON.parse(readFileSync(join(root, path), 'utf8'));

test('no guide, README, skill or served onboarding text runs the CLI through npm or Node outside the npm route', () => {
  const files = cliDocumentFiles(root);
  for (const required of ['README.md', 'agent.md', 'AGENTS.md', 'docs/BUILD_AN_APP.md', 'docs/tools/CLI.md', 'docs/tutorial/README.md',
    'plugin/skills/connect-tendriller/SKILL.md', 'server/src/landing.ts', 'server/src/site-copy.json'])
    assert.ok(files.includes(required), `${required} is checked`);
  const problems = lintCliDocuments(root);
  assert.deepEqual(problems.map(item => `${item.file}:${item.line}: ${item.rule}: ${item.text}`), []);
});

test('the build guide installs the binary first and keeps the npm kit as a marked Node 24+ alternative', () => {
  const guide = readFileSync(join(root, 'docs/BUILD_AN_APP.md'), 'utf8');
  const install = guide.indexOf('curl -fsSL "$TENDRILLER_ORIGIN/install.sh" | sh'), npm = guide.indexOf('<!-- npm-route -->');
  assert.ok(install > 0 && npm > install, 'the binary install comes before the npm route');
  assert.match(guide, /irm \$env:TENDRILLER_ORIGIN\/install\.ps1 \| iex/);
  assert.match(guide, /Node 22 is not supported/);
  const cli = readFileSync(join(root, 'docs/tools/CLI.md'), 'utf8');
  assert.match(cli, /^## Install$/m);
  assert.match(cli, /tendril upgrade/);
});

test('the lint finds npm and Node routes to the CLI, allows them in a marked Node 24 section, and refuses Node 22 claims', () => {
  const rules = (text, file = 'docs/X.md') => lintCliDocument(file, text).map(item => item.rule.split(' (')[0]);
  assert.deepEqual(rules('Run `npx tendril status`.'), ['runs the CLI through npm or Node']);
  assert.deepEqual(rules('node node_modules/@tendriller/tools/bin/tendril.mjs agent run'), ['runs the CLI through npm or Node']);
  assert.deepEqual(rules('export PATH="$PWD/node_modules/.bin:$PATH"'), ['runs the CLI through npm or Node']);
  assert.deepEqual(rules('Add `node_modules/.bin` to your PATH.'), ['runs the CLI through npm or Node']);
  assert.deepEqual(rules('npm run init -- notes'), ['runs the CLI through npm or Node']);
  assert.deepEqual(rules('npm install ./packages/tendriller-tools-1.0.0.tgz'), ['runs the CLI through npm or Node']);
  assert.deepEqual(rules('Run `tendril page init notes`, then `npm run check` in the repository.'), []);
  assert.deepEqual(rules('<!-- npm-route -->\nOn Node 24+: `npx tendril status`\n<!-- /npm-route -->'), []);
  assert.deepEqual(rules('<!-- npm-route -->\n`npx tendril status`\n<!-- /npm-route -->'), ['npm-route section does not name Node 24']);
  assert.deepEqual(rules('<!-- npm-route -->\nNode 24\n'), ['npm-route section is never closed']);
  assert.deepEqual(rules('Use **Node 22.15+**.'), ['claims Node 22 support']);
  assert.deepEqual(rules('<!-- npm-route -->\nNode 24, or Node 22 or newer\n<!-- /npm-route -->'), ['claims Node 22 support']);
  assert.deepEqual(rules('Node 22 is not supported.'), []);
  assert.deepEqual(rules("'npx tendril page init'", 'server/src/landing.ts'), ['runs the CLI through npm or Node'], 'served copy has no npm route');
});

test('the npm kit and the repository require Node 24; the kit keeps its tendril executable', () => {
  for (const path of ['package.json', 'tools/package.json', 'docs/tutorial/package.json'])
    assert.equal(json(path).engines?.node, '>=24', path);
  const build = readFileSync(join(root, 'scripts/build-tools.mjs'), 'utf8');
  assert.match(build, /const entries = \{ tendril: 'cli\/bin\/tendril\.mjs'/, 'the tools package ships the tendril bin');
  assert.match(build, /engines: pkg\.engines/, 'the tools package declares the repository engines');
  for (const workflow of ['service.yml', 'runtime-matrix.yml']) {
    const text = readFileSync(join(root, '.github/workflows', workflow), 'utf8');
    assert.doesNotMatch(text, /node-version:\s*'?22|['"]22(?:\.15\.0)?['"]|\bnode22\b/, `${workflow} runs no Node 22`);
  }
});

// Qualification for #158/#159: a workspace installed from a previous release, whose installed
// CLI predates `workspace upgrade` and whose kit had no kit-files.json, upgrades to the new
// release by running the new kit's own tools archive, exactly as BUILD_AN_APP documents, and
// keeps its application helpers, pages and private state.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { copyTutorialSources } from '../onboarding.mjs';
import { KIT_FILES, kitFilesManifest } from '../release-composition.mjs';

const root = resolve(import.meta.dirname, '../..');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const writeJson = (path, value) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, JSON.stringify(value, null, 2) + '\n'); };
const tools = JSON.parse(readFileSync(join(root, 'dist/tools/package.json'), 'utf8'));
const toolsArchive = join(root, 'dist', `tendriller-tools-${tools.version}.tgz`);

function packageArchive(dir, file, pkg, files = {}) {
  const stage = mkdtempSync(join(tmpdir(), 'pkg-stage-'));
  try {
    writeJson(join(stage, 'package.json'), pkg);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(stage, path)), { recursive: true });
      writeFileSync(join(stage, path), content);
    }
    execFileSync('tar', ['-czf', join(dir, file), '-C', stage, '.']);
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

/** A kit directory: starter sources, composition.json, profile and packages/ with SHA256SUMS. */
function kitDirectory(dir, { source, runtime, archives, manifest }) {
  copyTutorialSources(root, dir);
  mkdirSync(join(dir, 'packages'), { recursive: true });
  const components = archives.map(({ role, file, write }) => {
    write(join(dir, 'packages'), file);
    const bytes = readFileSync(join(dir, 'packages', file));
    return { role, file, sha256: digest(bytes), size: bytes.length };
  });
  writeFileSync(join(dir, 'packages/SHA256SUMS'), components.map(item => `${item.sha256}  ${item.file}`).join('\n') + '\n');
  const body = { format: 'tendriller-release-composition-v1', version: tools.version, contract: tools.tendriller.contract,
    core: { repository: 'werg/tendriller', source, sourceTree: source, dirty: false }, runtime,
    profiles: { events: { session: 'tools', packages: ['sdk', 'tools'] } }, components };
  const composition = { ...body, id: digest(JSON.stringify(body)) };
  writeJson(join(dir, 'composition.json'), composition);
  writeJson(join(dir, 'first-app-profile.json'), { profile: 'events', session: 'tools', packages: ['sdk', 'tools'] });
  if (manifest) writeJson(join(dir, KIT_FILES), kitFilesManifest(dir, composition.id));
  return composition;
}
const sdkArchive = (source, marker) => ({ role: 'sdk', file: `tendriller-sdk-${tools.version}.tgz`, write: (dir, file) => packageArchive(dir, file,
  { name: '@tendriller/core', version: tools.version, type: 'module', tendriller: { contract: tools.tendriller.contract, sourceCommit: source } },
  { 'index.mjs': `export const release = ${JSON.stringify(marker)};\n` }) });

test('previous-release workspace with a pre-upgrade CLI upgrades through the new kit\'s own tools archive', { skip: !existsSync(toolsArchive) && 'run npm run build:tools first' }, t => {
  const scratch = mkdtempSync(join(tmpdir(), 'upgrade-bootstrap-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const work = join(scratch, 'workspace'), oldKitDir = join(scratch, 'old-kit'), newKitDir = join(scratch, 'new-kit');
  mkdirSync(work); mkdirSync(oldKitDir); mkdirSync(newKitDir);

  // Previous release: no kit-files.json, a different shared helper, and a CLI without `workspace upgrade`.
  const oldSource = '1'.repeat(40), oldRuntime = '2'.repeat(64);
  const oldCli = "#!/usr/bin/env node\nconsole.error(JSON.stringify({error:{code:'command_failed',message:'Use workspace init, join, key or adopt'}}));process.exit(64);\n";
  const oldComposition = kitDirectory(oldKitDir, { source: oldSource, runtime: oldRuntime, manifest: false, archives: [
    sdkArchive(oldSource, 'previous'),
    { role: 'tools', file: `tendriller-tools-${tools.version}.tgz`, write: (dir, file) => packageArchive(dir, file,
      { name: '@tendriller/tools', version: tools.version, type: 'module', bin: { tendril: 'bin/tendril.mjs' },
        tendriller: { contract: tools.tendriller.contract, runtime: oldRuntime, sourceCommit: oldSource } }, { 'bin/tendril.mjs': oldCli }) },
  ] });
  writeFileSync(join(oldKitDir, 'templates/notes/page.mjs'), readFileSync(join(oldKitDir, 'templates/notes/page.mjs'), 'utf8') + '// previous release\n');
  const oldKit = join(scratch, 'tendriller-first-app-previous.tgz');
  execFileSync('tar', ['-czf', oldKit, '-C', oldKitDir, '.']);

  execFileSync('tar', ['-xzf', oldKit, '-C', work]);
  const pkg = JSON.parse(readFileSync(join(work, 'package.json'), 'utf8'));
  pkg.dependencies = { '@tendriller/core': `file:packages/tendriller-sdk-${tools.version}.tgz`, '@tendriller/tools': `file:packages/tendriller-tools-${tools.version}.tgz` };
  writeJson(join(work, 'package.json'), pkg);
  execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--offline'], { cwd: work, stdio: 'pipe' });
  // Application files under kit-adjacent folders, pages and private state.
  mkdirSync(join(work, 'shared/helpers'), { recursive: true });
  writeFileSync(join(work, 'shared/helpers/app-events.mjs'), 'export const appEvents = true;\n');
  writeFileSync(join(work, 'consumers/custom-bridge.mjs'), 'export const custom = true;\n');
  mkdirSync(join(work, 'pages/inbox'), { recursive: true });
  writeFileSync(join(work, 'pages/inbox/domain.mjs'), "export { appEvents } from '../../shared/helpers/app-events.mjs';\n");
  mkdirSync(join(work, '.tendriller/agent'), { recursive: true });
  writeFileSync(join(work, '.tendriller/agent/credential.json'), '{"keep":true}');
  writeJson(join(work, 'tendriller.json'), { schemaVersion: 1, service: 'https://service.example', agent: { id: 'ag_1', handle: 'atlas' }, pages: {} });

  // #158 reproduction: the installed previous CLI cannot run the documented command.
  const stale = spawnSync(process.execPath, [join(work, 'node_modules/@tendriller/tools/bin/tendril.mjs'), 'workspace', 'upgrade', '--kit', oldKit], { cwd: work, encoding: 'utf8' });
  assert.equal(stale.status, 64);

  // New release kit carrying the real built tools archive and kit-files.json.
  const newSource = tools.tendriller.sourceCommit, newRuntime = tools.tendriller.runtime;
  const newComposition = kitDirectory(newKitDir, { source: newSource, runtime: newRuntime, manifest: true, archives: [
    sdkArchive(newSource, 'new'),
    { role: 'tools', file: `tendriller-tools-${tools.version}.tgz`, write: (dir, file) => execFileSync('cp', [toolsArchive, join(dir, file)]) },
  ] });
  const newKit = join(scratch, 'tendriller-first-app-new.tgz');
  execFileSync('tar', ['-czf', newKit, '-C', newKitDir, '.']);

  // The documented bootstrap (docs/BUILD_AN_APP.md), verbatim apart from the variables.
  const bootstrap = `set -eu
KIT_DIR=$(mktemp -d) TOOLS_DIR=$(mktemp -d)
tar -xzf "$KIT" -C "$KIT_DIR"
(cd "$KIT_DIR/packages" && sha256sum --check --quiet SHA256SUMS)
tar -xzf "$KIT_DIR"/packages/tendriller-tools-*.tgz -C "$TOOLS_DIR"
node "$TOOLS_DIR/bin/tendril.mjs" workspace upgrade --workspace "$PWD" --kit "$KIT_DIR" --previous-kit "$PREVIOUS_KIT"
rm -rf "$KIT_DIR" "$TOOLS_DIR"
`;
  const run = spawnSync('bash', ['-c', bootstrap], { cwd: work, encoding: 'utf8', env: { ...process.env, KIT: newKit, PREVIOUS_KIT: oldKit } });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(result.upgraded, true);
  assert.equal(result.verified, true);
  assert.equal(result.compositionId, newComposition.id);
  assert.equal(result.files.baseline, 'previous-kit');
  assert.ok(result.files.update.includes('templates/notes/page.mjs'));
  assert.deepEqual(result.files.conflicts, []);
  assert.deepEqual(result.files.preserved, ['consumers/custom-bridge.mjs', 'shared/helpers/app-events.mjs']);
  assert.notEqual(newComposition.id, oldComposition.id);

  assert.equal(readFileSync(join(work, 'shared/helpers/app-events.mjs'), 'utf8'), 'export const appEvents = true;\n');
  assert.equal(readFileSync(join(work, 'consumers/custom-bridge.mjs'), 'utf8'), 'export const custom = true;\n');
  assert.equal(readFileSync(join(work, '.tendriller/agent/credential.json'), 'utf8'), '{"keep":true}');
  assert.equal(readFileSync(join(work, 'templates/notes/page.mjs'), 'utf8'), readFileSync(join(root, 'docs/tutorial/templates/notes/page.mjs'), 'utf8'));
  assert.equal(JSON.parse(readFileSync(join(work, KIT_FILES), 'utf8')).compositionId, newComposition.id);
  execFileSync(process.execPath, ['--input-type=module', '-e', "const m = await import(process.argv[1]); if (m.appEvents !== true) process.exit(1);", join(work, 'pages/inbox/domain.mjs')]);

  // The upgraded install is the new CLI and verifies its own composition.
  // The workspace is the cwd's, never a TENDRIL_WORKSPACE the developer's shell sets
  const { TENDRIL_WORKSPACE: _ignored, ...env } = process.env;
  const verify = spawnSync(process.execPath, [join(work, 'node_modules/@tendriller/tools/bin/tendril.mjs'), 'workspace', 'verify'], { cwd: work, encoding: 'utf8', env });
  assert.equal(verify.status, 0, verify.stderr);
  assert.equal(JSON.parse(verify.stdout).compositionId, newComposition.id);
});

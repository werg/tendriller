import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { copySourceClosure } from './helpers/source-closure.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

function fixture(t) {
  const root = tempDir(t, 'tendriller-boundary-');
  const write = (name, value) => {
    const path = join(root, name); mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
  };
  for (const name of ['scripts', 'server/src', 'runtime/src', 'contract', 'dist/sdk']) mkdirSync(join(root, name), { recursive: true });
  // The check, and whatever it really loads (its imports, transitively), at the paths it has in the repository
  copySourceClosure(resolve(import.meta.dirname, '../..'), ['scripts/check-boundaries.mjs'], root);
  // A checkout, as the check lists the tracked files it holds to the temporary-directory rule
  execFileSync('git', ['init', '-q'], { cwd: root });
  write('server/src/host-attestation.ts', "import {signRecord} from '@chronolog/peer-session/signing';\n");
  write('session/home-link.mjs', "export { link } from './home-link-helper.mjs';\n");
  write('session/home-link-helper.mjs', "export { link } from '@chronolog/peer-session/browser';\n");
  write('dist/engine/inputs.json', ['server/src/index.ts', 'node_modules/@chronolog/peer-session/signing.mjs']);
  write('dist/engine/worker.mjs', 'export default {};\n');
  write('dist/sdk/client.mjs', 'export const client = true;\n');
  write('dist/runtime/inputs.json', ['runtime/src/kernel.ts']);
  write('dist/tools-inputs.json', ['tools/cli/lib/session.mjs', 'node_modules/@chronolog/peer-session/signing.mjs', 'node_modules/@chronolog/peer-session/browser.mjs']);
  const track = () => execFileSync('git', ['add', '-A'], { cwd: root });
  return { write, run: () => { track(); return spawnSync(process.execPath, [join(root, 'scripts/check-boundaries.mjs')], { encoding: 'utf8' }); },
    succeed: () => { track(); return execFileSync(process.execPath, [join(root, 'scripts/check-boundaries.mjs')], { encoding: 'utf8' }); } };
}

test('portable signing is allowed in declared host controls and tools consume public companions', t => {
  assert.match(fixture(t).succeed(), /boundaries passed/);
});

for (const [name, file, source] of [
  ['host cannot import an application session', 'server/src/log-service.ts', "import {bindApplicationSession} from '@chronolog/peer-session';"],
  ['unrelated host files cannot import signing', 'server/src/unrelated.ts', "import {signRecord} from '@chronolog/peer-session/signing';"],
  ['browser runtime cannot import signing', 'runtime/src/kernel.ts', "import {signRecord} from '@chronolog/peer-session/signing';"],
  ['the retired authority package is not portable', 'server/src/host-attestation.ts', "import {signRecord} from '@chronolog/authority';"],
  ['retired ordering packages are not authority', 'server/src/log-service.ts', "import {select} from '@chronolog/peer-generation/control';"],
  ['host cannot import tools', 'server/src/log-service.ts', "import {pack} from '../../tools/pack.mjs';"],
]) test(name, t => {
  const f = fixture(t); f.write(file, source);
  const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /imports application\/tool implementation/);
});

for (const [name, file, source] of [
  ['host cannot import a participant owner', 'server/src/page.ts', "import { createPageGenesis } from '../../session/admission.mjs';"],
  ['nested host files cannot import a participant owner', 'server/src/groups/org-groups.ts', "export { derive } from '../../../session/keyring.mjs';"],
  ['host cannot hide a participant owner in a dynamic import', 'server/src/page.ts', "const { createSourceRepo } = await import('../../session/source.mjs');"],
  ['host cannot import a participant owner for side effects', 'server/src/page.ts', "import '../../session/source.mjs';"],
  ['host cannot import a participant owner through a sibling path', 'server/src/page.ts', "import { x } from '../../server/../session/source.mjs';"],
  ['the contract cannot import a participant owner', 'contract/keyring.mjs', "import { x } from '../session/admission.mjs';"],
  ['the contract cannot import the host', 'contract/limits.mjs', "import { x } from '../server/src/page';"],
]) test(name, t => {
  const f = fixture(t); f.write(file, source);
  const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /sits below that layer/);
});

test('the host and tests may use the shared contract codecs and participant owners respectively', t => {
  const f = fixture(t);
  f.write('server/src/page.ts', "import { createSourceRepo } from '../../contract/source.mjs';\nexport { derive } from '../../contract/keyring.mjs';\n");
  f.write('contract/test/native.test.mjs', "import { open } from '../../session/native-rtc.mjs';\n");
  assert.match(f.succeed(), /boundaries passed/);
});

test('contract codecs may use only their declared portable Chronolog entry points', t => {
  const f = fixture(t); f.write('contract/keyring.mjs', "import { x } from '@chronolog/peer-session/native';\n");
  const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /imports application\/tool implementation/);
});

test('the compiled host Worker cannot include participant-owner code', t => {
  const f = fixture(t); f.write('dist/engine/inputs.json', ['server/src/index.ts', 'session/keyring.mjs', 'node_modules/@chronolog/peer-session/signing.mjs']);
  const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Worker includes participant-owner code session\/keyring\.mjs/);
});

for (const [name, path] of [
  ['host cannot bundle native engine', 'node_modules/@chronolog/peer-session/native.mjs'],
  ['host cannot bundle a source checkout', '../chronolog/packages/peer-session/src/session.ts'],
  ['host cannot bundle retired controls', 'node_modules/@chronolog/peer-generation/control.mjs'],
  ['host cannot bundle the retired authority package', 'node_modules/@chronolog/authority/index.mjs'],
]) test(name, t => {
  const f = fixture(t); f.write('dist/engine/inputs.json', ['node_modules/@chronolog/peer-session/signing.mjs', path]);
  const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Worker includes application\/tool dependency/);
});

test('native imports cannot hide in the compiled host Worker', t => {
  const f = fixture(t); f.write('dist/engine/worker.mjs', "import fs from 'node:fs';\n");
  const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Unexpected native Worker dependency/);
});

for (const path of ['contract/application.mjs', 'server/src/log-service.ts', '../chronolog/packages/peer-session/src/session.ts', 'node_modules/@chronolog/materializer/index.mjs'])
  test(`tools reject private application implementation: ${path}`, t => {
    const f = fixture(t); f.write('dist/tools-inputs.json', [path]);
    const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Tools must consume public artifacts/);
  });

test('browser kernel does not inherit optional application libraries', t => {
  const f = fixture(t); f.write('dist/runtime/inputs.json', ['runtime/src/kernel.ts', 'node_modules/@chronolog/peer-session/browser.mjs']);
  const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /Browser kernel includes application\/tool dependency/);
});

test('SDK cannot accidentally publish private source trees', t => {
  const f = fixture(t); f.write('dist/sdk/server/private.mjs', 'export const privateCode = true;\n');
  const result = f.run(); assert.notEqual(result.status, 0); assert.match(result.stderr, /SDK contains private implementation/);
});

for (const specifier of ['@chronolog/peer-session', '@chronolog/peer-session/kernel', '@chronolog/peer-session/native'])
  test(`main-window sharing dependencies cannot load the owner: ${specifier}`, t => {
    const f = fixture(t);
    f.write('session/home-link-helper.mjs', `export { link } from '${specifier}';\n`);
    const result = f.run();
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /session\/home-link-helper\.mjs loads an owner implementation in a main-window helper/);
  });

test('a raw temporary directory in a tracked script fails the check, which reads the tracked files of its checkout', t => {
  const f = fixture(t);
  // (spelled out at run time, so this file holds no raw call itself)
  f.write('scripts/leaky.mjs', `${'mkdtemp'}Sync(join(tmpdir(), 'leaky-'));\n`);
  const result = f.run();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /A raw temporary directory outlives a killed process/);
  assert.match(result.stderr, /scripts\/leaky\.mjs:1 /);
});

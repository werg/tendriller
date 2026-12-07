import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const walk = directory => readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? walk(join(directory, entry.name)) : [join(directory, entry.name)]);
const application = /(?:^|[/\\])(?:tendriller-contrib|chronolog(?:-db)?|components|cookbooks|recipes|examples)(?:[/\\]|$)|@tendriller\/(?:contrib|workflows)|@chronolog\//;
const tooling = /(?:^|[/\\])tools(?:[/\\]|$)|(?:node_modules[/\\])(?:ws|@modelcontextprotocol|playwright|@playwright)(?:[/\\]|$)/;
// The host admits portable v2 public-control replay (`@chronolog/authority` +
// `@chronolog/peer-session/kernel` in `blindHostMode: true`).
// Public notarization replays the public application using pinned SQLite WASM.
// Opt-in hosted MCP participants (`server/src/mcp-participant.ts`) use portable
// `@chronolog/peer-session` + deterministic `sqlite-cas.wasm` + QuickJS-NG WASM
// without storing plaintext keys or plaintext application data at rest.
const authorityImports = new Set([
  'server/src/home-recovery.ts', 'server/src/control/engine.ts', 'server/src/attestation-issuer.ts', 'server/src/host-attestation.ts',
  'server/src/peer-publications.ts', 'server/src/sync-store.ts', 'server/src/cas-mirror.ts',
  'server/src/control/state.ts', 'server/src/control/replay.ts', 'server/src/control/snapshot.ts', 'server/src/mailbox.ts', 'server/src/bytes.ts',
  'server/src/app-snapshot.ts', 'server/src/history-archive.ts', 'server/src/retained-cas.ts', 'server/src/release-tree.ts',
  'server/src/log-service.ts',
]);
// Pure wire, Git and key codecs live in `contract/` so the host and the participant owners
// share one implementation. They may use only these portable Chronolog entry points; the
// `.d.mts` declarations may also name the types of those entry points.
const contractCodecImports = new Map([
  ['contract/blueprint-codec.mjs', new Set(['@chronolog/peer-session', '@chronolog/peer-session/kernel', '@chronolog/peer-session/settlement'])],
  ['contract/blueprint-codec.d.mts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/settlement'])],
  ['contract/keyring.mjs', new Set(['@chronolog/peer-session'])],
  ['contract/keyring.d.mts', new Set(['@chronolog/peer-session'])],
  ['contract/source.mjs', new Set(['@chronolog/peer-session', '@chronolog/peer-session/kernel'])],
  ['contract/source.d.mts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/mirror'])],
]);
// Layering: `contract/` is the lowest layer, then the host (`server/`), and `session/` (participant
// owners) sits above both. A lower layer never imports a higher one; code both need moves down
// into `contract/`. There is no allowlisted exception.
const lowerLayers = new Map([
  ['server/src', /^session\//],
  ['contract', /^(?:session|server|runtime)\//],
]);
const importSpecifier = /(?:\bfrom|\bimport\s*\(|\bimport|\brequire\s*\()\s*["']([^"']+)["']/g;
const hostedMcpImports = new Set([
  'server/src/mcp-participant.ts',
  'server/src/mcp-log-session.ts',
  'server/src/log-definition.ts',
  'server/src/cloud-participants.ts',
  'server/src/steward.ts',
]);
const portableAuthority = new Set([
  '@chronolog/authority',
  ...['codec', 'definition', 'finality'].map(name => '@chronolog/authority/' + name),
  '@chronolog/peer-session/kernel',
  '@chronolog/peer-session/mirror',
]);
const portablePeerSession = new Set([
  '@chronolog/peer-session',
  '@chronolog/peer-session/kernel',
  '@chronolog/peer-session/log-service',
  '@chronolog/peer-session/mirror',
  '@chronolog/peer-session/sqlite-cas.wasm',
]);
const isPortableAuthorityArtifact = input => /^node_modules\/@chronolog\/authority\/(?:(?:index|codec|definition|admission|interpretation|settlement|effects)\.mjs|chunks\/[^/]+\.mjs)$/.test(input);
const isPortablePeerSessionArtifact = input => /^node_modules\/@chronolog\/peer-session\/(?:(?:index|kernel|log-service|mirror|settlement)\.mjs|chunks\/[^/]+\.mjs|wasm\/(?:sqlite-cas|authority-jet)\.wasm)$/.test(input);
for (const directory of ['server/src', 'runtime/src', 'contract']) for (const path of walk(join(root, directory))) {
  if (!/\.(ts|mjs|mts)$/.test(path)) continue;
  const rel = relative(root, path);
  for (const match of readFileSync(path, 'utf8').matchAll(/(?:from\s*|import\s*\(|require\s*\()\s*["']([^"']+)/g)) {
    const allowedChronolog =
      (authorityImports.has(rel) && portableAuthority.has(match[1])) ||
      // Host notices can use the portable signing validator. Browser verification stays inert.
      (rel === 'server/src/broadcasts.ts' && match[1] === '@chronolog/authority') ||
      // Explicit key handoffs load the portable HPKE owner only when used.
      (['contract/key-envelope.mjs', 'server/src/mcp-crypto.ts'].includes(rel) && match[1] === '@chronolog/peer-session') ||
      contractCodecImports.get(rel)?.has(match[1]) ||
      (rel === 'server/src/control/replay.ts' && match[1] === '@chronolog/peer-session/sqlite-cas.wasm') ||
      (['server/src/log-service.ts', 'server/src/wasm.d.ts'].includes(rel) && match[1] === '@chronolog/peer-session/log-service') ||
      (hostedMcpImports.has(rel) && portablePeerSession.has(match[1]));
    assert.ok((allowedChronolog || !application.test(match[1])) && !tooling.test(match[1]), `${rel} imports application/tool implementation ${match[1]}`);
  }
}
for (const [directory, higher] of lowerLayers) for (const path of walk(join(root, directory))) {
  const rel = relative(root, path);
  if (!/\.(ts|mjs|mts)$/.test(rel) || /(?:^|\/)test\//.test(rel)) continue;
  for (const match of readFileSync(path, 'utf8').matchAll(importSpecifier)) {
    if (!match[1].startsWith('.')) continue;
    const target = relative(root, resolve(dirname(path), match[1])).replaceAll('\\', '/');
    assert.ok(!higher.test(target), `${rel} imports ${match[1]}: ${directory} sits below that layer. Move the shared code into contract/.`);
  }
}
// Main-window sharing helpers receive an owned session interface. Their local
// dependency closure may use the portable browser API, never initialize an owner.
const sharingHelpers = ['session/home-sharing.mjs', 'session/home-unlock.mjs'];
const inspectedSharing = new Set();
while (sharingHelpers.length) {
  const path = resolve(root, sharingHelpers.pop());
  if (inspectedSharing.has(path)) continue;
  inspectedSharing.add(path);
  for (const match of readFileSync(path, 'utf8').matchAll(/(?:from\s*|import\s*\()\s*["']([^"']+)/g)) {
    const spec = match[1];
    if (spec.startsWith('@chronolog/peer-session'))
      assert.equal(spec, '@chronolog/peer-session/browser', `${relative(root,path)} loads an owner implementation in a main-window helper`);
    if (spec.startsWith('.')) sharingHelpers.push(resolve(dirname(path),spec));
  }
}
const engine = JSON.parse(readFileSync(join(root, 'dist/engine/inputs.json')));
for (const input of engine) assert.ok(!/^session\//.test(input), `Worker includes participant-owner code ${input}`);
for (const input of engine) assert.ok(!/rich-doc\.wasm/.test(input), `Worker must never include client-only rich-doc.wasm: ${input}`);
for (const input of engine) assert.ok((isPortableAuthorityArtifact(input) || isPortablePeerSessionArtifact(input) || !application.test(input)) && !tooling.test(input), `Worker includes application/tool dependency ${input}`);
const engineWasmAssetsPath = join(root, 'dist/engine/wasm-assets.json');
if (existsSync(engineWasmAssetsPath)) {
  for (const asset of JSON.parse(readFileSync(engineWasmAssetsPath, 'utf8'))) {
    assert.ok(!/rich-doc\.wasm/.test(asset), `Worker WASM assets must never include client-only rich-doc.wasm: ${asset}`);
  }
}
const workerSource = readFileSync(join(root, 'dist/engine/worker.mjs'), 'utf8');
for (const match of workerSource.matchAll(/(?:from\s*|import\s*\()\s*["'](node:[^"']+)/g))
  assert.fail(`Unexpected native Worker dependency ${match[1]}`);
assert.ok(engine.some(input => isPortableAuthorityArtifact(input)), 'The deployed engine must include the public portable authority artifact');
const toolGraph = join(root, 'dist/tools-inputs.json');
if (existsSync(toolGraph)) for (const input of JSON.parse(readFileSync(toolGraph))) {
  const path = input.replaceAll('\\', '/');
  const publicChronolog = /(?:^|\/)node_modules\/@chronolog\/(?:authority|peer-session|pack)(?:\/|$)/.test(path);
  assert.ok(!/^(?:server\/src|runtime\/src|runtime\/types|contract)\//.test(path) && (!application.test(path) || publicChronolog),
    `Tools must consume public artifacts, not private source: ${input}`);
}
const kernelPath = join(root, 'dist/runtime/inputs.json');
if (existsSync(kernelPath)) for (const input of JSON.parse(readFileSync(kernelPath))) {
  assert.ok(!application.test(input) && !tooling.test(input), `Browser kernel includes application/tool dependency ${input}`);
  assert.ok(!/(?:^|[/\\])(?:control|voice)(?:[/\\]|$)|(?:^|[/\\])(?:rules|speech[^/\\]*)\.[cm]?[jt]s$|phonon-tts/.test(input), `Browser kernel includes optional interaction code ${input}`);
}
for (const name of ['composition.lock.json', 'composition', 'server/src/archives.ts', 'server/src/assignments.ts', 'server/src/interactions.ts', 'server/src/recipe-gallery.ts'])
  assert.ok(!existsSync(join(root, name)), `Prescribed application surface remains: ${name}`);
for (const path of walk(join(root, 'dist/sdk')))
  assert.ok(!/\/server\/|\/runtime\/|\/tools\/|\/test\//.test(path), 'SDK contains private implementation');
console.log('Public API, headless runtime, Worker and optional tool boundaries passed.');

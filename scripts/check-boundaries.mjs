import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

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
  'server/src/authority.ts', 'server/src/admissions.ts', 'server/src/host-attestation.ts',
  'server/src/peer-publications.ts', 'server/src/sync-store.ts', 'server/src/cas-mirror.ts',
  'server/src/observation-proof.ts', 'server/src/control-state.ts', 'server/src/control-replay.ts', 'server/src/control-snapshot.ts', 'server/src/mailbox.ts', 'server/src/bytes.ts',
  'server/src/app-snapshot.ts', 'server/src/history-archive.ts', 'server/src/retained-cas.ts', 'server/src/release-tree.ts',
]);
const hostedMcpImports = new Set([
  'server/src/mcp-participant.ts',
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
  '@chronolog/peer-session/mirror',
  '@chronolog/peer-session/sqlite-cas.wasm',
]);
const controlArtifacts = new Set(['index', 'codec', 'definition', 'finality'].map(name => 'node_modules/@chronolog/authority/' + name + '.mjs'));
const isPortablePeerSessionArtifact = input => /^node_modules\/@chronolog\/peer-session\/(?:(?:index|kernel|mirror)\.mjs|chunks\/[^/]+\.mjs|wasm\/sqlite-cas\.wasm)$/.test(input);
for (const directory of ['server/src', 'runtime/src', 'contract']) for (const path of walk(join(root, directory))) {
  if (!/\.(ts|mjs|mts)$/.test(path)) continue;
  const rel = relative(root, path);
  for (const match of readFileSync(path, 'utf8').matchAll(/(?:from\s*|import\s*\(|require\s*\()\s*["']([^"']+)/g)) {
    const allowedChronolog =
      (authorityImports.has(rel) && portableAuthority.has(match[1])) ||
      // System notices share the fixed signing primitive, without application execution.
      (['contract/broadcasts.mjs', 'server/src/broadcasts.ts'].includes(rel) && match[1] === '@chronolog/authority') ||
      // Explicit key handoffs load the portable HPKE owner only when used.
      (['contract/key-envelope.mjs', 'server/src/mcp-crypto.ts'].includes(rel) && match[1] === '@chronolog/peer-session') ||
      // Fixed, locally pinned proof verification is a kernel capability, with no witness execution on the host.
      (rel === 'server/src/observation-proof.ts' && match[1] === '@chronolog/peer-session/device-registry-verifier-metered.wasm') ||
      (rel === 'server/src/authority.ts' && match[1] === '@chronolog/peer-session/sqlite-cas.wasm') ||
      (hostedMcpImports.has(rel) && portablePeerSession.has(match[1]));
    assert.ok((allowedChronolog || !application.test(match[1])) && !tooling.test(match[1]), `${rel} imports application/tool implementation ${match[1]}`);
  }
}
const engine = JSON.parse(readFileSync(join(root, 'dist/engine/inputs.json')));
for (const input of engine) assert.ok((controlArtifacts.has(input) || isPortablePeerSessionArtifact(input) || !application.test(input)) && !tooling.test(input), `Worker includes application/tool dependency ${input}`);
const workerSource = readFileSync(join(root, 'dist/engine/worker.mjs'), 'utf8');
for (const match of workerSource.matchAll(/(?:from\s*|import\s*\()\s*["'](node:[^"']+)/g))
  assert.fail(`Unexpected native Worker dependency ${match[1]}`);
assert.ok(engine.some(input => controlArtifacts.has(input)), 'The deployed engine must include the public portable authority artifact');
const toolGraph = join(root, 'dist/tools-inputs.json');
if (existsSync(toolGraph)) for (const input of JSON.parse(readFileSync(toolGraph))) {
  const path = input.replaceAll('\\', '/');
  const publicChronolog = /(?:^|\/)node_modules\/@chronolog\/(?:authority|peer-session|pack)(?:\/|$)/.test(path);
  assert.ok(!/^(?:server\/src|runtime\/src|runtime\/types|contract)\//.test(path) && (!application.test(path) || publicChronolog),
    `Tools must consume public artifacts, not private source: ${input}`);
}
const kernelPath = join(root, 'dist/runtime/inputs.json');
if (existsSync(kernelPath)) for (const input of JSON.parse(readFileSync(kernelPath))) {
  // The standalone authority artifact contributes fixed ML-DSA broadcast verification.
  // Application/session execution and all native transport dependencies remain excluded.
  const broadcastAuthority = input === 'node_modules/@chronolog/authority/index.mjs';
  assert.ok((broadcastAuthority || !application.test(input)) && !tooling.test(input), `Browser kernel includes application/tool dependency ${input}`);
  assert.ok(!/(?:^|[/\\])(?:control|voice)(?:[/\\]|$)|(?:^|[/\\])(?:rules|speech[^/\\]*)\.[cm]?[jt]s$|phonon-tts/.test(input), `Browser kernel includes optional interaction code ${input}`);
}
for (const name of ['composition.lock.json', 'composition', 'server/src/archives.ts', 'server/src/assignments.ts', 'server/src/interactions.ts', 'server/src/recipe-gallery.ts'])
  assert.ok(!existsSync(join(root, name)), `Prescribed application surface remains: ${name}`);
for (const path of walk(join(root, 'dist/sdk')))
  assert.ok(!/\/server\/|\/runtime\/|\/tools\/|\/test\//.test(path), 'SDK contains private implementation');
console.log('Public API, headless runtime, Worker and optional tool boundaries passed.');

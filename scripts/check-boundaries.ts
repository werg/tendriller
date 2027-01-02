import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { rawTempDirs } from './lib/temp-dir-guard.ts';

const root = resolve(import.meta.dirname, '..');
const walk = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(join(directory, entry.name)) : [join(directory, entry.name)],
  );
const application = /(?:^|[/\\])(?:tendriller-contrib|chronolog(?:-db)?|components|cookbooks|recipes|examples)(?:[/\\]|$)|@tendriller\/(?:contrib|workflows)|@chronolog\//;
const tooling = /(?:^|[/\\])tools(?:[/\\]|$)|(?:node_modules[/\\])(?:ws|@modelcontextprotocol|playwright|@playwright)(?:[/\\]|$)/;
// The host runs the page log (`@chronolog/peer-session/log-service`) and reads branch state with
// portable entries (`@chronolog/peer-session/signing`, `@chronolog/peer-session/kernel`).
// Public notarization replays the public application using pinned SQLite WASM.
// Opt-in hosted MCP participants (`server/src/mcp-participant.ts`) use portable
// `@chronolog/peer-session` + deterministic `sqlite-cas.wasm` + QuickJS-NG WASM
// without storing plaintext keys or plaintext application data at rest.
const authorityImports = new Set([
  'server/src/home-recovery.ts', 'server/src/host-attestation.ts', 'server/src/bytes.ts', 'server/src/release-tree.ts',
  'server/src/log-service.ts', 'server/src/log-r2-store.ts', 'server/src/notary-log.ts', 'server/src/branch-delivery.ts',
  // The shared store decodes and checks stored CAS bodies with the kernel's codec
  'server/src/shared-content.ts',
  // The relay gateway signs its daily keys
  'server/src/relay/gateway.ts',
]);
// Pure wire, Git and key codecs live in `contract/` so the host and the participant owners
// share one implementation. They may use only these portable Chronolog entry points; type-only
// imports and the `-types.d.mts` files may also name the types of those entry points.
const contractCodecImports = new Map<string, Set<string>>([
  // Canonical 64-hex PrincipalId / 3904-hex pubkey identity helpers shared across all layers
  ['contract/principal.ts', new Set(['@chronolog/peer-session/canonical'])],
  // Broadcast signatures: Chronolog's one ML-DSA-65 (the browser runtime loads it as a separate asset)
  ['contract/signatures.ts', new Set(['@chronolog/peer-session/signing'])],
  ['contract/keyring.ts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/log-service'])],
  ['contract/source.ts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/kernel', '@chronolog/peer-session/approval'])],
  ['contract/source-types.d.mts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/kernel', '@chronolog/peer-session/log-service', '@chronolog/peer-session/approval'])],
  ['contract/private-publication.ts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/canonical', '@chronolog/peer-session/kernel'])],
  // A release's tree is hashed as Chronolog content; the session is named for its type only
  ['contract/publication.ts', new Set(['@chronolog/peer-session/kernel', '@chronolog/peer-session/log-service'])],
  // A build is published through a log session, named for its type only
  ['contract/sandbox-publish.ts', new Set(['@chronolog/peer-session/log-service'])],
  // The right to publish, as statements of the log (their type only)
  ['contract/assistant-publishing.ts', new Set(['@chronolog/peer-session/log-service'])],
  // What a page log starts with, whoever makes it: its groups (types only) and its first keyrings
  ['contract/page-groups.ts', new Set(['@chronolog/peer-session/log-service'])],
  ['contract/page-rules.ts', new Set(['@chronolog/peer-session/log-service'])],
  ['contract/first-keyrings.ts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/log-service'])],
  // Reducer dry runs load a module as the page log runs programs
  ['contract/source-tools.ts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/kernel', '@chronolog/peer-session/log-service'])],
  // Fetching a pinned upstream: its page log's host client, content store and (for updates) session
  ['contract/source-upstreams.ts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/kernel', '@chronolog/peer-session/log-service'])],
  ['contract/source-upstreams-types.d.mts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/kernel', '@chronolog/peer-session/log-service'])],
  // CAS-backed VFS write planner loads putBlobDag/readBlobDag lazily from the portable kernel codec
  ['contract/vfs-write-tree.ts', new Set(['@chronolog/peer-session/kernel'])],
  // An own program is held to the runtime's admission check before it is installed
  ['contract/page-env.ts', new Set(['@chronolog/peer-session/kernel'])],
  // The operations on a page run beside its log session, whoever holds that
  ['contract/page-operations.ts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/log-service'])],
  ['contract/page-reads.ts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/log-service'])],
  // A page stopped at a command: Chronolog OS says which one, loaded only once a page stopped
  ['contract/page-stops.ts', new Set(['@chronolog/wasm-os/stopped'])],
  // A command on a page's OS runs as Chronolog OS runs it, loaded only once one is run
  ['contract/os-run.ts', new Set(['@chronolog/wasm-os/browser', '@chronolog/wasm-os/operation'])],
  // Key handoffs and content requests load these parts of Chronolog only when used
  ['contract/chronolog-keys.ts', new Set(['@chronolog/peer-session'])],
  // A run's output that is a blob (large, or not text) is read as Chronolog OS records it
  ['contract/sandbox-tools.ts', new Set(['@chronolog/wasm-os/run-output', '@chronolog/wasm-os/operation', '@chronolog/peer-session/kernel', '@chronolog/peer-session/log-service'])],
  ['contract/proc-debugger.ts', new Set(['@chronolog/wasm-os/run-output'])],
  // A source directory is stored as a content list; the session is named for its type only.
  // Every page loads this, so it takes the light entry and not the kernel
  ['contract/content-batch.ts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/log-service'])],
  ['contract/sandbox-tools-types.d.mts', new Set(['@chronolog/peer-session/kernel', '@chronolog/peer-session/log-service'])],
  // Public v2 CBOR entries are decoded with Chronolog's entry codec
  ['contract/source-commits.ts', new Set(['@chronolog/peer-session'])],
  // The relay's core (contract/relay/SOURCE.md): ML-KEM and HPKE, from Chronolog's published crypto package alone
  ...['envelope', 'keys', 'limits'].map(name => [`contract/relay/${name}.ts`, new Set(['@chronolog/crypto'])] as [string, Set<string>]),
  // Portable release-channel reader shared by the host and participant owners
  ['contract/release-channel-read.ts', new Set(['@chronolog/peer-session', '@chronolog/peer-session/kernel', '@chronolog/peer-session/log-service'])],
]);
// Layering: `contract/` is the lowest layer, then the host (`server/`), and `session/` (participant
// owners) sits above both. A lower layer never imports a higher one; code both need moves down
// into `contract/`. There is no allowlisted exception.
const lowerLayers = new Map<string, RegExp>([
  ['server/src', /^session\//],
  ['contract', /^(?:session|server|runtime)\//],
]);
const importSpecifier = /(?:\bfrom|\bimport\s*\(|\bimport|\brequire\s*\()\s*["']([^"']+)["']/g;
const hostedMcpImports = new Set([
  'server/src/release-log.ts', 'server/src/mcp-participant.ts', 'server/src/mcp-programs.ts',
  'server/src/mcp-public.ts',
  'server/src/mcp-events.ts',
  'server/src/mcp-log-session.ts',
  'server/src/mcp-stateless.ts',
  'server/src/mcp-calls.ts',
  'server/src/hosted-page-log.ts',
  'server/src/shell/lane.ts', 'server/src/shell/page-publish.ts', 'server/src/shell/run.ts', 'server/src/shell/runner.ts', 'server/src/shell/shell-programs.d.ts',
  'server/src/log-definition.ts',
  'server/src/steward.ts',
  'server/src/cloud-agents/keys.ts',
]);
const portableAuthority = new Set([
  '@chronolog/peer-session/signing',
  '@chronolog/peer-session/kernel',
  '@chronolog/peer-session/mirror',
]);
const portablePeerSession = new Set([
  '@chronolog/peer-session',
  '@chronolog/peer-session/kernel',
  '@chronolog/peer-session/sandbox',
  '@chronolog/peer-session/log-service',
  '@chronolog/peer-session/mirror',
  '@chronolog/peer-session/sqlite-cas.wasm',
  '@chronolog/peer-session/quickjs.wasm',
]);
// workerd compiles no wasm at run time: the Worker installs peer-session's one ML-DSA-65 module.
const mldsa65Install = new Set(['@chronolog/peer-session/signing', '@chronolog/peer-session/log-service', '@chronolog/peer-session/mldsa65.wasm', '@chronolog/peer-session/rights.wasm', '@chronolog/peer-session/state-tree.wasm']);
// The same for QuickJS: the Worker gives peer-session its static module.
const quickJsInstall = new Set(['@chronolog/peer-session/kernel', '@chronolog/peer-session/quickjs.wasm']);
// Hosted `page_env`: Chronolog OS's portable planner and its catalogue format, never its Node modules
// (the Worker bundle may name no `node:` module, checked below).
const pageEnvKitImports = new Set(['@chronolog/peer-session/kernel', '@chronolog/wasm-os/converge', '@chronolog/wasm-os/nix-catalogue']);
const isPortableOsModule = (input: string): boolean => /^node_modules\/@chronolog\/wasm-os\/(?:src|dist)\/(?:[^/]+\/)*[^/]+\.m?js$/.test(input);
const isPortablePeerSessionArtifact = (input: string): boolean => /^node_modules\/@chronolog\/peer-session\/(?:(?:canonical|index|kernel|log-service|mirror|rules|sandbox|signing)\.mjs|chunks\/[^/]+\.mjs|wasm\/(?:sqlite-cas|quickjs|mldsa65|rights|state-tree)\.wasm)$/.test(input);
const isRelayCrypto = (input: string): boolean => /^node_modules\/@chronolog\/crypto\/dist\/[^/]+\.mjs$/.test(input);
// Anthropic's official JS SDK places its client-side tool-runner helpers under `lib/tools/` and `tools/`.
const isAnthropicSdkTools = (input: string): boolean => /^node_modules\/@anthropic-ai\/sdk\/(?:lib\/)?tools\//.test(input);
for (const directory of ['server/src', 'runtime/src', 'contract']) {
  for (const path of walk(join(root, directory))) {
    if (!/\.(ts|mjs|mts)$/.test(path)) continue;
    const rel = relative(root, path);
    for (const match of readFileSync(path, 'utf8').matchAll(/(?:from\s*|import\s*\(|require\s*\()\s*["']([^"']+)/g)) {
      const spec = match[1];
      if (!spec) continue;
      const allowedChronolog =
        (authorityImports.has(rel) && portableAuthority.has(spec)) ||
        // Explicit key handoffs load the portable HPKE owner only when used.
        (rel === 'server/src/mcp-crypto.ts' && spec === '@chronolog/peer-session') ||
        contractCodecImports.get(rel)?.has(spec) ||
        (['server/src/log-service.ts', 'server/src/log-r2-store.ts', 'server/src/log-edge.ts', 'server/src/notary-signals.ts', 'server/src/notary-log.ts', 'server/src/log-authority.ts', 'server/src/wasm.d.ts', 'server/src/shared-content.ts'].includes(rel) && spec === '@chronolog/peer-session/log-service') ||
        // The host's one reader of page authority: Chronolog exports its grant vocabulary (roles,
        // targets, grant keys, the evaluator) only from the portable package root
        (rel === 'server/src/log-authority.ts' && spec === '@chronolog/peer-session') ||
        (hostedMcpImports.has(rel) && portablePeerSession.has(spec)) ||
        (rel === 'server/src/page-env-kit.ts' && pageEnvKitImports.has(spec)) ||
        // The page compiler, which the runner Worker has beside the shell
        (rel === 'server/src/shell/runner.ts' && spec === '@chronolog/wasm-os-tools/tendril-build.wasm') ||
        // A shell command's answer, read back from the page's content
        (rel === 'contract/page-shell.ts' && spec === '@chronolog/wasm-os/run-output') ||
        (rel === 'server/src/mldsa65.ts' && mldsa65Install.has(spec)) ||
        (rel === 'server/src/quickjs.ts' && quickJsInstall.has(spec));
      assert.ok((allowedChronolog || !application.test(spec)) && !tooling.test(spec), `${rel} imports application/tool implementation ${spec}`);
    }
  }
}
for (const [directory, higher] of lowerLayers) {
  for (const path of walk(join(root, directory))) {
    const rel = relative(root, path);
    if (!/\.(ts|mjs|mts)$/.test(rel) || /(?:^|\/)test\//.test(rel)) continue;
    for (const match of readFileSync(path, 'utf8').matchAll(importSpecifier)) {
      const spec = match[1];
      if (!spec || !spec.startsWith('.')) continue;
      const target = relative(root, resolve(dirname(path), spec)).replaceAll('\\', '/');
      assert.ok(!higher.test(target), `${rel} imports ${spec}: ${directory} sits below that layer. Move the shared code into contract/.`);
    }
  }
}
// Main-window sharing helpers receive an owned session interface. Their local
// dependency closure may use the portable browser API, never initialize an owner.
const sharingHelpers = ['session/home-link.ts', 'session/home-signin.ts'];
const inspectedSharing = new Set<string>();
while (sharingHelpers.length) {
  const next = sharingHelpers.pop();
  if (!next) break;
  const path = resolve(root, next);
  if (inspectedSharing.has(path)) continue;
  inspectedSharing.add(path);
  // Strip block comments and type-only imports (`import type ...`): types load nothing at runtime
  const runtimeSource = readFileSync(path, 'utf8')
    .replace(/\/\*\*[\s\S]*?\*\//gu, '')
    .replace(/^\s*import\s+type\b[^\n]*$/gmu, '');
  for (const match of runtimeSource.matchAll(/(?:from\s*|import\s*\(?)\s*["']([^"']+)/g)) {
    const spec = match[1];
    if (!spec) continue;
    if (spec.startsWith('@chronolog/peer-session')) {
      assert.equal(spec, '@chronolog/peer-session/browser', `${relative(root, path)} loads an owner implementation in a main-window helper`);
    }
    if (spec.startsWith('.')) sharingHelpers.push(resolve(dirname(path), spec));
  }
}
const engine = JSON.parse(readFileSync(join(root, 'dist/engine/inputs.json'), 'utf8')) as string[];
for (const input of engine) assert.ok(!/^session\//.test(input), `Worker includes participant-owner code ${input}`);
for (const input of engine) assert.ok(!/rich-doc\.wasm/.test(input), `Worker must never include client-only rich-doc.wasm: ${input}`);
for (const input of engine) assert.ok((isPortablePeerSessionArtifact(input) || isPortableOsModule(input) || isRelayCrypto(input) || !application.test(input)) && (isAnthropicSdkTools(input) || !tooling.test(input)), `Worker includes application/tool dependency ${input}`);
const engineWasmAssetsPath = join(root, 'dist/engine/wasm-assets.json');
if (existsSync(engineWasmAssetsPath)) {
  for (const asset of JSON.parse(readFileSync(engineWasmAssetsPath, 'utf8')) as string[]) {
    assert.ok(!/rich-doc\.wasm/.test(asset), `Worker WASM assets must never include client-only rich-doc.wasm: ${asset}`);
  }
}
const workerSource = readFileSync(join(root, 'dist/engine/worker.mjs'), 'utf8');
// Ignore backtick-quoted documentation text inside SDK error strings (e.g. "set `globalThis.File` to `import('node:buffer').File`").
for (const match of workerSource.matchAll(/(?<!`)\b(?:from\s*|import\s*\()\s*["'](node:[^"']+)/g)) {
  assert.fail(`Unexpected native Worker dependency ${match[1]}`);
}
assert.ok(engine.some(input => /^node_modules\/@chronolog\/peer-session\/signing\.mjs$/.test(input)), 'The deployed engine must sign with the public Chronolog session package');
const toolGraph = join(root, 'dist/tools-inputs.json');
if (existsSync(toolGraph)) {
  for (const input of JSON.parse(readFileSync(toolGraph, 'utf8')) as string[]) {
    const path = input.replaceAll('\\', '/');
    const publicChronolog = /(?:^|\/)node_modules\/@chronolog\/(?:peer-session|pack|wasm-os|browser)(?:\/|$)/.test(path);
    assert.ok(!/^(?:server\/src|runtime\/src|runtime\/types|contract)\//.test(path) && (!application.test(path) || publicChronolog),
      `Tools must consume public artifacts, not private source: ${input}`);
  }
}
const kernelPath = join(root, 'dist/runtime/inputs.json');
if (existsSync(kernelPath)) {
  for (const input of JSON.parse(readFileSync(kernelPath, 'utf8')) as string[]) {
    assert.ok(!application.test(input) && !tooling.test(input), `Browser kernel includes application/tool dependency ${input}`);
    assert.ok(!/(?:^|[/\\])(?:control|voice)(?:[/\\]|$)|(?:^|[/\\])(?:rules|speech[^/\\]*)\.[cm]?[jt]s$|phonon-tts/.test(input), `Browser kernel includes optional interaction code ${input}`);
  }
}
for (const name of ['composition.lock.json', 'composition', 'server/src/archives.ts', 'server/src/assignments.ts', 'server/src/interactions.ts', 'server/src/recipe-gallery.ts']) {
  assert.ok(!existsSync(join(root, name)), `Prescribed application surface remains: ${name}`);
}
for (const path of walk(join(root, 'dist/sdk'))) {
  assert.ok(!/\/server\/|\/runtime\/|\/tools\/|\/test\//.test(path), 'SDK contains private implementation');
}
// Tests, scripts, benches and fixtures own their temporary directories (scripts/lib/owned-temp-dir.ts)
const raw = rawTempDirs(root);
assert.deepEqual(raw.map(({ path, line, call }) => `${path}:${line} ${call}`), [],
  'A raw temporary directory outlives a killed process: use ownedTempDir (scripts/lib/owned-temp-dir.ts) or tempDir(t, prefix) (scripts/test/helpers/temp-dir.ts)');
console.log('Public API, headless runtime, Worker and optional tool boundaries passed.');

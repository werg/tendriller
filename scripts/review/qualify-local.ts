// Run the live qualifier (scripts/review/qualify-live.ts) against a Worker started from this checkout's own release
// build, so a change to the product or to the qualifier is checked in about a minute instead of on a deployment:
//   npm run test:plugin:local [-- --video --keep --output DIR --port N --token-ttl SECONDS --artifact-root DIR]
//
// It starts the credential-free local Worker the e2e suite uses (scripts/e2e-server.ts) with this release's source and
// composition identity, a dedicated test-access account and the ChatGPT OAuth client, then runs the unchanged qualifier
// with a preload that maps the .localhost names and trusts the local certificate (scripts/review/local-preload.ts).
// Needs a clean checkout (the qualifier checks it), the Codex CLI, Chromium and openssl. The release is prepared
// without the single-file executables (npm run release:artifacts adds them), so it is for this run only.
// Not covered: a real deployment's network and limits, its OAuth client's metadata document, and OAuth token expiry
// beyond the configured --token-ttl. Those stay with the live runs.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import type { StdioOptions } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { ClientRequest } from 'node:http';
import { request } from 'node:https';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { sourceIdentity } from '../release-composition.ts';
import { freePort } from '../lib/free-port.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

const { values } = parseArgs({
  options: {
    'artifact-root': { type: 'string' },
    output: { type: 'string' },
    port: { type: 'string' },
    'token-ttl': { type: 'string', default: '300' },
    video: { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
  },
});
const root = resolve(import.meta.dirname, '../..');
const artifactRoot = resolve(values['artifact-root'] ?? root);
const output = resolve(values.output ?? join(root, '.results/plugin-review-local'));
const ttl = Number(values['token-ttl']);
assert(Number.isInteger(ttl) && ttl >= 60 && ttl <= 600, 'The access token lifetime is 60 to 600 seconds');
const source = sourceIdentity(artifactRoot) as { source: string; sourceTree: string; dirty: boolean };
assert.equal(source.dirty, false, 'Commit the change first: the qualifier needs a clean source checkpoint (' + artifactRoot + ')');

const port = values.port ? Number(values.port) : await freePort();
const origin = `https://service.localhost:${port}`;
// A configured agent workspace of the developer's must not be picked up by the fixture's own tools
const environment = (extra?: Record<string, string>): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.TENDRIL_WORKSPACE;
  return env;
};
const run = (command: string, args: string[], cwd: string, stdio: StdioOptions = 'inherit'): Buffer | string =>
  execFileSync(command, args, { cwd, stdio, env: environment() });

// The release this checkout builds, prepared once per commit
const prepared = (): boolean => {
  try {
    const manifest = JSON.parse(readFileSync(join(artifactRoot, 'dist/manifest.json'), 'utf8')) as {
      source_commit?: string;
      source_tree?: string;
    };
    return manifest.source_commit === source.source && manifest.source_tree === source.sourceTree;
  } catch {
    return false;
  }
};
if (!prepared()) {
  console.log('Building the release for ' + source.source + ' (no single-file executables)');
  run('npm', ['run', 'build:artifacts'], artifactRoot);
  const load = (file: string): Promise<Record<string, unknown>> => import(pathToFileURL(join(artifactRoot, file)).href) as Promise<Record<string, unknown>>;
  const { CORE_RELEASE, CONTRACT_VERSION } = (await load('contract/index.ts')) as { CORE_RELEASE: string; CONTRACT_VERSION: string };
  const releaseMod = (await load('scripts/release-composition.ts')) as { prepareRelease: (opts: { root: string; version: string; contract: string }) => void };
  releaseMod.prepareRelease({ root: artifactRoot, version: CORE_RELEASE, contract: CONTRACT_VERSION });
  const bundleMod = (await load('scripts/deployment-bundle.ts')) as { sealDeployment: (root: string) => void };
  bundleMod.sealDeployment(artifactRoot);
}
const composition = JSON.parse(readFileSync(join(artifactRoot, 'dist/composition.json'), 'utf8')) as {
  id: string;
  core?: { source?: string };
};
assert.equal(composition.core?.source, source.source, 'Rebuild the release from this source checkpoint');

const dir = ownedTempDir('tendriller-qualify-local-', { keep: values.keep });
const state = join(dir, 'state');
const cert = join(dir, 'cert.pem');
const key = join(dir, 'key.pem');
const accessPath = join(dir, 'access.json');
const configPath = join(dir, 'wrangler.jsonc');
mkdirSync(join(dir, 'codex-home'));
// One certificate for the service and every page origin: the Codex client verifies names, so wrangler's default (localhost only) will not do
run('openssl', [
  'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2',
  '-keyout', key, '-out', cert,
  '-subj', '/CN=service.localhost',
  '-addext', 'subjectAltName=DNS:service.localhost,DNS:pages.localhost,DNS:*.pages.localhost,DNS:localhost,IP:127.0.0.1',
  '-addext', 'basicConstraints=CA:FALSE',
], dir, 'ignore');

const code = randomBytes(32).toString('base64url');
const accountId = 'test_' + randomBytes(16).toString('hex');
const now = Date.now();
const record = {
  origin,
  accountId,
  tokenSha256: createHash('sha256').update(code).digest('hex'),
  expiresAt: now + 86_400_000,
  url: `${origin}/auth/test#token=${code}`,
};
writeFileSync(accessPath, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
writeFileSync(configPath, JSON.stringify({ name: 'qualify-local', vars: { PUBLIC_BASE: origin } }));

const wrangler = join(artifactRoot, 'node_modules/wrangler/bin/wrangler.js');
const config = 'server/wrangler.jsonc';
const wranglerRun = (args: string[]): Buffer =>
  execFileSync(process.execPath, [wrangler, ...args], { cwd: artifactRoot, stdio: ['ignore', 'ignore', 'inherit'], env: environment() });
const { createAttestationKey } = (await import(pathToFileURL(join(artifactRoot, 'scripts/attestation-key.ts')).href)) as {
  createAttestationKey: () => unknown;
};
wranglerRun(['d1', 'migrations', 'apply', 'ACCOUNTS', '--local', '--config', config, '--persist-to', state]);
wranglerRun(['d1', 'execute', 'ACCOUNTS', '--local', '--config', config, '--persist-to', state, '--command', [
  `UPDATE service_state SET mode = 'open' WHERE id = 1`,
  `INSERT INTO accounts (id, created_at, email) VALUES ('${accountId}', ${now}, '${accountId}@example.invalid')`,
  `INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('test', '${accountId}', '${accountId}', 'Sample account', '${accountId}@example.invalid', ${now})`,
  `INSERT INTO identity_emails (provider, subject, email) VALUES ('test', '${accountId}', '${accountId}@example.invalid')`,
].join('; ') + ';']);
const oauthKey = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
  true,
  ['sign', 'verify'],
);
const oauth = {
  resource: `${origin}/mcp`,
  accessTokenTtlSeconds: ttl,
  clients: [{
    id: 'https://chatgpt.com/oauth/client.json',
    name: 'ChatGPT',
    // The Worker would fetch the client's public metadata document on consent; a local run does not depend on that network
    metadataDocument: false,
    redirectUris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
    tokenEndpointAuthMethod: 'none',
    allowRefresh: true,
    scopes: ['tendrils:create', 'tendrils:list', 'applications:read', 'applications:write'],
  }],
};
const worker = spawn(
  process.execPath,
  [
    wrangler, 'dev', join(artifactRoot, 'dist/engine/worker.mjs'), '--no-bundle', '--local', '--config', config, '--ip', '127.0.0.1',
    '--port', String(port), '--local-protocol', 'https', '--https-key-path', key, '--https-cert-path', cert, '--persist-to', state,
    '--var', `PUBLIC_BASE:${origin}`, '--var', 'PAGE_BASE_DOMAIN:pages.localhost', '--var', 'LOCAL_DEV_AUTH:1',
    '--var', 'GITHUB_CLIENT_ID:local', '--var', 'GITHUB_CLIENT_SECRET:local', '--var', 'GOOGLE_CLIENT_ID:local', '--var', 'GOOGLE_CLIENT_SECRET:local',
    '--var', `HOST_ATTESTATION_KEY:${JSON.stringify(createAttestationKey())}`,
    '--var', `TEST_ACCESS_JSON:${JSON.stringify({ accountId, tokenSha256: record.tokenSha256, expiresAt: record.expiresAt })}`,
    '--var', `OAUTH_SIGNING_JWK:${JSON.stringify({ ...await crypto.subtle.exportKey('jwk', oauthKey.privateKey), alg: 'RS256', kid: 'local-qualification' })}`,
    '--var', `OAUTH_CONFIG_JSON:${JSON.stringify(oauth)}`,
    '--var', `SERVICE_SOURCE_COMMIT:${composition.core!.source}`, '--var', `SERVICE_COMPOSITION_ID:${composition.id}`,
  ],
  { cwd: artifactRoot, stdio: 'ignore', detached: true, env: environment() },
);
let exited = false;
worker.once('exit', () => { exited = true; });
const stop = (): void => {
  if (!exited && worker.pid) try { process.kill(-worker.pid, 'SIGTERM'); } catch {}
};
process.once('SIGINT', () => { stop(); process.exit(130); });

let status = 1;
try {
  const health = (): Promise<boolean> => new Promise<boolean>((done) => {
    request(
      {
        host: '127.0.0.1',
        port,
        path: '/health',
        ca: readFileSync(cert),
        servername: 'service.localhost',
        headers: { host: `service.localhost:${port}` },
        timeout: 3000,
      },
      (response) => { response.resume(); done(response.statusCode === 200); },
    )
      .once('error', () => done(false))
      .once('timeout', function (this: ClientRequest) { this.destroy(); })
      .end();
  });
  for (const deadline = Date.now() + 120_000; !(await health());) {
    assert(!exited && Date.now() < deadline, 'The local Worker did not become healthy');
    await new Promise((done) => setTimeout(done, 500));
  }
  const options = (process.env.NODE_OPTIONS ?? '') + ' --import ' + pathToFileURL(join(import.meta.dirname, 'local-preload.ts')).href;
  const qualifier = spawn(
    process.execPath,
    [
      join(import.meta.dirname, 'qualify-live.ts'),
      '--access', accessPath,
      '--config', configPath,
      '--output', output,
      '--artifact-root', artifactRoot,
      ...(values.video ? [] : ['--no-video']),
    ],
    {
      cwd: root,
      stdio: 'inherit',
      env: environment({ NODE_OPTIONS: options.trim(), NODE_EXTRA_CA_CERTS: cert, SSL_CERT_FILE: cert, CODEX_HOME: join(dir, 'codex-home') }),
    },
  );
  status = await new Promise<number>((done) => qualifier.once('exit', (code) => done(code ?? 1)));
  console.log(status === 0 ? `Local qualification passed. Report: ${join(output, 'report.json')}` : `Local qualification failed. Reports: ${output}`);
} finally {
  stop();
  if (values.keep) console.log('Kept the local host state and access record in ' + dir);
  else rmSync(dir, { recursive: true, force: true });
}
process.exit(status);

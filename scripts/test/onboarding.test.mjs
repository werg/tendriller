import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { ASSISTANT_GUIDES } from '../../contract/onboarding.mjs';
import { buildOnboardingAssets, combinedOnboarding, ONBOARDING_DOCS, ONBOARDING_IMAGES, TUTORIAL_FILES, TUTORIAL_DOWNLOAD, TUTORIAL_SOURCES, tutorialSource } from '../onboarding.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const publicRoot = join(root, 'server/public');
const links = content => [...content.matchAll(/\[[^\]\n]*\]\(([^\s)]+)\)/g)].map(match => match[1]);
const digest = value => createHash('sha256').update(value).digest('hex');
const dynamicPaths = new Set(['/', '/api/service', '/api/readiness', '/.well-known/tendriller.json',
  '/.well-known/tendriller-capabilities.json', '/contract/v3.json',
  '/.well-known/oauth-protected-resource/mcp', '/auth', '/connections', '/oauth/connections', '/privacy', '/terms',
  '/pricing', '/pricing.md', '/self-host', '/self-host.md', '/changelog.md', '/api/changelog', '/api/broadcasts', '/dashboard', '/dashboard/billing', '/dashboard/export']);

test('every guide the MCP server advertises is shipped and part of the combined onboarding', () => {
  for (const path of Object.values(ASSISTANT_GUIDES)) {
    assert(ONBOARDING_DOCS.includes(path.slice(1)), `Guide is absent from combined onboarding: ${path}`);
    assert(existsSync(join(publicRoot, path)), `MCP advertises an unshipped guide: ${path}`);
  }
});

test('the domain-only onboarding graph points to shipped public documents and the starter', () => {
  for (const path of ['AGENTS.md', 'llms.txt', ...ONBOARDING_DOCS]) {
    const source = new URL(path, 'https://tendriller.dev/');
    const content = readFileSync(join(root, path), 'utf8');
    for (const target of links(content)) {
      const url = new URL(target, source);
      if (url.origin !== source.origin || dynamicPaths.has(url.pathname)) continue;
      assert(existsSync(join(publicRoot, url.pathname)), `${path} links to an unshipped document: ${target}`);
      assert(url.pathname === TUTORIAL_DOWNLOAD || ['/agent.md', '/AGENTS.md', '/llms.txt', '/llms-full.txt'].includes(url.pathname)
        || ONBOARDING_IMAGES.includes(url.pathname.slice(1))
        || /^\/docs\/(?:tools\/)?[A-Z0-9_-]+\.md$/.test(url.pathname),
      `${path} links to an asset without a public documentation route: ${target}`);
    }
  }
});

test('the documented screenshots are shipped and current', () => {
  for (const path of ONBOARDING_IMAGES) {
    const source = readFileSync(join(root, path));
    assert.equal(source.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `Not a PNG screenshot: ${path}`);
    assert.equal(digest(readFileSync(join(publicRoot, path))), digest(source), `Stale screenshot: ${path}`);
  }
});

test('the combined guide is current and relative links retain their document context', () => {
  const actual = readFileSync(join(publicRoot, 'llms-full.txt'), 'utf8');
  assert.equal(digest(actual), digest(combinedOnboarding(root)), 'Combined onboarding is stale; rebuild public assets.');
  for (const link of links(actual)) assert.doesNotThrow(() => new URL(link), `Combined guide has relative link: ${link}`);
});

test('the downloadable starter contains complete parseable source and no local project state', () => {
  const archive = join(publicRoot, TUTORIAL_DOWNLOAD);
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(entries.sort(), [...TUTORIAL_FILES].sort());
  for (const path of TUTORIAL_FILES) {
    const archived = execFileSync('tar', ['-xOf', archive, path]);
    assert.equal(digest(archived), digest(readFileSync(tutorialSource(root, path))), `Stale tutorial file: ${path}`);
    if (path.endsWith('.sh')) execFileSync('bash', ['-n', tutorialSource(root, path)]);
    if (path.endsWith('.mjs')) {
      execFileSync(process.execPath, ['--check', tutorialSource(root, path)]);
      // Nested helpers and optional providers must remain usable after the
      // archive is extracted independently of this repository.
      for (const [, relative] of archived.toString('utf8').matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*)['"](\.[^'"]+)['"]/g)) {
        const dependency = posix.normalize(posix.join(posix.dirname(path), relative));
        assert(TUTORIAL_FILES.includes(dependency), `${path} imports an unshipped tutorial module: ${relative}`);
      }
    }
  }
});

test('building a starter excludes nested private state, provider secrets, generated UI and dependencies', () => {
  const directory = ownedTempDir('tendriller-onboarding-');
  const secret = 'NEVER_PUBLISH_THIS_PRIVATE_RECORD';
  const providerKey = process.env.OPENAI_API_KEY;
  try {
    for (const path of [...ONBOARDING_DOCS, ...ONBOARDING_IMAGES, ...Object.values(TUTORIAL_SOURCES)]) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      cpSync(join(root, path), join(directory, path));
    }
    for (const path of ['.tendriller/agent/credential.json', '.tendriller/agent/signing-key.json', '.tendriller/agent/attach.json',
      '.tendriller/pages/aaaaaaaaaaaa/page.json', '.tendriller/pages/aaaaaaaaaaaa/log.sqlite', '.tendriller/pages/aaaaaaaaaaaa/initial-input.json',
      'tendriller.json', 'node_modules/secret.txt', 'pages/notes/dist/config.mjs', 'pages/notes/domain.mjs', '.env',
      'shared/helpers/.env', 'shared/media/.env', 'shared/media/provider-local.mjs', 'shared/media/provider-secrets.json',
      'templates/notes/.env', 'templates/notes/.tendriller/device.sqlite',
      'templates/notes/node_modules/secret.txt', 'templates/notes/dist/config.mjs', 'templates/notes/engine/local-build.wasm']) {
      const destination = join(directory, 'docs/tutorial', path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, secret);
    }
    for (const path of ['deploy/.env', 'deploy/.tendriller/device.sqlite', 'deploy/node_modules/secret.txt', 'deploy/local-run.mjs']) {
      const destination = join(directory, path);
      mkdirSync(dirname(destination), { recursive: true }); writeFileSync(destination, secret);
    }
    process.env.OPENAI_API_KEY = secret;
    const out = join(directory, 'public');
    mkdirSync(out);
    buildOnboardingAssets(directory, out);
    const archive = join(out, TUTORIAL_DOWNLOAD);
    const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
    assert.deepEqual(entries.trim().split('\n').sort(), [...TUTORIAL_FILES].sort());
    for (const file of TUTORIAL_FILES.filter(path => path.startsWith('deploy/')))
      assert.equal(digest(execFileSync('tar', ['-xOf', archive, file])), digest(readFileSync(tutorialSource(root, file))), `Stale mapped deployment file: ${file}`);
    for (const entry of entries.trim().split('\n'))
      assert(!/(?:^|\/)(?:\.tendriller|node_modules|pages|dist)(?:\/|$)|(?:^|\/)\.env|tendriller\.json|provider-local|provider-secrets|local-build|local-run/.test(entry), `Private archive path: ${entry}`);
    const content = execFileSync('tar', ['-xOf', archive], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    assert(!content.includes(secret), 'Source packaging must never substitute provider credentials or include private files.');
  } finally {
    if (providerKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = providerKey;
    rmSync(directory, { recursive: true, force: true });
  }
});

// Tool discovery is scope-filtered: a packaged connection must actually request
// the permission that register_agent needs on the documented account-linked route.
test('the installable MCP connection requests account setup permission explicitly', () => {
  const manifest = JSON.parse(readFileSync(join(root, 'plugin/mcp.json'), 'utf8'));
  const auth = manifest.mcpServers.tendriller.extensions['com.openai'].auth;
  assert(auth.baseScopes.includes('tendrils:create'));
  assert.equal(new Set(auth.baseScopes).size, auth.baseScopes.length);
});

test('deployment template paths resolve to maintained root sources and guide links are public routes', () => {
  const files = ['Dockerfile', 'Dockerfile.dockerignore',
    'tendriller.service', 'dev.tendriller.agent.plist', 'install-windows-task.ps1'];
  for (const name of files) {
    const path = `deploy/${name}`;
    assert(TUTORIAL_FILES.includes(path), `Unshipped deployment file: ${path}`);
    assert.equal(tutorialSource(root, path), join(root, path));
    assert(!existsSync(join(root, 'docs/tutorial', path)), 'Do not maintain duplicate deployment sources');
  }
  assert.throws(() => tutorialSource(root, 'deploy/.env'), /Unlisted/);
  const guide = readFileSync(join(root, 'docs/DEPLOYMENT_GUIDE.md'), 'utf8');
  const targets = links(guide).map(path => new URL(path, 'https://tendriller.dev/docs/DEPLOYMENT_GUIDE.md'));
  assert(targets.some(url => url.pathname === TUTORIAL_DOWNLOAD));
  for (const url of targets) if (url.origin === 'https://tendriller.dev') {
    assert(url.pathname === TUTORIAL_DOWNLOAD || /^\/docs\/(?:tools\/)?[A-Z0-9_-]+\.md$/.test(url.pathname),
      `Deployment guide advertises an unavailable public path: ${url.pathname}`);
    if (url.pathname !== TUTORIAL_DOWNLOAD) assert(existsSync(join(root, url.pathname)));
  }
});

test('the packaged @tendriller/kit Desktop template includes splash art, wallpapers, and core app metadata', () => {
  for (const asset of ['chronolog-os.webp', 'chronolog-icon.png', 'wallpaper-light.webp', 'wallpaper-dark.webp', 'life.json', 'notebook.json']) {
    assert.equal(existsSync(join(root, 'dist/kit/templates/desktop', asset)), true, 'Missing Desktop kit asset ' + asset);
  }
});

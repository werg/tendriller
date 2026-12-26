import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildOnboardingAssets, ONBOARDING_DOCS, ONBOARDING_IMAGES, TUTORIAL_FILES, TUTORIAL_DOWNLOAD, TUTORIAL_SOURCES, tutorialSource } from '../onboarding.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const digest = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

test('building a starter excludes nested private state, provider secrets, generated UI and dependencies', () => {
  const directory = ownedTempDir('tendriller-onboarding-');
  const secret = 'NEVER_PUBLISH_THIS_PRIVATE_RECORD';
  const providerKey = process.env.OPENAI_API_KEY;
  try {
    for (const path of [...ONBOARDING_DOCS, ...ONBOARDING_IMAGES, ...Object.values(TUTORIAL_SOURCES)]) {
      mkdirSync(dirname(join(directory, path)), { recursive: true });
      cpSync(join(root, path), join(directory, path));
    }
    for (const path of [
      '.tendriller/agent/credential.json',
      '.tendriller/agent/signing-key.json',
      '.tendriller/agent/attach.json',
      '.tendriller/pages/aaaaaaaaaaaa/page.json',
      '.tendriller/pages/aaaaaaaaaaaa/log.sqlite',
      '.tendriller/pages/aaaaaaaaaaaa/initial-input.json',
      'tendriller.json',
      'node_modules/secret.txt',
      'pages/notes/dist/config.mjs',
      'pages/notes/domain.mjs',
      '.env',
      'shared/helpers/.env',
      'shared/media/.env',
      'shared/media/provider-local.mjs',
      'shared/media/provider-secrets.json',
      'templates/notes/.env',
      'templates/notes/.tendriller/device.sqlite',
      'templates/notes/node_modules/secret.txt',
      'templates/notes/dist/config.mjs',
      'templates/notes/engine/local-build.wasm',
    ]) {
      const destination = join(directory, 'docs/tutorial', path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, secret);
    }
    for (const path of ['deploy/.env', 'deploy/.tendriller/device.sqlite', 'deploy/node_modules/secret.txt', 'deploy/local-run.mjs']) {
      const destination = join(directory, path);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, secret);
    }
    process.env.OPENAI_API_KEY = secret;
    const out = join(directory, 'public');
    mkdirSync(out);
    buildOnboardingAssets(directory, out);
    const archive = join(out, TUTORIAL_DOWNLOAD);
    const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' });
    assert.deepEqual(entries.trim().split('\n').sort(), [...TUTORIAL_FILES].sort());
    for (const file of TUTORIAL_FILES.filter(path => path.startsWith('deploy/'))) {
      assert.equal(digest(execFileSync('tar', ['-xOf', archive, file])), digest(readFileSync(tutorialSource(root, file))), `Stale mapped deployment file: ${file}`);
    }
    for (const entry of entries.trim().split('\n')) {
      assert(!/(?:^|\/)(?:\.tendriller|node_modules|pages|dist)(?:\/|$)|(?:^|\/)\.env|tendriller\.json|provider-local|provider-secrets|local-build|local-run/.test(entry), `Private archive path: ${entry}`);
    }
    const content = execFileSync('tar', ['-xOf', archive], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    assert(!content.includes(secret), 'Source packaging must never substitute provider credentials or include private files.');
  } finally {
    if (providerKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = providerKey;
    rmSync(directory, { recursive: true, force: true });
  }
});

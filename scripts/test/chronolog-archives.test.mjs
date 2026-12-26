import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { chronologArchives } from '../lib/chronolog-archives.mjs';
import { ownedTempDir } from '../lib/owned-temp-dir.mjs';

test('chronologArchives falls back to dist/chronolog-<name>-<ver>.tgz for npm-pinned live checkouts without node_modules', () => {
  const dir = ownedTempDir('chronolog-archives-test-');
  try {
    mkdirSync(join(dir, 'dist'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      dependencies: {
        '@chronolog/peer-session': '9.9.9-test',
        '@chronolog/pack': '9.9.9-test',
      },
    }));
    const sessionTgz = join(dir, 'dist', 'chronolog-peer-session-9.9.9-test.tgz');
    const packTgz = join(dir, 'dist', 'chronolog-pack-9.9.9-test.tgz');
    writeFileSync(sessionTgz, 'fake-session-archive');
    writeFileSync(packTgz, 'fake-pack-archive');

    const resolved = chronologArchives(dir);
    assert.equal(resolved.session, sessionTgz);
    assert.equal(resolved.pack, packTgz);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

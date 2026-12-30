import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadReleaseEntries } from '../release-changelog.ts';
import { ownedTempDir } from './helpers/temp-dir.ts';
import { present } from './helpers/present.ts';

test('release changelog validator rejects human UI audiences and validates supersedes chains', () => {
  const dir = ownedTempDir('tendriller-changelog-');
  try {
    mkdirSync(join(dir, 'releases/entries'), { recursive: true });

    // Human UI audience in deploy entry must be rejected
    writeFileSync(join(dir, 'releases/entries/2026-12-01-bad-audience.json'), JSON.stringify({
      slug: '2026-12-01-bad-audience',
      date: '2026-12-01',
      category: 'feature',
      core_version: '0.3.0-rc.18',
      title: 'Bad audience',
      summary: 'Tries to show a dashboard banner from deploy.',
      broadcast: true,
      audiences: ['agents', 'dashboard'],
    }));
    assert.throws(() => loadReleaseEntries(dir), /deploy-triggered broadcasts may only target agents, mcp/);
    rmSync(join(dir, 'releases/entries/2026-12-01-bad-audience.json'));

    // Unknown category (including retired deprecation) must be rejected
    writeFileSync(join(dir, 'releases/entries/2026-12-01-old-category.json'), JSON.stringify({
      slug: '2026-12-01-old-category',
      date: '2026-12-01',
      category: 'deprecation',
      core_version: '0.3.0-rc.18',
      title: 'Legacy helper deprecated',
      summary: 'Use the replacement helper instead.',
      broadcast: true,
    }));
    assert.throws(() => loadReleaseEntries(dir), /category must be one of feature, breaking, security/);
    rmSync(join(dir, 'releases/entries/2026-12-01-old-category.json'));

    // Valid feature + breaking supersedes chain validates and computes deterministic IDs
    writeFileSync(join(dir, 'releases/entries/2026-12-01-initial-api.json'), JSON.stringify({
      slug: '2026-12-01-initial-api',
      date: '2026-12-01',
      category: 'feature',
      core_version: '0.3.0-rc.18',
      title: 'Initial helper',
      summary: 'Adds helper.',
      broadcast: true,
    }));
    writeFileSync(join(dir, 'releases/entries/2026-12-31-old-api-removed.json'), JSON.stringify({
      slug: '2026-12-31-old-api-removed',
      date: '2026-12-31',
      category: 'breaking',
      core_version: '0.3.0-rc.19',
      title: 'Old helper removed',
      summary: 'Upgrade to 0.3.0-rc.19 and use newHelper.',
      supersedes: '2026-12-01-initial-api',
      broadcast: true,
    }));
    const valid = loadReleaseEntries(dir);
    assert.equal(valid.length, 2);
    assert.equal(valid[0].slug, '2026-12-31-old-api-removed');
    assert.equal(present(valid[0].broadcast).supersedes_id, present(valid[1].broadcast).id);
    assert.equal(present(valid[1].broadcast).kind, 'announcement');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

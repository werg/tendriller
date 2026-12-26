import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync, readlinkSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { hasGnuTar, packArchive } from '../archive-metadata.ts';
import { tempDir } from './helpers/temp-dir.ts';

for (const portable of [false, true]) {
  test(
    `release archives preserve executable intent while normalizing checkout and umask permissions (${portable ? 'built-in writer' : 'GNU tar'})`,
    { skip: !portable && !hasGnuTar() && 'needs GNU tar' },
    (t) => {
      const root = tempDir(t, 'release-metadata-');
      const archives: Buffer[] = [];
      const modes: ReadonlyArray<readonly [number, number, number, number]> = [
        [0, 0o755, 0o644, 0o755],
        [1, 0o775, 0o664, 0o775],
        [2, 0o700, 0o600, 0o700],
      ];
      for (const [index, directoryMode, fileMode, executableMode] of modes) {
        const input = join(root, 'source-' + index);
        const output = join(root, index + '.tgz');
        mkdirSync(input);
        mkdirSync(join(input, 'bin'));
        writeFileSync(join(input, 'package.json'), '{"name":"same-public-package"}\n');
        writeFileSync(join(input, 'bin/run.mjs'), '#!/usr/bin/env node\n');
        chmodSync(input, directoryMode);
        chmodSync(join(input, 'bin'), directoryMode);
        chmodSync(join(input, 'package.json'), fileMode);
        chmodSync(join(input, 'bin/run.mjs'), executableMode);
        packArchive(output, input, ['.'], { portable });
        archives.push(readFileSync(output));
        const listing = execFileSync('tar', ['-tvzf', output], { encoding: 'utf8' });
        assert.match(listing, /-rwxr-xr-x.*\.\/bin\/run\.mjs/);
        assert.match(listing, /-rw-r--r--.*\.\/package\.json/);
      }
      assert.deepEqual(archives[0], archives[1]);
      assert.deepEqual(archives[0], archives[2]);
    },
  );
}

test('the built-in writer keeps long names, links, exclusions and file bytes', (t) => {
  const root = tempDir(t, 'release-portable-');
  const input = join(root, 'in');
  const output = join(root, 'out.tgz');
  const unpacked = join(root, 'unpacked');
  const long = `${'directory-name-'.repeat(5)}/${'file-name-'.repeat(8)}.txt`;
  const bytes = Buffer.from(Array.from({ length: 1537 }, (_, i) => i % 256));
  mkdirSync(join(input, 'a', long, '..'), { recursive: true });
  mkdirSync(join(input, 'a/skip'));
  mkdirSync(unpacked);
  writeFileSync(join(input, 'a', long), bytes);
  writeFileSync(join(input, 'a/skip/secret'), 'no');
  writeFileSync(join(input, 'a/empty'), '');
  symlinkSync('empty', join(input, 'a/link'));
  packArchive(output, input, ['a'], { portable: true, exclude: ['a/skip'] });
  execFileSync('tar', ['-xzf', output, '-C', unpacked]);
  assert.deepEqual(readFileSync(join(unpacked, 'a', long)), bytes);
  assert.equal(readFileSync(join(unpacked, 'a/link'), 'utf8'), '');
  assert.equal(readlinkSync(join(unpacked, 'a/link')), 'empty');
  assert.equal(existsSync(join(unpacked, 'a/skip')), false);
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { bumpChronologPins, canonicalTarballName, validateChronologTarball } from '../bump-chronolog.mjs';

function makeTarGz(entries) {
  const blocks = [];
  for (const [name, content] of Object.entries(entries)) {
    const data = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    const header = Buffer.alloc(512, 0);
    header.write(name, 0, Math.min(name.length, 100), 'utf8');
    header.write('0000644\0', 100, 8, 'utf8');
    header.write('0000000\0', 108, 8, 'utf8');
    header.write('0000000\0', 116, 8, 'utf8');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'utf8');
    header.write('00000000000\0', 136, 12, 'utf8');
    header.fill(0x20, 148, 156);
    header.write('0', 156, 1, 'utf8');
    header.write('ustar\0', 257, 6, 'utf8');
    header.write('00', 263, 2, 'utf8');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'utf8');
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function writeChronologFixtures(chronologDir, { source, sourceTree, dirty = false, packSource = source, version = '0.2.0' }) {
  const peerDir = join(chronologDir, 'artifacts/peer-session');
  const packDir = join(chronologDir, 'artifacts/pack');
  mkdirSync(peerDir, { recursive: true });
  mkdirSync(packDir, { recursive: true });

  const suffix = dirty ? '-dirty' : '';
  const peerFile = join(peerDir, `chronolog-peer-session-${source.slice(0, 8)}${suffix}.tgz`);
  const packFile = join(packDir, `chronolog-pack-${packSource.slice(0, 8)}${suffix}.tgz`);

  writeFileSync(
    peerFile,
    makeTarGz({
      'package/package.json': JSON.stringify({
        name: '@chronolog/peer-session',
        version,
        exports: { './webrtc-native': { import: './webrtc-native.mjs' } },
      }),
      'package/webrtc-native.mjs': 'export const ok = true;\n',
      'package/provenance.json': JSON.stringify({
        format: 'chronolog-peer-session-package/v3',
        repository: 'werg/chronolog',
        source,
        sourceTree,
        dirty,
        profile: 'chronolog-interpretation-v1',
        zeroNativeBuild: true,
      }),
    }),
  );
  writeFileSync(
    packFile,
    makeTarGz({
      'package/package.json': JSON.stringify({ name: '@chronolog/pack', version }),
      'package/provenance.json': JSON.stringify({
        format: 'chronolog-pack-package/v1',
        repository: 'werg/chronolog',
        source: packSource,
        sourceTree,
        dirty,
      }),
    }),
  );

  return { peerFile, packFile };
}

test('validateChronologTarball enforces clean provenance unless allowDirty is set', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bump-chronolog-validate-'));
  try {
    const source = '5597b62600000000000000000000000000000000';
    const sourceTree = '1111111111111111111111111111111111111111';
    const clean = writeChronologFixtures(join(dir, 'clean'), { source, sourceTree, dirty: false });
    const dirty = writeChronologFixtures(join(dir, 'dirty'), { source, sourceTree, dirty: true });

    const validated = validateChronologTarball('peer-session', clean.peerFile);
    assert.equal(validated.provenance.source, source);
    assert.equal(canonicalTarballName('peer-session', validated.provenance), 'chronolog-peer-session-5597b626.tgz');

    assert.throws(() => validateChronologTarball('peer-session', dirty.peerFile), /DIRTY_CHRONOLOG_TARBALL/);
    const dirtyOk = validateChronologTarball('peer-session', dirty.peerFile, { allowDirty: true });
    assert.equal(canonicalTarballName('peer-session', dirtyOk.provenance), 'chronolog-peer-session-5597b626-dirty.tgz');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a clean snapshot build (0.2.3-g<sha>) is no pin to commit: it fails npm ci on wasm-os\'s peer range, so only allowDirty accepts it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bump-chronolog-snapshot-'));
  try {
    const source = '90278d5700000000000000000000000000000000';
    const sourceTree = '3333333333333333333333333333333333333333';
    for (const version of ['0.2.3-g90278d57', '0.2.4-rc.1', '0.2.4+build']) {
      const snapshot = writeChronologFixtures(join(dir, version), { source, sourceTree, dirty: false, version });
      for (const pkgKey of ['peer-session', 'pack']) {
        const file = pkgKey === 'pack' ? snapshot.packFile : snapshot.peerFile;
        assert.throws(() => validateChronologTarball(pkgKey, file), /RELEASE_VERSION_REQUIRED/);
        assert.equal(validateChronologTarball(pkgKey, file, { allowDirty: true }).metadata.version, version);
      }
    }
    const release = writeChronologFixtures(join(dir, 'release'), { source, sourceTree, dirty: false, version: '0.2.4' });
    assert.equal(validateChronologTarball('peer-session', release.peerFile).metadata.version, '0.2.4');
    assert.equal(validateChronologTarball('pack', release.packFile).metadata.version, '0.2.4');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bumpChronologPins updates package.json, prunes old archives and the packages Chronolog no longer ships, supports dry-run, and rejects mismatched sources', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bump-chronolog-pins-'));
  try {
    const source = '5597b626aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const sourceTree = '2222222222222222222222222222222222222222';
    const chronologDir = join(dir, 'chronolog');
    const targetDir = join(dir, 'tendriller');
    writeChronologFixtures(chronologDir, { source, sourceTree, dirty: false });

    mkdirSync(join(targetDir, 'test/artifacts'), { recursive: true });
    writeFileSync(join(targetDir, 'test/artifacts/chronolog-peer-session-00000000.tgz'), 'stale');
    writeFileSync(join(targetDir, 'test/artifacts/chronolog-authority-00000000.tgz'), 'stale');
    // A Chronolog OS package, pinned elsewhere: the bump never touches it
    writeFileSync(join(targetDir, 'test/artifacts/chronolog-wasm-os-0.7.0.tgz'), 'kept');
    writeFileSync(join(targetDir, 'test/artifacts/chronolog-pack-00000000.tgz'), 'stale');
    writeFileSync(
      join(targetDir, 'package.json'),
      `${JSON.stringify({
        name: 'tendriller-fixture',
        private: true,
        devDependencies: {
          '@chronolog/peer-session': 'file:test/artifacts/chronolog-peer-session-00000000.tgz',
          '@chronolog/authority': 'file:test/artifacts/chronolog-authority-00000000.tgz',
          '@chronolog/wasm-os': 'file:test/artifacts/chronolog-wasm-os-0.7.0.tgz',
          '@chronolog/pack': 'file:test/artifacts/chronolog-pack-00000000.tgz',
        },
      }, null, 2)}\n`,
    );

    const dry = bumpChronologPins({
      targetDir,
      fromLocal: chronologDir,
      skipBuild: true,
      noInstall: true,
      prune: true,
      dryRun: true,
      log: () => {},
    });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.source, source);
    const unchanged = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8'));
    assert.equal(unchanged.devDependencies['@chronolog/peer-session'], 'file:test/artifacts/chronolog-peer-session-00000000.tgz');
    assert.deepEqual(dry.retired, ['@chronolog/authority']);
    assert.equal(unchanged.devDependencies['@chronolog/authority'], 'file:test/artifacts/chronolog-authority-00000000.tgz');

    const applied = bumpChronologPins({
      targetDir,
      fromLocal: chronologDir,
      skipBuild: true,
      noInstall: true,
      prune: true,
      log: () => {},
    });
    // The stale peer-session and pack archives, and the authority archive Chronolog stopped shipping
    assert.equal(applied.pruned.length, 3);
    assert.deepEqual(applied.retired, ['@chronolog/authority']);
    assert.equal(applied.dirty, false);

    const updated = JSON.parse(readFileSync(join(targetDir, 'package.json'), 'utf8'));
    assert.equal(updated.devDependencies['@chronolog/peer-session'], 'file:test/artifacts/chronolog-peer-session-5597b626.tgz');
    assert.equal(Object.hasOwn(updated.devDependencies, '@chronolog/authority'), false);
    assert.equal(updated.devDependencies['@chronolog/wasm-os'], 'file:test/artifacts/chronolog-wasm-os-0.7.0.tgz');
    assert.equal(updated.devDependencies['@chronolog/pack'], 'file:test/artifacts/chronolog-pack-5597b626.tgz');

    const files = readdirSync(join(targetDir, 'test/artifacts')).sort();
    assert.deepEqual(files, [
      'chronolog-pack-5597b626.tgz',
      'chronolog-peer-session-5597b626.tgz',
      'chronolog-wasm-os-0.7.0.tgz',
    ]);

    // Mismatched source commit across packages must throw
    const badChronolog = join(dir, 'chronolog-mismatch');
    writeChronologFixtures(badChronolog, {
      source,
      sourceTree,
      dirty: false,
      packSource: '99999999bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    });
    assert.throws(
      () =>
        bumpChronologPins({
          targetDir,
          fromLocal: badChronolog,
          skipBuild: true,
          noInstall: true,
          log: () => {},
        }),
      /CHRONOLOG_SOURCE_MISMATCH/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

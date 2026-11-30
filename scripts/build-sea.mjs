// Build a self-contained Node.js Single Executable Application (SEA) binary for `tendril`
// (multi-call: `tendril` and `git-remote-tendril`), embedding the complete zero-Node runtime
// (`@tendriller/core`, `@tendriller/kit`, `@tendriller/tools`, `@chronolog/peer-session` +
// `sqlite-cas.wasm` + `quickjs-ng` + `@chronolog/pack` + `esbuild-wasm` + pure-JS WebRTC).
//
// Usage:
//   node scripts/build-sea.mjs [--target linux-x64|linux-arm64|darwin-arm64|darwin-x64|win32-x64]
//                              [--node-binary /path/to/official/node]
//                              [--node-version 22.22.1]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { ARCHIVE_METADATA } from './archive-metadata.mjs';
import { extractVerifiedTarGz } from '../contract/release-verify.mjs';

const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';
const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const outDir = join(dist, 'sea');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const require = createRequire(import.meta.url);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

const { values } = parseArgs({
  options: {
    target: { type: 'string', default: `${process.platform}-${process.arch}` },
    'node-binary': { type: 'string' },
    'node-version': { type: 'string', default: process.versions.node },
  },
});

const [targetPlatform, targetArch] = values.target.split('-');
if (!targetPlatform || !targetArch) {
  throw new Error(`Invalid --target "${values.target}". Expected <platform>-<arch> (e.g. linux-x64).`);
}

for (const requiredDir of ['dist/sdk', 'dist/kit', 'dist/tools']) {
  if (!existsSync(join(root, requiredDir, 'package.json'))) {
    throw new Error(`Missing ${requiredDir}. Run \`npm run build:artifacts\` first.`);
  }
}

function binaryHasSentinel(filePath) {
  try {
    return readFileSync(filePath).includes(Buffer.from(SENTINEL, 'ascii'));
  } catch {
    return false;
  }
}

/**
 * Resolve a standalone official Node binary containing `NODE_SEA_FUSE_*`.
 * Distro-packaged `/usr/bin/node` (e.g. Debian/Ubuntu shared `libnode.so`) lacks the SEA fuse
 * and is not portable; in that case fetch and SHA-256-verify the official nodejs.org release.
 */
async function resolveHostNodeBinary(platform, arch, version) {
  if (values['node-binary']) {
    const explicit = resolve(values['node-binary']);
    if (!binaryHasSentinel(explicit)) {
      throw new Error(`--node-binary ${explicit} does not contain the Node SEA sentinel fuse (${SENTINEL}).`);
    }
    return explicit;
  }
  if (platform === process.platform && arch === process.arch && binaryHasSentinel(process.execPath)) {
    return process.execPath;
  }

  const nodeOs = platform === 'win32' ? 'win' : platform;
  const archiveExt = platform === 'win32' ? 'zip' : 'tar.gz';
  const stem = `node-v${version}-${nodeOs}-${arch}`;
  const archiveName = `${stem}.${archiveExt}`;
  const binRel = platform === 'win32' ? 'node.exe' : 'bin/node';
  const cacheDir = join(root, '.cache', 'node-sea', stem);
  const cachedBin = join(cacheDir, binRel);
  if (existsSync(cachedBin) && binaryHasSentinel(cachedBin)) {
    return cachedBin;
  }

  if (platform === 'win32') {
    throw new Error(`Cross-fetching Windows Node zip requires --node-binary <path-to-node.exe> on non-Windows hosts.`);
  }

  const baseUrl = `https://nodejs.org/dist/v${version}`;
  process.stderr.write(`[build-sea] Fetching official Node v${version} (${archiveName}) for SEA injection...\n`);
  const sumsRes = await fetch(`${baseUrl}/SHASUMS256.txt`, { signal: AbortSignal.timeout(30_000) });
  if (!sumsRes.ok) throw new Error(`Failed to fetch ${baseUrl}/SHASUMS256.txt (HTTP ${sumsRes.status}).`);
  const sumsText = await sumsRes.text();
  const sumLine = sumsText.split('\n').find(line => line.trim().endsWith(` ${archiveName}`));
  if (!sumLine) throw new Error(`SHASUMS256.txt did not list ${archiveName}.`);
  const expectedSha = sumLine.trim().split(/\s+/u)[0];

  const tgzRes = await fetch(`${baseUrl}/${archiveName}`, { signal: AbortSignal.timeout(120_000) });
  if (!tgzRes.ok) throw new Error(`Failed to fetch ${baseUrl}/${archiveName} (HTTP ${tgzRes.status}).`);
  const tgzBytes = Buffer.from(await tgzRes.arrayBuffer());
  const actualSha = sha256(tgzBytes);
  if (actualSha !== expectedSha) {
    throw new Error(`Official Node archive SHA-256 mismatch for ${archiveName}: expected ${expectedSha}, got ${actualSha}`);
  }

  // Extract only `bin/node` from the official tarball (pure JS via zlib + ustar scan).
  const tar = gunzipSync(tgzBytes);
  let offset = 0;
  let foundNode = null;
  const targetEntry = `${stem}/${binRel}`;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every(b => b === 0)) break;
    const text = (s, e) => header.subarray(s, e).toString('utf8').replace(/\0.*$/su, '');
    const sizeRaw = text(124, 136).trim();
    const size = sizeRaw ? parseInt(sizeRaw, 8) : 0;
    const prefix = text(345, 500);
    const name = [prefix, text(0, 100)].filter(Boolean).join('/').replace(/^\.\//u, '');
    offset += 512;
    if (name === targetEntry) {
      foundNode = tar.subarray(offset, offset + size);
      break;
    }
    offset += Math.ceil(size / 512) * 512;
  }
  if (!foundNode) throw new Error(`Did not find ${targetEntry} inside ${archiveName}.`);
  mkdirSync(dirname(cachedBin), { recursive: true });
  writeFileSync(cachedBin, foundNode, { mode: 0o755 });
  if (!binaryHasSentinel(cachedBin)) {
    throw new Error(`Extracted ${cachedBin} does not contain the Node SEA sentinel fuse.`);
  }
  return cachedBin;
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const stage = mkdtempSync(join(tmpdir(), 'tendril-sea-stage-'));
try {
  const nm = join(stage, 'node_modules');
  mkdirSync(nm, { recursive: true });
  writeFileSync(join(stage, 'package.json'), JSON.stringify({ name: 'tendriller-sea-runtime', private: true, type: 'module' }, null, 2) + '\n');

  const copyFiltered = (src, dest, filter) => {
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true, dereference: true, ...(filter ? { filter } : {}) });
  };
  const noDevJunk = src => !/\.(?:map|d\.m?ts|tsbuildinfo)$/u.test(src) && !/[\\/]test[\\/]?$/u.test(src);

  // 1. Built public Tendriller packages (exclude 27 MB browser preview/TTS bundle from the headless CLI binary).
  copyFiltered(join(dist, 'sdk'), join(nm, '@tendriller/core'), noDevJunk);
  copyFiltered(join(dist, 'kit'), join(nm, '@tendriller/kit'), noDevJunk);
  copyFiltered(join(dist, 'tools'), join(nm, '@tendriller/tools'), src =>
    noDevJunk(src) && !/[\\/](?:lib[\\/]preview\.mjs|bin[\\/]tendril-preview\.mjs)$/u.test(src));

  // 2. Chronolog packages (peer-session includes sqlite-cas.wasm + reducer-worker.mjs + webrtc-native.mjs).
  copyFiltered(join(root, 'node_modules/@chronolog/authority'), join(nm, '@chronolog/authority'), noDevJunk);
  copyFiltered(join(root, 'node_modules/@chronolog/peer-session'), join(nm, '@chronolog/peer-session'), noDevJunk);
  copyFiltered(join(root, 'node_modules/@chronolog/pack'), join(nm, '@chronolog/pack'), noDevJunk);

  const seenDeps = new Set();
  const copyDepTree = name => {
    if (seenDeps.has(name)) return;
    seenDeps.add(name);
    const src = join(root, 'node_modules', name);
    if (!existsSync(src)) return;
    copyFiltered(src, join(nm, name), noDevJunk);
    const depPkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
    for (const child of Object.keys(depPkg.dependencies ?? {})) copyDepTree(child);
  };

  // 3. QuickJS-NG WASM runtime (including transitive deps like @jitl/quickjs-ffi-types).
  copyDepTree('quickjs-emscripten-core');
  copyDepTree('@jitl/quickjs-ng-wasmfile-release-sync');

  // 4. Pinned esbuild-wasm (exact files verified by @chronolog/pack + Node service launcher).
  const esbuildWasmSrc = join(root, 'node_modules/esbuild-wasm');
  const esbuildWasmDest = join(nm, 'esbuild-wasm');
  for (const rel of ['package.json', 'esbuild.wasm', 'lib/main.js', 'bin/esbuild', 'wasm_exec.js', 'wasm_exec_node.js', 'LICENSE.md']) {
    const srcFile = join(esbuildWasmSrc, rel);
    if (!existsSync(srcFile)) continue;
    const destFile = join(esbuildWasmDest, rel);
    mkdirSync(dirname(destFile), { recursive: true });
    copyFileSync(srcFile, destFile);
  }
  chmodSync(join(esbuildWasmDest, 'bin/esbuild'), 0o755);

  // 5. Pure-JS WebRTC (`werift`): if peer-session has not yet bundled werift, include ONLY its
  //    1.2 MB ESM entrypoint + multicast-dns deps (omitting 13 MB mediabunny + 11.8 MB CJS/maps).
  const peerSessionPkg = JSON.parse(readFileSync(join(nm, '@chronolog/peer-session/package.json'), 'utf8'));
  if (peerSessionPkg.dependencies?.werift) {
    const weriftSrc = join(root, 'node_modules/werift');
    const weriftDest = join(nm, 'werift');
    for (const rel of ['package.json', 'lib/index.mjs', 'THIRD_PARTY_LICENSES_LIBWEBRTC.txt']) {
      const srcFile = join(weriftSrc, rel);
      const destFile = join(weriftDest, rel);
      mkdirSync(dirname(destFile), { recursive: true });
      copyFileSync(srcFile, destFile);
    }
    copyDepTree('multicast-dns');
  }

  // Pack the runtime tree into one deterministic gzipped tar archive embedded as a SEA asset.
  const runtimeTgz = join(outDir, 'runtime.tgz');
  execFileSync('tar', [...ARCHIVE_METADATA, '-czf', runtimeTgz, '-C', stage, '.']);
  const runtimeSize = statSync(runtimeTgz).size;

  const seaBlob = join(outDir, 'sea-prep.blob');
  const seaConfigPath = join(outDir, 'sea-config.json');
  writeFileSync(seaConfigPath, JSON.stringify({
    main: join(root, 'tools/sea/launcher.cjs'),
    output: seaBlob,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
    assets: {
      'runtime.tgz': runtimeTgz,
    },
  }, null, 2) + '\n');

  execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });

  const hostNodeBin = await resolveHostNodeBinary(targetPlatform, targetArch, values['node-version']);
  const ext = targetPlatform === 'win32' ? '.exe' : '';
  const binName = `tendril-${targetPlatform}-${targetArch}${ext}`;
  const binaryPath = join(outDir, binName);
  copyFileSync(hostNodeBin, binaryPath);
  if (targetPlatform !== 'win32') chmodSync(binaryPath, 0o755);

  if (targetPlatform === 'darwin' && process.platform === 'darwin') {
    execFileSync('codesign', ['--remove-signature', binaryPath], { stdio: 'inherit' });
  }

  const postjectBin = require.resolve('postject/dist/cli.js');
  const postjectArgs = [
    postjectBin,
    binaryPath,
    'NODE_SEA_BLOB',
    seaBlob,
    '--sentinel-fuse',
    SENTINEL,
    ...(targetPlatform === 'darwin' ? ['--macho-segment-name', 'NODE_SEA'] : []),
  ];
  execFileSync(process.execPath, postjectArgs, { stdio: 'inherit' });

  if (targetPlatform === 'darwin' && process.platform === 'darwin') {
    execFileSync('codesign', ['--sign', '-', binaryPath], { stdio: 'inherit' });
  }
  if (targetPlatform !== 'win32') chmodSync(binaryPath, 0o755);

  // Clean up intermediate prep artifacts so dist/sea holds the final binary + manifest.
  rmSync(seaBlob, { force: true });
  rmSync(seaConfigPath, { force: true });
  rmSync(runtimeTgz, { force: true });

  const binaryBytes = readFileSync(binaryPath);
  const manifest = {
    format: 'tendriller-sea-binary/v1',
    version: pkg.version,
    platform: targetPlatform,
    arch: targetArch,
    node: values['node-version'],
    file: binName,
    size: binaryBytes.length,
    embeddedRuntimeCompressedBytes: runtimeSize,
    sha256: sha256(binaryBytes),
  };
  writeFileSync(join(outDir, 'sea-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  writeFileSync(join(outDir, 'SHA256SUMS'), `${manifest.sha256}  ${binName}\n`);
  console.log(JSON.stringify(manifest, null, 2));
} finally {
  rmSync(stage, { recursive: true, force: true });
}

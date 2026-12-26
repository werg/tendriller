// Build the single-file executable (SEA) of `tendril` (multi-call: `tendril` and `git-remote-tendril`) for local use.
//
// The release builds all platforms from its own verified archives (`npm run release:artifacts`, scripts/release-sea.ts). This is the same
// build for one platform from the artifacts of `npm run build:artifacts`: each input archive is hashed against the build's own records
// (dist/provenance.json and dist/tools-manifest.json for the SDK, kit and tools; the pinned Chronolog session archive named in
// package.json), the third-party packages come from package-lock.json integrity, and Node is the official binary pinned in
// scripts/sea-node.json. Output: dist/sea/tendriller-sea-<platform>-<version>.tgz (the artifact) and the executable unpacked beside it.
//
//   node scripts/build-sea.ts [--target linux-x64|linux-arm64|darwin-arm64|darwin-x64|win32-x64]
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { unpackTarGz } from '../contract/archive.ts';
import { buildSeaAssets, localSeaComponents, seaPlatforms } from './sea.ts';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const output = join(dist, 'sea');
const json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const { values } = parseArgs({ options: { target: { type: 'string', default: `${process.platform}-${process.arch}` } } });
if (!seaPlatforms().includes(values.target)) throw new Error(`Unknown --target ${values.target}; use one of ${seaPlatforms().join(', ')}.`);

const pkg = json(join(root, 'package.json')) as { version: string };
const components = localSeaComponents(root, dist);

const built = await buildSeaAssets({ root, dist, output, version: pkg.version, components, only: [values.target] });
const [asset] = built.platforms;
if (!asset) throw new Error(`Build produced no asset for target ${values.target}`);
// The executable unpacked for local use; the artifact is the tarball.
const files = unpackTarGz(readFileSync(join(output, asset.file)), { maxTotalBytes: 512 * 1024 * 1024 });
mkdirSync(output, { recursive: true });
rmSync(join(output, asset.executable), { force: true });
const executableBytes = files.get(asset.executable);
if (!executableBytes) throw new Error(`Archive ${asset.file} did not contain ${asset.executable}`);
writeFileSync(join(output, asset.executable), executableBytes);
if (!values.target.startsWith('win32')) chmodSync(join(output, asset.executable), 0o755);
console.log(JSON.stringify({ ...asset, executablePath: join(output, asset.executable) }, null, 2));

import { spawn, type ChildProcess } from 'node:child_process';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { basename, resolve } from 'node:path';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { fetchPinnedNode, readSeaNodePin } from '../../../scripts/sea-node-pin.ts';
import { randomUUID } from 'node:crypto';
import { NETWORK_PROFILES } from './scenarios.ts';
import { releaseAnchor, sha256, type ReleaseAnchor } from './anchor.ts';
import { prepareMountTargets } from './mounts.ts';
import { networkLabResources } from './resources.ts';

const { values } = parseArgs({
  options: {
    output: { type: 'string' },
    image: { type: 'string', default: 'tendriller-network-lab:playwright-1.65' },
    'node-binary': { type: 'string' },
    'browser-controls': { type: 'boolean', default: false },
    'artifact-root': { type: 'string' },
    profile: { type: 'string' },
    'idle-ms': { type: 'string', default: '15000' },
    'memory-mib': { type: 'string' },
    cpus: { type: 'string' },
    // Run seeded chaos (scripts/test-chaos.mjs --network) in the lab instead of a profile.
    chaos: { type: 'string' },
  },
});
if (!values.output) throw new Error('Usage: node test/e2e/network-qualification/run.ts --output NEW_DIRECTORY [--node-binary OFFICIAL_LINUX_NODE]');
// The lab mounts a Node into its Linux container. This Node serves when it is an official Linux
// build. A distribution's Node that loads a shared libnode (Debian/Ubuntu's nodejs) cannot start
// there, nor can a macOS binary: the lab then uses the official Node pinned in
// scripts/sea-node.json, downloaded once, checked against its pinned SHA-256 and kept in .cache/.
async function labNode(): Promise<string> {
  const own = process.execPath;
  if (process.platform === 'linux' && !(await readFile(own)).includes('libnode.so')) return own;
  const platform = `linux-${process.arch}`;
  const pin = readSeaNodePin();
  const entry = pin.platforms[platform];
  if (!entry) throw new Error(`NETWORK_LAB_NODE_UNAVAILABLE: no pinned official Node for ${platform}; pass --node-binary with an official Linux Node build`);
  const cacheDirectory = fileURLToPath(new URL('../../../.cache/node-downloads/', import.meta.url));
  const target = resolve(cacheDirectory, `node-v${pin.version}-${platform}`);
  console.error(`The lab needs an official Linux Node (${own} ${process.platform === 'linux' ? 'loads a shared libnode' : 'is not a Linux build'}); using the pinned Node v${pin.version}.`);
  // The kept archive is checked against its pinned SHA-256 on every run, and the binary taken from it
  const binary = await fetchPinnedNode(pin, platform, { cacheDirectory });
  await mkdir(cacheDirectory, { recursive: true });
  await writeFile(`${target}.tmp`, binary, { mode: 0o755 });
  await chmod(`${target}.tmp`, 0o755);
  await rename(`${target}.tmp`, target);
  return target;
}
values['node-binary'] ??= await labNode();
{
  const head = await readFile(values['node-binary']);
  if (head.includes('libnode.so')) {
    throw new Error(`NETWORK_LAB_NODE_SHARED: ${values['node-binary']} loads a shared libnode that the lab container lacks; pass --node-binary with an official Node build (nodejs.org, e.g. .cache/node-sea/node-v*/bin/node)`);
  }
}
const resources = networkLabResources({ memoryMiB: values['memory-mib'], cpus: values.cpus });
const application = Boolean(values['artifact-root']);
const chaos = values.chaos !== undefined;
if (chaos && (!application || values.profile || values['browser-controls'])) throw new Error('--chaos requires --artifact-root and no --profile or --browser-controls');
if (application && !chaos && (!(values.profile === 'suite' || NETWORK_PROFILES.includes(values.profile ?? '')) || values['browser-controls'])) throw new Error('Choose one application --profile, without --browser-controls');
if (!application && values.profile) throw new Error('An application profile requires --artifact-root');
const chaosArgs = chaos ? values.chaos!.split(/\s+/).filter(Boolean) : [];
if (chaosArgs.some(arg => !/^--?[a-z-]+$|^[A-Za-z0-9.:_-]+$/.test(arg))) throw new Error('Chaos arguments must be plain options and values');
const idleMs = Number(values['idle-ms']);
if (!Number.isSafeInteger(idleMs) || idleMs < 1000 || idleMs > 48 * 60 * 60 * 1000) throw new Error('Invalid bounded idle interval');
let kit: string | undefined;
let anchor: ReleaseAnchor | undefined;
if (application) {
  anchor = await releaseAnchor(values['artifact-root']!);
  kit = anchor.kit;
  if (typeof kit !== 'string' || basename(kit) !== kit || !/^tendriller-first-app-[a-zA-Z0-9.-]+\.tgz$/.test(kit)) throw new Error('Invalid immutable first-app record');
}
const output = resolve(values.output);
await mkdir(output, { recursive: false, mode: 0o700 });
const source = fileURLToPath(new URL('.', import.meta.url));
const workspace = resolve(source, '../../..');
if (application) {
  await prepareMountTargets(workspace);
}
const name = `tendriller-network-lab-${randomUUID()}`;
await writeFile(resolve(output, 'run.json'), JSON.stringify({
  version: 1,
  startedAt: new Date().toISOString(),
  observerPid: process.pid,
  container: name,
  profile: values.profile ?? null,
  idleMs,
  anchor: anchor ?? null,
  nodeSha256: sha256(await readFile(values['node-binary'])),
  harnessEntrySha256: sha256(await readFile(fileURLToPath(import.meta.url))),
  config: {
    image: values.image,
    cpus: resources.cpus,
    memoryBytes: resources.memoryBytes,
    memorySwapBytes: resources.memorySwapBytes,
    publishedPorts: [],
    restart: 'no',
    idleCounterSampling: 'closed-segment-endpoints-only',
    localProgressIntervalMs: 60_000,
  },
  scope: 'local application/host traffic; not Cloudflare billing, physical OS sleep, or future model wake',
}, null, 2) + '\n', { mode: 0o600 });
let stopped = false;
let child: ChildProcess | undefined;
const command = (args: string[], timeout = 120_000): Promise<void> => new Promise((accept, reject) => {
  const proc = spawn('docker', args, { stdio: 'ignore' });
  const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error('NETWORK_LAB_DOCKER_TIMEOUT')); }, timeout);
  proc.once('error', error => { clearTimeout(timer); reject(error); });
  proc.once('exit', code => { clearTimeout(timer); code === 0 ? accept() : reject(new Error('NETWORK_LAB_DOCKER_FAILED')); });
});
async function stop(signal: NodeJS.Signals): Promise<void> {
  if (stopped) return;
  stopped = true;
  // Timestamp precedes interruption, not inferred retrospectively from exit.
  await writeFile(resolve(output, 'stop-request.json'), JSON.stringify({ at: new Date().toISOString(), event: 'stop-request' }) + '\n');
  await command(['rm', '--force', name], 10_000).catch(() => {});
  child?.kill(signal);
}
const interrupt = (): void => { void stop('SIGTERM'); };
process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
try {
  // No host networking, no published ports and no host filesystem state except
  // this new output directory and the read-only fixture/Node binary.
  await new Promise<void>((accept, reject) => {
    child = spawn('docker', [
      'run', '--rm', '--init', '--name', name, '--label', 'com.tendriller.network-lab=true',
      '--cap-add', 'NET_ADMIN', ...resources.dockerArgs,
      ...(values['browser-controls'] || application ? ['--shm-size=256m'] : []),
      '--mount', `type=bind,source=${source},target=/lab,readonly`,
      '--mount', `type=bind,source=${resolve(values['node-binary']!)},target=/usr/local/bin/node,readonly`,
      '--mount', `type=bind,source=${output},target=/evidence`,
      ...(values['browser-controls'] ? ['--mount', `type=bind,source=${resolve(workspace, 'node_modules')},target=/node_modules,readonly`] : []),
      ...(application ? [
        '--mount', `type=bind,source=${workspace},target=/workspace,readonly`,
        '--mount', `type=bind,source=${resolve(values['artifact-root']!, 'dist')},target=/workspace/dist,readonly`,
        '--mount', `type=bind,source=${resolve(values['artifact-root']!, 'server/public')},target=/workspace/server/public,readonly`,
        '--mount', `type=bind,source=${resolve(values['artifact-root']!, 'server/wrangler.jsonc')},target=/workspace/server/wrangler.jsonc,readonly`,
        '--env', `NETWORK_LAB_IDLE_MS=${idleMs}`,
        '--env', 'NETWORK_LAB_PROGRESS=/evidence/network-progress.json',
      ] : []),
      values.image,
      ...(values['browser-controls'] || application ? ['xvfb-run', '-a', '--server-args=-screen 0 1920x1080x24'] : []),
      'node',
      ...(chaos ? ['/workspace/scripts/test-chaos.mjs', '--first-app-archive', `/workspace/dist/${kit}`, '--network',
        '--report', '/evidence/chaos.json', ...chaosArgs] :
        application ? ['/workspace/scripts/test-first-app.mjs', '--first-app-archive', `/workspace/dist/${kit}`,
        '--network-lab-profile', values.profile!, '--report', '/evidence/first-app.json'] :
        [values['browser-controls'] ? '/lab/browser-probe.ts' : '/lab/control-probe.ts']),
    ], { stdio: 'inherit' });
    const idleSegments = values.profile === 'suite' ? NETWORK_PROFILES.length : 1;
    const timer = setTimeout(() => { void stop('SIGTERM'); reject(new Error('NETWORK_LAB_RUN_TIMEOUT')); }, chaos ? 120 * 60_000 : application ? 25 * 60_000 + idleSegments * idleMs : 90_000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('exit', code => { clearTimeout(timer); code === 0 && !stopped ? accept() : reject(new Error('NETWORK_LAB_PROBE_FAILED')); });
  });
} finally {
  await command(['rm', '--force', name], 10_000).catch(() => {});
  process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
}

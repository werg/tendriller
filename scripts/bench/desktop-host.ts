#!/usr/bin/env node
// A long-lived local Desktop for manual profiling. Start one packed host, then
// publish as many template revisions as needed against the same page and log.
import { existsSync, watch } from 'node:fs';
import type { FSWatcher } from 'node:fs';
import { cp, readFile, rm, writeFile, rename } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Interface } from 'node:readline';
import { parseArgs } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import type { AgentLine } from '../first-app-fixture.ts';
import { FIXTURE_OWNER, createLocalDispatcher, seedDesktopAssets, startAgentProgram, startPackedHost } from '../first-app-fixture.ts';
import { benchProxyWorker } from './host.ts';
import { stopRequested } from '../../tools/cli/lib/desktop-project.ts';
import { prepareWorld } from './workspace.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

interface DesktopHostHandle {
  host: { dispose(): Promise<void> };
  app: string;
  preload: string;
  cli: string;
  tendril?: (args: string[]) => Promise<Record<string, unknown>>;
}

interface DesktopDescriptor {
  id: string;
  url: string;
  port: number;
}

const { values } = parseArgs({
  options: {
    help: { type: 'boolean', short: 'h' },
    root: { type: 'string' },
    'state-dir': { type: 'string' },
    port: { type: 'string', default: '8798' },
    'cold-images': { type: 'boolean' },
    'local-bridge': { type: 'boolean' },
    'local-terminal': { type: 'boolean' },
    watch: { type: 'boolean' },
  },
});
if (values.help) {
  console.log(`node scripts/bench/desktop-host.ts [--root DIR] [--port 8798] [--watch] [--local-terminal] [--local-bridge] [--cold-images]

Use Node 24 with the packed dist archives and installed OS images in DIR
(default this checkout). Listen on loopback with the fixture HTTPS certificate.
Anyone with local access can write to the demo. Use disposable data only.

Wait for READY, then open the printed URL in a browser.
  redeploy   Rebuild and publish the Desktop UI, then reload the browser.
  quit       Stop the agent and host and delete the temporary workspace.

SIGUSR2 requests a redeploy. SIGINT or SIGTERM shuts down after current work.
Closing stdin leaves the host running. A restart creates a fresh room.
--watch automatically redeploys on edits in docs/tutorial/templates/{desktop,commons}.
--cold-images bypasses local public image reuse for a cold setup.
--local-bridge includes the checkout OS bridge in this Desktop only.
--local-terminal also bundles the current terminal and operation helpers into the temporary kit.
Other kit, host, reducer and image changes require a new fixture with new builds.`);
  process.exit(0);
}
const port = Number(values.port);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Expected --port 1 through 65535');
const root = resolve(values.root ?? join(import.meta.dirname, '../..'));
const log = (message: string): void => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
const dispatcher = createLocalDispatcher();
setGlobalDispatcher(dispatcher);
const persistent = values['state-dir'];
const directory = persistent ? resolve(persistent) : ownedTempDir('desktop-host-');
let world: DesktopHostHandle | undefined;
let agent: ReturnType<typeof startAgentProgram> | undefined;
let commands: Interface | undefined;
let stopping = false;
let redeploy = false;
const watchers: FSWatcher[] = [];
let watchTimer: ReturnType<typeof setTimeout> | undefined;
let wake: (() => void) | null = null;

function ready(url: string): void {
  console.log('WORKSPACE', world!.app);
  console.log('SHELL', 'tendril --workspace ' + JSON.stringify(world!.app) + ' --page desktop shell');
  console.log('READY', url);
}
function stop(): void {
  stopping = true;
  wake?.();
}
function refresh(): void {
  redeploy = true;
  wake?.();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.on('SIGUSR2', refresh);

// The CLI creates a thin instance. Replace only its workspace template
// sources, including removals, leaving the instance, data and bindings alone.
async function updateSources(): Promise<void> {
  // Helpers as the kit's build leaves them: their Chronolog OS imports point into the kit
  const tutorial = join(root, 'docs/tutorial');
  const helpers = join(root, 'dist/kit/helpers');
  for (const name of ['commons', 'desktop']) {
    const target = join(world!.app, 'templates', name);
    await rm(target, { recursive: true, force: true });
    await cp(join(tutorial, 'templates', name), target, { recursive: true });
  }
  if (persistent) {
    const kit = join(world!.app, 'node_modules/@tendriller/kit');
    await cp(join(helpers, 'shared-os-image.mjs'), join(kit, 'helpers/shared-os-image.mjs'));
    process.env.TENDRIL_SANDBOX_ROOT = join(kit, 'wasm-os');
    process.env.TENDRIL_DESKTOP_HOST_IMAGE = '1';
  }
  if (values['local-bridge']) {
    const { localBridge } = await import('./desktop-bridge.ts');
    await localBridge(root, join(world!.app, 'templates', 'desktop'));
  }
  if (values['local-terminal']) {
    for (const helper of ['proc-operation.mjs', 'provisional-proc.mjs', 'local-sandbox.mjs', 'local-llm-server.mjs']) {
      await cp(join(helpers, helper), join(world!.app, 'node_modules/@tendriller/kit/helpers', helper));
    }
    const { build } = await import('../lib/esbuild.ts');
    await build({
      entryPoints: [join(tutorial, 'shared/helpers/xterm-terminal.ts')],
      bundle: true,
      format: 'esm',
      minify: true,
      loader: { '.css': 'text' },
      outfile: join(world!.app, 'node_modules/@tendriller/kit/helpers/xterm-terminal.mjs'),
    });
  }
}

const manifest = join(directory, 'desktop.json');
async function openProject(): Promise<DesktopDescriptor | undefined> {
  const saved = persistent
    ? await readFile(manifest, 'utf8').then(
        (text) => JSON.parse(text) as DesktopDescriptor,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
          return undefined;
        },
      )
    : undefined;
  if (saved) {
    if (port !== saved.port) throw Error('This project uses port ' + saved.port);
    const app = join(directory, 'application');
    const host = await startPackedHost({
      root: join(directory, 'bench-root'),
      engine: join(directory, 'engine'),
      directory,
      port,
      seed: false,
      proxyScript: benchProxyWorker(),
    });
    await seedDesktopAssets(host.host, { root, directory });
    world = {
      host,
      app,
      preload: join(directory, 'local-network.mjs'),
      cli: join(app, 'node_modules/@tendriller/tools/bin/tendril.mjs'),
    };
    return saved;
  }
  // A failed cold provision may have already registered a page. Never
  // overwrite a partially initialized workspace with a new project.
  if (persistent && existsSync(join(directory, 'application', 'tendriller.json'))) {
    throw Error('Interrupted first start. The workspace was preserved at ' + directory + '. Inspect host.log before retrying with a new name.');
  }
  // Use the real preset path, since the bench's ordinary source-page
  // setup does not apply presets. No other benchmark gets anonymous writes.
  world = await prepareWorld({ root, directory, port, pages: [], fillImages: true, cacheDesktopImages: !values['cold-images'], rateLimit: 100000, log });
  if (stopping) return undefined;
  await updateSources();
  log('Creating the Desktop demo');
  const page = (await world.tendril!([
    'page', 'new', 'desktop', '--template', 'desktop', '--preset', 'demo',
    '--access', 'write-anonymous', '--agent-handle', 'bench-desktop',
  ])) as { id: string; params?: { demoMode?: boolean }; access?: string };
  if (!page.params?.demoMode || page.access !== 'write-anonymous') throw Error('Unexpected Desktop demo preset or access');
  if (stopping) return undefined;
  const record = JSON.parse(await readFile(join(world.app, '.tendriller/pages', page.id, 'page.json'), 'utf8')) as {
    open_url: string;
    page_url: string;
  };
  const claim = await fetch(record.open_url, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${FIXTURE_OWNER.token}` } });
  await claim.body?.cancel();
  if (claim.status !== 303) throw Error(`Desktop claim failed (HTTP ${claim.status})`);
  const descriptor: DesktopDescriptor = { id: page.id, url: record.page_url, port };
  if (persistent) {
    await writeFile(manifest + '.tmp', JSON.stringify(descriptor), { mode: 0o600 });
    await rename(manifest + '.tmp', manifest);
  }
  return descriptor;
}

async function serve(): Promise<void> {
  const page = await openProject();
  if (stopping || !page || !world) return;
  agent = startAgentProgram({ cwd: world.app, preload: world.preload, cli: world.cli, events: [] });
  await agent.waitFor((event: AgentLine) => event.page === page.id && event.canAuthor === true, 'Desktop agent', 240_000);
  agent.exited.then(() => {
    if (stopping) return;
    console.error('Desktop agent stopped unexpectedly', agent!.stderr());
    process.exitCode = 1;
    stop();
  });
  const url = page.url;
  if (!persistent) {
    log(`Local anonymous-write fixture, pid ${process.pid}. Enter redeploy or quit.`);
    ready(url);
  }
  if (persistent) {
    const response = await fetch(url);
    await response.body?.cancel();
    if (!response.ok) throw Error('Desktop HTTP ' + response.status);
    const readyFile = join(directory, 'ready.json');
    await writeFile(readyFile + '.tmp', JSON.stringify({ pid: process.pid, url, port, workspace: world.app }), { mode: 0o600 });
    await rename(readyFile + '.tmp', readyFile);
    ready(url);
    while (!stopping) {
      if (await stopRequested(directory, process.pid)) break;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return;
  }
  commands = createInterface({ input: process.stdin });
  commands.on('line', (line) => {
    if (line.trim() === 'quit') stop();
    else if (line.trim() === 'redeploy') refresh();
    else log('Commands are redeploy and quit');
  });
  if (values.watch) {
    const watchDirs = [join(root, 'docs/tutorial/templates/desktop'), join(root, 'docs/tutorial/templates/commons')];
    for (const dir of watchDirs) {
      const w = watch(dir, { recursive: true }, (_ev, filename) => {
        if (!filename || filename.startsWith('.') || filename.endsWith('~')) return;
        clearTimeout(watchTimer);
        watchTimer = setTimeout(() => {
          log(`watch: changed ${filename} -> auto-redeploying…`);
          refresh();
        }, 350);
      });
      watchers.push(w);
    }
    log('Watching docs/tutorial/templates/{desktop,commons} for live auto-redeploy.');
  }
  // Serialize publications and coalesce repeated requests while a build runs.
  while (!stopping) {
    if (!redeploy) await new Promise<void>((resolve) => { wake = resolve; });
    wake = null;
    if (stopping) break;
    redeploy = false;
    try {
      const start = Date.now();
      await updateSources();
      const publication = await world.tendril!(['page', 'publish', 'desktop']);
      log(`Published ${publication.publicationId ?? publication.version ?? 'Desktop'} in ${Date.now() - start} ms. Reload the page.`);
      ready(url);
    } catch (error) {
      const err = error as { stderr?: string; message?: string };
      console.error('Redeploy failed. Fix the source and try again.', err.stderr || err.message);
    }
  }
}

try {
  await serve();
} finally {
  stopping = true;
  clearTimeout(watchTimer);
  for (const w of watchers) {
    try { w.close(); } catch {}
  }
  commands?.close();
  try {
    await agent?.stop();
  } finally {
    try {
      await world?.host.dispose();
    } finally {
      await dispatcher.close();
      if (persistent) await rm(join(directory, 'ready.json'), { force: true });
      else await rm(directory, { recursive: true, force: true });
    }
  }
}

// Run this public-package consumer from its own private working directory. The directory is one agent
// workspace: one account-level agent credential, one shared signing key and this one explicitly granted
// page. It adapts the current starter: a complete signed browser page is published BEFORE any browser
// key exists, the owner's first browser creates the page data (browser-first), and the native MCP
// participant is OPTIONAL (`tendril agent run`): an online member admits it from its signed host grant.
// The signed page reads and writes with its own browser identity; no native process is a prerequisite.
import { existsSync } from 'node:fs';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adoptWorkspace, workspaceKey } from '@tendriller/tools/workspace';
import { definition, imports, topics } from './review-domain.ts';
import { createReviewPage, registerAgentThroughMcp, publicReviewConfiguration } from './review-setup.ts';
import * as local from './review-local.ts';
import { initializePageData } from './support/page-data.mjs';
import { prepareHost } from './support/prepare-host.mjs';
import { publishPage } from './support/publish.mjs';
import { noContinuationCompiler } from './support/no-compiler.mjs';

const mode = process.argv[2];
const root = fileURLToPath(new URL('.', import.meta.url));
const modes = ['setup', 'init', 'build', 'publish'] as const;
if (!mode || !modes.includes(mode as (typeof modes)[number])) {
  throw Error('Choose ' + modes.join(', ') + '. Run the optional participant with: tendril agent run');
}

if (mode === 'setup') {
  const [origin, name = 'Review checklist'] = process.argv.slice(3);
  const accessToken = process.env.REVIEW_ACCESS_TOKEN;
  if (!origin || !accessToken) {
    throw Error('Use: REVIEW_ACCESS_TOKEN=<linked account OAuth token with tendrils:create> node review-app.ts setup SERVICE_ORIGIN [NAME]');
  }
  if (!existsSync(join(root, 'tendriller.json'))) {
    const { register_agent } = await workspaceKey(root, { service: origin, handle: 'review-fixture' });
    const result = await registerAgentThroughMcp(origin, accessToken, register_agent);
    const file = join(root, '.tendriller', 'register-agent-result.json');
    await mkdir(join(root, '.tendriller'), { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(result), { mode: 0o600, flag: 'w' });
    try { await adoptWorkspace(root, { service: origin, credential: file }); } finally { await rm(file, { force: true }); }
  }
  await createReviewPage(await local.workspace(), name);
  const context = await local.pageContext();
  await mkdir(context.page.source, { recursive: true });
  const entry = join(context.page.source, 'agent.mjs');
  const agentEntry = existsSync(join(root, 'review-agent.ts')) ? 'review-agent.ts' : 'review-agent.mjs';
  if (!existsSync(entry)) await writeFile(entry, `export { definition, imports, topics, openPage } from '../../${agentEntry}';\n`, { flag: 'wx' });
  console.log(JSON.stringify({ pageUrl: context.page.pageUrl, applicationId: context.page.applicationId }));
  process.exit(0);
}

const context = await local.pageContext();
const print = (value: unknown): void => console.log(JSON.stringify(value));

if (mode === 'init') {
  const prepared = await prepareHost(context, { definition });
  print({ ...prepared, ...await initializePageData(context, { imports, topics, browserFirst: true }) });
  process.exit(0);
}
if (mode === 'build') {
  const { build } = await import(process.env.REVIEW_ESBUILD_MODULE ?? 'esbuild');
  const output = new URL('./page/', import.meta.url);
  await rm(output, { recursive: true, force: true });
  try {
    await mkdir(output);
    await writeFile(new URL('configuration.json', output), JSON.stringify(publicReviewConfiguration(context.page), null, 2) + '\n');
    await copyFile(new URL('./review-index.html', import.meta.url), new URL('index.html', output));
    const common = {
      absWorkingDir: root,
      bundle: true,
      // What the worker loads only on demand stays in files of its own: in one, it is over a published file's limit
      splitting: true,
      outExtension: { '.js': '.mjs' },
      chunkNames: 'chunks/[name]-[hash]',
      minify: true,
      format: 'esm',
      platform: 'browser',
      plugins: [noContinuationCompiler],
      target: 'es2022',
      assetNames: 'assets/[name]-[hash]',
      loader: { '.wasm': 'file' },
    };
    const pageEntry = existsSync(join(root, 'review-page.ts')) ? 'review-page.ts' : 'review-page.mjs';
    const workerEntry = existsSync(join(root, 'review-worker.ts')) ? 'review-worker.ts' : 'review-worker.mjs';
    await build({ ...common, entryPoints: { page: pageEntry, worker: workerEntry }, outdir: fileURLToPath(output) });
  } catch (error) { await rm(output, { recursive: true, force: true }); throw error; }
  console.log('Built the complete page/ graph. Publish it before the owner browser key exists.');
  process.exit(0);
}
if (mode === 'publish') {
  print(await publishPage(context, { root: new URL('./page/', import.meta.url) }));
  process.exit(0);
}

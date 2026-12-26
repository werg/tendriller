#!/usr/bin/env node
// First: refuse an unsupported Node before the preview loads.
import '../../cli/lib/node-version-guard.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import { parseArgs, intFlag } from '../../cli/lib/args.ts';
import { startServer, preview, type PreviewStep } from '../lib/preview.ts';

const usage = 'Usage: tendril-preview <directory> [--bootstrap authored/session.mjs] [--headless] [--steps actions.json] [--out screenshot.png] [--wait-ms N] [--desktop] [--headed] [--playwright-path MODULE]';
async function main(): Promise<void> {
  const { cmd: directory, args, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || directory === 'help') { console.log(usage); return; }
  if (!directory || args.length) throw Error(usage);
  for (const key of Object.keys(flags)) if (!['bootstrap', 'headless', 'steps', 'out', 'wait-ms', 'desktop', 'headed', 'playwright-path'].includes(key)) throw Error(`Unknown option --${key}`);
  const previewFlags = flags as typeof flags & { 'wait-ms'?: string };
  const waitMs = intFlag(previewFlags['wait-ms'], 'wait-ms', 0);
  if (waitMs < 0 || waitMs > 30_000) throw Error('--wait-ms must be between 0 and 30000');
  if (flags.headless) {
    const result = await preview(directory, {
      bootstrap: typeof flags.bootstrap === 'string' ? flags.bootstrap : undefined,
      out: typeof flags.out === 'string' ? flags.out : undefined,
      waitMs,
      desktop: !!flags.desktop,
      headed: !!flags.headed,
      playwrightPath: typeof flags['playwright-path'] === 'string' ? flags['playwright-path'] : undefined,
      steps: typeof flags.steps === 'string' ? JSON.parse(readFileSync(flags.steps, 'utf8')) as PreviewStep[] : [],
    });
    console.log(JSON.stringify(result)); process.exitCode = result.ok ? 0 : 1; return;
  }
  if (flags.steps || flags.out || previewFlags['wait-ms'] || flags.headed || flags.desktop) throw Error('Browser actions and screenshots require --headless');
  const server = await startServer(directory, typeof flags.bootstrap === 'string' ? { bootstrap: flags.bootstrap } : {});
  console.log(JSON.stringify({
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    directory: resolve(directory),
    mode: flags.bootstrap ? 'owned-application-session' : 'authored-files',
  }));
  const stop = () => { void server.stopPreview(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
}
main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(JSON.stringify({ error: { code: 'preview_failed', message } }));
  process.exitCode = 1;
});

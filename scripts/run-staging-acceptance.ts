import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { preflightStaging } from './staging-preflight.ts';

/** The test runner child, as far as this reads it. */
export interface Runner {
  kill(signal: string): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown;
}

export interface SignalTarget {
  on(signal: string, handler: () => void): unknown;
  off(signal: string, handler: () => void): unknown;
}

export interface RunStagingAcceptanceOptions {
  args?: string[];
  preflight?: () => Promise<unknown>;
  spawn?: (command: string, args: string[], options: { stdio: 'inherit' }) => Runner;
  signals?: SignalTarget;
}

/** Qualification consumes current operator readiness; it never changes a service mode. */
export async function runStagingAcceptance({
  args = process.argv.slice(2),
  preflight = preflightStaging,
  spawn: launch = spawn as unknown as (command: string, args: string[], options: { stdio: 'inherit' }) => Runner,
  signals = process,
}: RunStagingAcceptanceOptions = {}): Promise<number> {
  await preflight();
  let child: Runner | undefined;
  const handlers = new Map<string, () => void>(['SIGINT', 'SIGTERM'].map(signal => [signal, () => child?.kill(signal)]));
  for (const [signal, handler] of handlers) signals.on(signal, handler);
  try {
    return await new Promise<number>((resolveRun, reject) => {
      child = launch(process.execPath, [
        'node_modules/@playwright/test/cli.js', 'test',
        '--config', 'test/e2e/public.playwright.config.ts', ...args,
      ], { stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', (code, signal) => resolveRun(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)));
    });
  } finally {
    for (const [signal, handler] of handlers) signals.off(signal, handler);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = await runStagingAcceptance();
}

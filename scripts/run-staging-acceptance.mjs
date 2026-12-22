import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { preflightStaging } from './staging-preflight.mjs';

/**
 * The test runner child, as far as this reads it.
 * @typedef {{ kill(signal: string): unknown, once(event: 'error', listener: (error: Error) => void): unknown,
 *   once(event: 'exit', listener: (code: number | null, signal: string | null) => void): unknown }} Runner
 */
/**
 * Qualification consumes current operator readiness; it never changes a service mode.
 * @param {{ args?: string[], preflight?: () => Promise<unknown>, spawn?: (command: string, args: string[], options: { stdio: 'inherit' }) => Runner,
 *   signals?: { on(signal: string, handler: () => void): unknown, off(signal: string, handler: () => void): unknown } }} [options]
 */
export async function runStagingAcceptance({ args = process.argv.slice(2), preflight = preflightStaging, spawn: launch = /** @type {(command: string, args: string[], options: { stdio: 'inherit' }) => Runner} */ (spawn), signals = process } = {}) {
  await preflight();
  /** @type {Runner | undefined} */
  let child;
  const handlers = new Map(['SIGINT', 'SIGTERM'].map(signal => [signal, () => child?.kill(signal)]));
  for (const [signal, handler] of handlers) signals.on(signal, handler);
  try {
    return await new Promise((resolve, reject) => {
      child = launch(process.execPath, ['node_modules/@playwright/test/cli.js', 'test',
        '--config', 'test/e2e/public.playwright.config.ts', ...args], { stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : signal === 'SIGTERM' ? 143 : 1)));
    });
  } finally {
    for (const [signal, handler] of handlers) signals.off(signal, handler);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  process.exitCode = await runStagingAcceptance();

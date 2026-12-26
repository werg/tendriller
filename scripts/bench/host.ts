// Isolated packed host for the benchmark: the unchanged packed engine under
// Miniflare (scripts/first-app-fixture.ts startPackedHost), with
//  - raised rate limits (repeated page loads would otherwise hit PAGE_RATE), and
//  - a bench front Worker that wraps the first-app WebSocket forwarding Worker
//    and records every request (route, status, time-to-headers, Server-Timing)
//    plus an optional injected latency for --throttle.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { frontWorkerSource, hostControl } from '../harness/front-worker.ts';

/** Front Worker source: request log + optional latency around the first-app proxy (scripts/harness/front-worker.ts). */
export const benchProxyWorker = ({ frames = false, trackSockets = false }: { frames?: boolean; trackSockets?: boolean } = {}): string =>
  frontWorkerSource({ frames, trackSockets });

interface WranglerConfigLike {
  $schema?: string;
  main?: string;
  assets?: Record<string, unknown>;
  d1_databases?: Array<{ migrations_dir?: string; [key: string]: unknown }>;
  ratelimits: Array<{ simple: { limit: number; [key: string]: unknown }; [key: string]: unknown }>;
  [key: string]: unknown;
}

/**
 * Write a copy of server/wrangler.jsonc whose relative paths are absolute and
 * whose rate limits are raised, under `<directory>/bench-root/server/`, and
 * return that root for startPackedHost({ root }).
 */
export async function benchConfigRoot({
  root,
  directory,
  rateLimit = 100_000,
}: {
  root: string;
  directory: string;
  rateLimit?: number;
}): Promise<string> {
  const source = await readFile(join(root, 'server/wrangler.jsonc'), 'utf8');
  const config = JSON.parse(source.replace(/^\s*\/\/.*$/gm, '')) as WranglerConfigLike;
  delete config.$schema;
  config.main = join(root, 'dist/engine/worker.mjs');
  config.assets = { ...config.assets, directory: join(root, 'server/public') };
  for (const database of config.d1_databases ?? []) database.migrations_dir = join(root, 'server/migrations');
  config.ratelimits = config.ratelimits.map((limit) => ({
    ...limit,
    simple: { ...limit.simple, limit: Math.max(limit.simple.limit, rateLimit) },
  }));
  const benchRoot = join(directory, 'bench-root');
  await mkdir(join(benchRoot, 'server'), { recursive: true });
  await writeFile(join(benchRoot, 'server/wrangler.jsonc'), JSON.stringify(config, null, 2));
  return benchRoot;
}

/** Host-side request log and shaping helpers (against the shared front Worker). */
export const hostLog = hostControl;

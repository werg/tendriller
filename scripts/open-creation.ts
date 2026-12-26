#!/usr/bin/env node
// Open page creation on a fresh accounts database, once, after the deploy checks pass.
//
//   node scripts/open-creation.ts --config server/wrangler.<env>.jsonc
//
// A new accounts database starts with creation paused (`service_state.mode`, migration 0001): a
// deliberate safety default, so nothing is created before the deploy is checked. The deploy opens
// it after its checks pass (.github/workflows/service.yml): staging before its acceptance, which
// creates pages and so needs it open, and production after staging's acceptance and MCP
// qualification of the same build. It opens only a fresh database: paused, with no account and no
// recorded service-mode change. A pause anyone made afterwards (the budget webhook, an operator)
// is never undone by a deploy, and a read-only service stays read-only. Opening writes an
// `audit_log` row (actor `deploy`), which also marks the database as no longer fresh.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

interface D1QueryResponse {
  meta?: { changes?: number };
  results?: Array<{ mode: string; accounts: number; changes: number }>;
}

export interface OpenCreationOptions {
  query: (sql: string) => D1QueryResponse[] | Promise<D1QueryResponse[]>;
  readMode: () => Promise<string>;
  log?: (message: string) => void;
  now?: number;
  id?: string;
  sleep?: (ms: number) => Promise<void>;
  readinessPolls?: number;
  readinessDelayMs?: number;
}

/** The conditional open: one batch, so the audit row and the mode change land together. */
export function openCreationSql({ now, id }: { now: number; id: string }): string {
  if (!Number.isSafeInteger(now) || !/^[a-f0-9-]{36}$/.test(id)) throw Error('A time and a UUID are required');
  const fresh = "mode='creation_paused' AND NOT EXISTS (SELECT 1 FROM accounts) AND NOT EXISTS (SELECT 1 FROM audit_log WHERE subject='service')";
  return [
    `INSERT INTO audit_log (id, actor, action, subject, reason, created_at) SELECT '${id}', 'deploy', 'open', 'service', 'fresh accounts database: creation opened after the deploy checks', ${now} FROM service_state WHERE id=1 AND ${fresh}`,
    `UPDATE service_state SET mode='open' WHERE id=1 AND mode='creation_paused' AND NOT EXISTS (SELECT 1 FROM accounts) AND (SELECT COUNT(*) FROM audit_log WHERE subject='service') = 1 AND EXISTS (SELECT 1 FROM audit_log WHERE id='${id}')`,
  ].join(';\n') + ';';
}

export const STATE_SQL = "SELECT mode, (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM audit_log WHERE subject='service') AS changes FROM service_state WHERE id=1";

/**
 * Open creation if the database is fresh. `query(sql)` runs SQL on the accounts database and returns
 * Wrangler's `--json` answer (one result per statement). Returns `{ opened, mode, reason }`.
 */
export async function openCreation({
  query,
  readMode,
  log = console.log,
  now = Date.now(),
  id = crypto.randomUUID(),
  sleep = ms => new Promise(r => setTimeout(r, ms)),
  readinessPolls = 12,
  readinessDelayMs = 5_000,
}: OpenCreationOptions): Promise<{ opened: boolean; mode: string; reason: string }> {
  const answer = await query(openCreationSql({ now, id }));
  const changed = answer.at(-1)?.meta?.changes ?? 0;
  const [state] = (await query(STATE_SQL)).at(-1)?.results ?? [];
  if (!state) throw Error('The accounts database has no service state: were its migrations applied?');
  if (state.mode !== 'open') {
    const reason = state.mode === 'read_only' ? 'the service is read-only; resolve the incident before changing mode'
      : `creation stays paused: the database is not fresh (${state.accounts} accounts, ${state.changes} recorded service-mode changes). Inspect why before reopening (docs/OPERATIONS.md)`;
    log(`::warning::${reason}`);
    return { opened: false, mode: state.mode, reason };
  }
  if (changed !== 1) {
    log('Creation is already open');
    return { opened: false, mode: 'open', reason: 'already open' };
  }
  // The Worker reads the mode from the database each request: readiness says open at once
  for (let poll = 0; ; poll++) {
    const mode = await readMode();
    if (mode === 'open') break;
    if (poll + 1 >= readinessPolls) throw Error(`The database is open, but readiness still reports ${mode}`);
    await sleep(readinessDelayMs);
  }
  log('Opened page creation on the fresh accounts database; readiness reports open');
  return { opened: true, mode: 'open', reason: 'fresh database' };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({ options: { config: { type: 'string' } } });
  if (!values.config) throw Error('Usage: node scripts/open-creation.ts --config server/wrangler.<env>.jsonc');
  const configPath = resolve(values.config);
  const wrangler = createRequire(import.meta.url)('wrangler') as { experimental_readRawConfig(opts: { config: string }): { rawConfig: { vars?: { PUBLIC_BASE?: string } } } };
  const { rawConfig } = wrangler.experimental_readRawConfig({ config: configPath });
  const origin = rawConfig.vars?.PUBLIC_BASE;
  if (!/^https:\/\//.test(origin ?? '')) throw Error(`${values.config} names no HTTPS service origin`);
  const query = (sql: string): D1QueryResponse[] => {
    const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', 'ACCOUNTS', '--remote',
      '--config', configPath, '--json', '--command', sql], { encoding: 'utf8', maxBuffer: 16 << 20 });
    if (result.status !== 0) throw Error(`wrangler d1 execute failed: ${result.stderr || result.stdout}`);
    return JSON.parse(result.stdout) as D1QueryResponse[];
  };
  const readMode = async (): Promise<string> => {
    const response = await fetch(new URL('/api/readiness', origin), { signal: AbortSignal.timeout(15_000), headers: { 'cache-control': 'no-cache' } });
    return response.ok ? ((await response.json()) as { mode: string }).mode : `HTTP ${response.status}`;
  };
  await openCreation({ query, readMode });
}

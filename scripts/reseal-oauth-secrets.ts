#!/usr/bin/env node
/**
 * One-time re-seal of OAuth config secrets that older Workers stored in plaintext in D1: custom-provider
 * client secrets, and webhook HMAC secrets. It uses the Worker's own sealing code
 * (server/src/oauth-outbound/reseal.ts) over the Cloudflare D1 HTTP API. Run it before deploying a
 * Worker that refuses plaintext. Runbook: docs/OPERATIONS.md, "Re-sealing plaintext OAuth config secrets".
 *
 *   node scripts/reseal-oauth-secrets.ts count   --config server/wrangler.production.jsonc
 *   node scripts/reseal-oauth-secrets.ts verify  --config server/wrangler.production.jsonc
 *   node scripts/reseal-oauth-secrets.ts reseal  --config server/wrangler.production.jsonc --key-file PATH --journal PATH [--allow-unchecked-key]
 *   node scripts/reseal-oauth-secrets.ts restore --config server/wrangler.production.jsonc --key-file PATH --journal PATH
 *
 * CLOUDFLARE_API_TOKEN (D1 edit) comes from the environment. The account is the config's
 * vars.CLOUDFLARE_ACCOUNT_ID, or CLOUDFLARE_ACCOUNT_ID.
 *
 * --key-file holds the value of the Worker's sealing key: OAUTH_CONFIG_KEY if the Worker has that
 * secret, otherwise HOST_ATTESTATION_KEY. It must be a private (0600) regular file. One trailing
 * newline is ignored. The key is never taken from argv.
 *
 * --journal is a new file. It records the table and id of each row the run sealed, never a secret.
 * `restore` reads it to put those rows back as they were.
 *
 * count and verify print the plaintext rows per column; verify exits 1 if any remain.
 *
 * reseal first checks the key against a secret the Worker already sealed. When there is none,
 * --allow-unchecked-key is required. reseal can be run again: rows already sealed are skipped,
 * and each write only lands if the row still holds the value that was read.
 */
import { build } from './lib/esbuild.ts';
import { constants } from 'node:fs';
import { appendFile, open, readFile, type FileHandle } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMANDS = {
  count: ['config'],
  verify: ['config'],
  reseal: ['config', 'key-file', 'journal', 'allow-unchecked-key'],
  restore: ['config', 'key-file', 'journal'],
} as const;
type ResealCommand = keyof typeof COMMANDS;
const BOOLEAN = new Set(['allow-unchecked-key']);

export interface ParsedResealArgs {
  command: ResealCommand;
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): ParsedResealArgs {
  const [command, ...rest] = argv;
  if (!command || !(command in COMMANDS)) {
    throw Error(`Usage: reseal-oauth-secrets.ts ${Object.keys(COMMANDS).join('|')} --config PATH [...]`);
  }
  const cmd = command as ResealCommand;
  const allowed: readonly string[] = COMMANDS[cmd];
  const flags: Record<string, string | boolean> = Object.create(null) as Record<string, string | boolean>;
  for (let i = 0; i < rest.length; i++) {
    const raw = rest[i];
    const name = raw?.startsWith('--') ? raw.slice(2) : '';
    if (!allowed.includes(name) || Object.hasOwn(flags, name)) {
      throw Error(`Unknown, misplaced or repeated flag ${raw}`);
    }
    if (BOOLEAN.has(name)) { flags[name] = true; continue; }
    const value = rest[++i];
    if (!value || value.startsWith('--')) throw Error(`Missing value for --${name}`);
    flags[name] = value;
  }
  for (const name of allowed) if (!BOOLEAN.has(name) && !flags[name]) throw Error(`--${name} is required for ${cmd}`);
  return { command: cmd, flags };
}

/** What this script calls of the Worker's re-seal module (server/src/oauth-outbound/reseal.ts, a Worker source file). */
export interface ResealModule {
  checkSealingKey: (db: D1HttpDatabase, keys: { OAUTH_CONFIG_KEY: string }) => Promise<string>;
  countPlaintextSecrets: (db: D1HttpDatabase) => Promise<Record<string, number>>;
  resealPlaintextSecrets: (db: D1HttpDatabase, keys: { OAUTH_CONFIG_KEY: string }, opts: { onSealed: (entry: unknown) => Promise<void> }) => Promise<{ after: Record<string, number>; [key: string]: unknown }>;
  restorePlaintextSecrets: (db: D1HttpDatabase, keys: { OAUTH_CONFIG_KEY: string }, journal: unknown[]) => Promise<unknown>;
}

export interface D1HttpStatement {
  bind: (...values: unknown[]) => D1HttpStatement;
  all: () => Promise<{ results: unknown[] }>;
  run: () => Promise<{ meta: Record<string, unknown> }>;
}

export interface D1HttpDatabase {
  prepare: (sql: string) => D1HttpStatement;
}

/** The Worker's re-seal module, bundled from source so it seals exactly as the Worker does. */
export async function loadReseal(): Promise<ResealModule> {
  const compiled = await build({
    entryPoints: [new URL('../server/src/oauth-outbound/reseal.ts', import.meta.url).pathname],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent',
  });
  const compiledFile = compiled.outputFiles[0];
  if (!compiledFile) throw Error('Could not bundle oauth reseal module');
  return (await import(`data:text/javascript;base64,${Buffer.from(compiledFile.text).toString('base64')}`)) as ResealModule;
}

/** A D1 database over the Cloudflare HTTP API: parameters are bound by D1, never spliced into SQL. */
export function d1HttpDatabase({ accountId, databaseId, token, fetch: fetchFn = globalThis.fetch }: {
  accountId: string;
  databaseId: string;
  token: string;
  fetch?: typeof globalThis.fetch;
}): D1HttpDatabase {
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/query`;
  const query = async (sql: string, params: unknown[]): Promise<{ results?: unknown[]; meta?: Record<string, unknown>; success?: boolean }> => {
    const response = await fetchFn(url, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    });
    const body = (await response.json().catch(() => null)) as {
      success?: boolean;
      errors?: unknown;
      result?: Array<{ success?: boolean; results?: unknown[]; meta?: Record<string, unknown> }>;
    } | null;
    const result = body?.result?.[0];
    if (!response.ok || !body?.success || !result?.success) {
      throw Error(`D1 query failed (${response.status}): ${JSON.stringify(body?.errors ?? body).slice(0, 300)}`);
    }
    return result;
  };
  const statement = (sql: string, params: unknown[] = []): D1HttpStatement => ({
    bind: (...values: unknown[]) => statement(sql, values),
    all: async () => ({ results: (await query(sql, params)).results ?? [] }),
    run: async () => ({ meta: (await query(sql, params)).meta ?? {} }),
  });
  return { prepare: sql => statement(sql) };
}

async function readConfig(path: string): Promise<{ config: { vars?: { CLOUDFLARE_ACCOUNT_ID?: string }; d1_databases?: Array<{ binding?: string; database_id?: string; database_name?: string }> }; database: { binding?: string; database_id: string; database_name?: string } }> {
  const config = JSON.parse((await readFile(path, 'utf8')).replace(/^\s*\/\/.*$/gm, '')) as {
    vars?: { CLOUDFLARE_ACCOUNT_ID?: string };
    d1_databases?: Array<{ binding?: string; database_id?: string; database_name?: string }>;
  };
  const database = config.d1_databases?.find(db => db.binding === 'ACCOUNTS');
  if (!database?.database_id) throw Error(`${path} binds no ACCOUNTS database`);
  return { config, database: { ...database, database_id: database.database_id } };
}

/** The sealing key from a private regular file (never a symlink). */
export async function readKeyFile(path: string): Promise<string> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 65536 || (process.platform !== 'win32' && (stat.mode & 0o077))) throw Error('unsafe');
    const key = (await handle.readFile('utf8')).replace(/\r?\n$/u, '');
    if (!key) throw Error('empty');
    return key;
  } catch {
    throw Error('Cannot read a key from --key-file: use a private (0600) regular file, not a symlink, holding the Worker\'s sealing key');
  } finally {
    await handle?.close();
  }
}

async function readJournal(path: string): Promise<unknown[]> {
  return (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as unknown);
}

export async function main(
  argv: string[],
  { env = process.env, fetch: fetchFn = globalThis.fetch, log = console.log, reseal }: {
    env?: NodeJS.ProcessEnv;
    fetch?: typeof globalThis.fetch;
    log?: (line: string) => void;
    reseal?: ResealModule;
  } = {},
): Promise<number> {
  const { command, flags } = parseArgs(argv);
  const { config, database } = await readConfig(flags.config as string);
  const accountId = config.vars?.CLOUDFLARE_ACCOUNT_ID ?? env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) throw Error('No account: set vars.CLOUDFLARE_ACCOUNT_ID in the config or CLOUDFLARE_ACCOUNT_ID');
  if (!env.CLOUDFLARE_API_TOKEN) throw Error('CLOUDFLARE_API_TOKEN (with D1 edit) is required');
  const db = d1HttpDatabase({ accountId, databaseId: database.database_id, token: env.CLOUDFLARE_API_TOKEN, fetch: fetchFn });
  const lib = reseal ?? await loadReseal();
  const target = `${database.database_name ?? database.database_id}`;

  if (command === 'count' || command === 'verify') {
    const plaintext = await lib.countPlaintextSecrets(db);
    const remaining = Object.values(plaintext).reduce((sum, n) => sum + n, 0);
    log(JSON.stringify({ database: target, plaintext, remaining }));
    return command === 'verify' && remaining > 0 ? 1 : 0;
  }
  // The Worker seals with OAUTH_CONFIG_KEY, else HOST_ATTESTATION_KEY; the file holds whichever it uses
  const keys = { OAUTH_CONFIG_KEY: await readKeyFile(flags['key-file'] as string) };
  if (command === 'restore') {
    const restored = await lib.restorePlaintextSecrets(db, keys, await readJournal(flags.journal as string));
    log(JSON.stringify({ database: target, restored, plaintext: await lib.countPlaintextSecrets(db) }));
    return 0;
  }
  const check = await lib.checkSealingKey(db, keys);
  if (check === 'no-sealed-rows' && !flags['allow-unchecked-key']) {
    throw Error('No sealed secret exists to check the key against; confirm the key is the Worker\'s and pass --allow-unchecked-key');
  }
  const journalPath = flags.journal as string;
  // A new journal only: a second run keeps its own record, and an earlier run's is never overwritten
  await (await open(journalPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)).close();
  const report = await lib.resealPlaintextSecrets(db, keys, {
    onSealed: entry => appendFile(journalPath, `${JSON.stringify(entry)}\n`),
  });
  const remaining = Object.values(report.after).reduce((sum, n) => sum + n, 0);
  log(JSON.stringify({ database: target, key: check, ...report, remaining, journal: resolve(journalPath) }));
  return remaining > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { process.exitCode = await main(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 2; }
}

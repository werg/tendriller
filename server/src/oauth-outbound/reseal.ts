/**
 * One-time re-seal of host OAuth config secrets that older Workers stored in plaintext. A Worker
 * without `OAUTH_CONFIG_KEY` or `HOST_ATTESTATION_KEY` used to store these as given. Two kinds of
 * rows are affected: custom-provider client secrets, and webhook HMAC secrets after `hmac:`.
 * `scripts/reseal-oauth-secrets.mjs` runs this against a D1 database. Each row is sealed with the
 * Worker's key and the same context the Worker reads it with, then written only if it still holds
 * the value that was read. A run can stop at any point and be run again.
 */
import { HOST_SECRET_PREFIX, sealHostConfigSecret, unsealHostConfigSecret, type HostSecretKeys } from './crypto';

interface Statement {
  bind(...values: unknown[]): Statement;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes?: number } }>;
}
/** The part of a D1 database the re-seal uses (a Worker binding, or the D1 HTTP API). */
export interface ResealDatabase { prepare(sql: string): Statement }

interface SealedColumn {
  readonly name: string;
  readonly table: string;
  readonly column: string;
  /** Selects `id`, `value` and whatever `context` needs. */
  readonly select: string;
  /** Prefix kept outside the sealed part (`hmac:` marks an HMAC webhook secret; a bearer secret is a digest). */
  readonly prefix: string;
  /** Rows whose secret is present and not sealed. */
  readonly plaintext: string;
  /** Rows whose secret is sealed. */
  readonly sealed: string;
  context(row: Record<string, unknown>): string;
}

export const SEALED_COLUMNS: readonly SealedColumn[] = Object.freeze([
  {
    name: 'customProviderClientSecrets', table: 'oauth_custom_providers', column: 'client_secret',
    select: 'id, account_id, slug, client_secret AS value', prefix: '',
    plaintext: `client_secret IS NOT NULL AND client_secret <> '' AND substr(client_secret, 1, 7) <> 'enc:v1:'`,
    sealed: `substr(client_secret, 1, 7) = 'enc:v1:'`,
    context: row => `custom-provider:${row.account_id}:${row.slug}`,
  },
  {
    name: 'webhookHmacSecrets', table: 'outbound_connections', column: 'webhook_secret_hash',
    select: 'id, webhook_secret_hash AS value', prefix: 'hmac:',
    plaintext: `substr(webhook_secret_hash, 1, 5) = 'hmac:' AND substr(webhook_secret_hash, 6, 7) <> 'enc:v1:'`,
    sealed: `substr(webhook_secret_hash, 1, 12) = 'hmac:enc:v1:'`,
    context: row => `webhook:${row.id}`,
  },
]);

export type PlaintextCounts = Record<string, number>;
export interface ResealEntry { readonly table: string; readonly id: string }
export interface ResealReport {
  readonly before: PlaintextCounts;
  readonly sealed: PlaintextCounts;
  /** Rows another writer changed between the read and the write (left as that writer stored them). */
  readonly changed: PlaintextCounts;
  readonly after: PlaintextCounts;
}

const PAGE = 100;
const byTable = new Map(SEALED_COLUMNS.map(column => [column.table, column]));
const zero = (): PlaintextCounts => Object.fromEntries(SEALED_COLUMNS.map(column => [column.name, 0]));

/** How many rows of each column still hold a plaintext secret (all zero once the re-seal is done). */
export async function countPlaintextSecrets(db: ResealDatabase): Promise<PlaintextCounts> {
  const counts = zero();
  for (const column of SEALED_COLUMNS) {
    const { results } = await db.prepare(`SELECT COUNT(*) AS n FROM ${column.table} WHERE ${column.plaintext}`).all<{ n: number }>();
    counts[column.name] = Number(results[0]?.n ?? 0);
  }
  return counts;
}

/**
 * Check that `keys` opens a secret the Worker already sealed, so a wrong key is caught before anything is written.
 * Returns `'matches'`, or `'no-sealed-rows'` when there is nothing to check against. Throws on a mismatch.
 */
export async function checkSealingKey(db: ResealDatabase, keys: HostSecretKeys): Promise<'matches' | 'no-sealed-rows'> {
  for (const column of SEALED_COLUMNS) {
    const { results } = await db.prepare(`SELECT ${column.select} FROM ${column.table} WHERE ${column.sealed} LIMIT 1`).all();
    const row = results[0];
    if (!row) continue;
    try { await unsealHostConfigSecret(keys, String(row.value).slice(column.prefix.length), column.context(row)); }
    catch { throw Object.assign(Error(`The key does not open ${column.table} row ${row.id}, which the Worker sealed: it is not the Worker's sealing key.`), { code: 'SEALING_KEY_MISMATCH' }); }
    return 'matches';
  }
  return 'no-sealed-rows';
}

/** Seal every plaintext secret. `onSealed` hears each row before the next one is read (for a rollback journal). */
export async function resealPlaintextSecrets(db: ResealDatabase, keys: HostSecretKeys,
  { onSealed }: { onSealed?(entry: ResealEntry): void | Promise<void> } = {}): Promise<ResealReport> {
  const before = await countPlaintextSecrets(db), sealed = zero(), changed = zero();
  for (const column of SEALED_COLUMNS) {
    const seen = new Set<string>();
    for (;;) {
      const { results } = await db.prepare(`SELECT ${column.select} FROM ${column.table} WHERE ${column.plaintext} ORDER BY id LIMIT ?`)
        .bind(PAGE + seen.size).all();
      const rows = results.filter(row => !seen.has(String(row.id)));
      if (!rows.length) break;
      for (const row of rows) {
        const id = String(row.id), stored = String(row.value), context = column.context(row);
        seen.add(id);
        const secret = stored.slice(column.prefix.length);
        const next = column.prefix + await sealHostConfigSecret(keys, secret, context);
        // Never write a value the Worker could not read back
        if (await unsealHostConfigSecret(keys, next.slice(column.prefix.length), context) !== secret)
          throw Object.assign(Error(`Sealing ${column.table} row ${id} did not round-trip.`), { code: 'RESEAL_ROUND_TRIP_FAILED' });
        const { meta } = await db.prepare(`UPDATE ${column.table} SET ${column.column} = ? WHERE id = ? AND ${column.column} = ?`)
          .bind(next, id, stored).run();
        if (meta.changes === 1) { sealed[column.name] = (sealed[column.name] ?? 0) + 1; await onSealed?.({ table: column.table, id }); }
        else changed[column.name] = (changed[column.name] ?? 0) + 1;
      }
    }
  }
  return { before, sealed, changed, after: await countPlaintextSecrets(db) };
}

/** Undo a re-seal: write the rows a journal names back as the plaintext they held. Returns the rows restored. */
export async function restorePlaintextSecrets(db: ResealDatabase, keys: HostSecretKeys, entries: readonly ResealEntry[]): Promise<number> {
  let restored = 0;
  for (const { table, id } of entries) {
    const column = byTable.get(table);
    if (!column) throw Object.assign(Error(`The journal names an unknown table ${table}.`), { code: 'RESEAL_JOURNAL_INVALID' });
    const { results } = await db.prepare(`SELECT ${column.select} FROM ${column.table} WHERE id = ? AND ${column.sealed}`).bind(id).all();
    const row = results[0];
    if (!row) continue;
    const stored = String(row.value);
    const plain = column.prefix + await unsealHostConfigSecret(keys, stored.slice(column.prefix.length), column.context(row));
    const { meta } = await db.prepare(`UPDATE ${column.table} SET ${column.column} = ? WHERE id = ? AND ${column.column} = ?`)
      .bind(plain, id, stored).run();
    restored += meta.changes === 1 ? 1 : 0;
  }
  return restored;
}

export { HOST_SECRET_PREFIX, unsealHostConfigSecret };

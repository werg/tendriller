// What a self-hosted machine needs in front of the same Worker that Cloudflare runs. Standalone
// workerd serves plain HTTP behind a reverse proxy and applies no account migrations; `tendril host`
// (tools/cli/lib/host.mjs) runs it with the packaged engine's `self-host.mjs`, built from this file.
import type { Env } from './env';
import { testAccess } from './accounts/test-access';
import { errorResponse } from './http';
import { TENDRIL_ID_RE } from './ids';
import { parsePageHostLabel, publicBase } from './urls';

export interface AccountMigration { readonly name: string; readonly statements: readonly string[] }

/** Recorded in the journal beside the migrations: this host was opened to its accounts, without service-wide caps. */
const OPENED = 'self-host: open';

/**
 * Bring the accounts database up to this release. It keeps the journal Wrangler keeps on Cloudflare
 * (`d1_migrations`), and each migration commits together with its journal entry: one that fails
 * leaves the database at the migration before it, and the next start continues from there.
 */
export async function migrateAccounts(db: D1Database, migrations: readonly AccountMigration[]): Promise<string[]> {
  await db.prepare(`CREATE TABLE IF NOT EXISTS d1_migrations(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`).run();
  const journal = await db.prepare('SELECT name FROM d1_migrations').all<{ name: string }>();
  const known = new Set(journal.results.map(row => row.name)), applied: string[] = [];
  const open: AccountMigration = { name: OPENED, statements: [
    "UPDATE service_state SET mode='open', account_page_cap=NULL, account_resident_cap=NULL, account_storage_cap=NULL WHERE id=1"] };
  for (const { name, statements } of [...migrations, open]) {
    if (known.has(name)) continue;
    try {
      await db.batch([...statements.map(statement => db.prepare(statement)), db.prepare('INSERT INTO d1_migrations(name) VALUES(?)').bind(name)]);
    } catch (cause) { throw new Error(`Account migration ${name} failed, and nothing of it was applied: ${cause instanceof Error ? cause.message : cause}`, { cause }); }
    applied.push(name);
  }
  return applied;
}

/** The synthetic owner that `TEST_ACCESS_JSON` signs in on a local host (scripts/dev-host.mjs); nothing without it. */
async function testOwner(env: Env): Promise<void> {
  const access = testAccess(env), email = env.LOCAL_OWNER_EMAIL;
  if (!access || !email) return;
  const now = Date.now(), db = env.ACCOUNTS;
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO accounts(id,created_at,email) VALUES(?,?,?)').bind(access.accountId, now, email),
    db.prepare('INSERT OR IGNORE INTO identities(provider,subject,account_id,login,email,created_at) VALUES(?,?,?,?,?,?)')
      .bind('test', access.accountId, access.accountId, 'local-owner', email, now),
    db.prepare('INSERT OR IGNORE INTO identity_emails(provider,subject,email) VALUES(?,?,?)').bind('test', access.accountId, email),
  ]);
}

/** Whether this host serves `hostname`: the service, an existing page, or an active custom domain. */
export async function servesHostname(env: Env, hostname: string): Promise<boolean> {
  const host = hostname.toLowerCase();
  if (!/^[a-z0-9.-]{1,253}$/.test(host)) return false;
  if (host === new URL(publicBase(env)).hostname) return true;
  const label = parsePageHostLabel(new URL(`https://${host}/`), env);
  const found = label === null
    ? env.ACCOUNTS.prepare("SELECT 1 AS found FROM custom_domains WHERE hostname=? AND status='active'").bind(host)
    : TENDRIL_ID_RE.test(label)
      ? env.ACCOUNTS.prepare('SELECT 1 AS found FROM tendrils WHERE id=?').bind(label)
      : env.ACCOUNTS.prepare('SELECT 1 AS found FROM page_subdomains WHERE subdomain=?').bind(label);
  return await found.first() !== null;
}

/**
 * Carry a live connection over a socket of this Worker's own. Standalone workerd does not finish the
 * close that a hibernating Durable Object starts (https://github.com/cloudflare/workerd/issues/8185):
 * the client waits in CLOSING until it gives up by itself, so a replaced or revoked agent noticed ten seconds late.
 */
function relaySocket(response: Response): Response {
  const inner = response.webSocket;
  if (!inner) return response;
  const { 0: client, 1: outer } = new WebSocketPair();
  inner.binaryType = outer.binaryType = 'arraybuffer';
  for (const [from, to] of [[inner, outer], [outer, inner]] as const) {
    from.addEventListener('message', event => { try { to.send(event.data); } catch { /* the other side closed meanwhile */ } });
    from.addEventListener('close', event => {
      try {
        // 1005 and 1006 only report what happened; they cannot be sent
        if (event.code === 1005) to.close();
        else if (event.code === 1006) to.close(1011, 'Connection lost');
        else to.close(event.code, event.reason);
      } catch { /* closed already */ }
    });
    from.addEventListener('error', () => { try { to.close(1011, 'Connection lost'); } catch { /* closed already */ } });
  }
  // Each side's close waits for the other's, so neither end believes in a connection that is gone
  inner.accept({ allowHalfOpen: true });
  outer.accept({ allowHalfOpen: true });
  return new Response(null, { status: 101, headers: response.headers, webSocket: client });
}

const CLIENT_ADDRESS = 'CF-Connecting-IP';

export function selfHost(worker: Required<Pick<ExportedHandler<Env>, 'fetch' | 'scheduled'>>, migrations: readonly AccountMigration[]): ExportedHandler<Env> {
  let ready: Promise<unknown> | null = null;
  const prepared = (env: Env) => ready ??= migrateAccounts(env.ACCOUNTS, migrations).then(async applied => {
    if (applied.length) console.log(`Accounts database: applied ${applied.join(', ')}`);
    await testOwner(env);
  }).catch(error => { ready = null; throw error; });
  return {
    async fetch(request, env, context) {
      try { await prepared(env); }
      catch (error) {
        console.error(error);
        return errorResponse(503, 'storage_upgrade_failed', 'This host could not upgrade its accounts database. Its log says why.');
      }
      const url = new URL(request.url);
      // The proxy sets the client's address on every request it forwards. Only a process on this
      // machine reaches the listener without one: the proxy itself, asking whether to get a certificate.
      const client = request.headers.get(CLIENT_ADDRESS);
      if (url.pathname === '/_tendril/self-host/certificate') {
        const served = client === null && await servesHostname(env, url.searchParams.get('domain') ?? '');
        return new Response(null, { status: served ? 200 : 404 });
      }
      // The proxy ends TLS, so the request arrives as http; every origin check needs the scheme people use
      url.protocol = new URL(publicBase(env)).protocol;
      const forwarded = new Request(url, request);
      if (client === null) forwarded.headers.set(CLIENT_ADDRESS, '127.0.0.1');
      return relaySocket(await worker.fetch(forwarded as Parameters<typeof worker.fetch>[0], env, context));
    },
    async scheduled(controller, env, context) {
      await prepared(env);
      await worker.scheduled(controller, env, context);
    },
  };
}

import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { inDO } from './helpers';
import { ownedPageSummaries, pageSummary, persistPageSummary } from '../src/page-summary-cache';

const indexRow = (id: string) =>
  env.ACCOUNTS.prepare('SELECT open_readers, open_writers FROM tendrils WHERE id = ?').bind(id)
    .first<{ open_readers: number; open_writers: number }>();

async function seed(id: string, owner: string, indexOpenReaders: 0 | 1, objectOpenReaders: boolean, objectOpenWriters = false) {
  await env.ACCOUNTS.prepare('INSERT OR IGNORE INTO accounts (id, created_at) VALUES (?, ?)').bind(owner, Date.now()).run();
  await env.ACCOUNTS.prepare('INSERT INTO tendrils (id, owner_account, created_at, open_readers) VALUES (?, ?, ?, ?)')
    .bind(id, owner, Date.now(), indexOpenReaders).run();
  return inDO(id, async t => {
    t.db.set('id', id);
    t.db.set('owner_account', owner);
    t.db.set('open_readers', objectOpenReaders);
    t.db.set('open_writers', objectOpenWriters);
    t.db.set('application', { id: 'a'.repeat(64) });
    t.db.run("INSERT INTO links (id, key, key_hash, role, label, created_at, expires_at) VALUES ('l_main', 'fixture', 'fixture', 'owner', 'main', ?, NULL)", t.now());
    const summary = await pageSummary(t, true);
    await persistPageSummary(env, id, owner, summary);
    return summary;
  });
}

describe('page summary visibility', () => {
  it('reports a public page as public-read on Home', async () => {
    const summary = await seed('sumvispubaaa', 'acct_sumvis_pub', 1, true);
    expect(summary.visibility).toBe('public-read');
    expect((await indexRow('sumvispubaaa'))?.open_readers).toBe(1);
    const home = await ownedPageSummaries(env, 'acct_sumvis_pub', ['sumvispubaaa']);
    expect(home.get('sumvispubaaa')).toMatchObject({ open_readers: true, visibility: 'public-read' });
  });

  it('never reopens public reads from a stale object copy after the log made the page private', async () => {
    // The stateless Worker committed the authority change (D1 open_readers = 0); the page's object
    // still holds open_readers = true until it next mirrors the log's open roles.
    const summary = await seed('sumvisprvaaa', 'acct_sumvis_prv', 0, true);
    expect(summary.visibility).toBe('public-read');
    expect((await indexRow('sumvisprvaaa'))?.open_readers).toBe(0);
    const home = await ownedPageSummaries(env, 'acct_sumvis_prv', ['sumvisprvaaa']);
    expect(home.get('sumvisprvaaa')).toMatchObject({ open_readers: false, visibility: 'private' });
  });

  it('keeps a link-gated room marked closed in the index, which holds its public reads shut', async () => {
    await seed('sumvisclsaaa', 'acct_sumvis_cls', 0, false);
    await inDO('sumvisclsaaa', async t => {
      t.db.set('room_visibility', 'closed');
      await persistPageSummary(env, 'sumvisclsaaa', 'acct_sumvis_cls', await pageSummary(t, true));
    });
    const row = await env.ACCOUNTS.prepare("SELECT json_extract(summary_json, '$.room_visibility') AS room FROM tendrils WHERE id = ?")
      .bind('sumvisclsaaa').first<{ room: string | null }>();
    expect(row?.room).toBe('closed');
  });

  it('does not show a page as open to write from a stale object copy after the log closed it', async () => {
    await seed('sumviswrtaaa', 'acct_sumvis_wrt', 1, true, true);
    expect(await indexRow('sumviswrtaaa')).toEqual({ open_readers: 1, open_writers: 0 });
    const home = await ownedPageSummaries(env, 'acct_sumvis_wrt', ['sumviswrtaaa']);
    expect(home.get('sumviswrtaaa')).toMatchObject({ open_writers: false, visibility: 'public-read' });
  });
});

import { expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { inDO } from './helpers';
import { restoreBackup, saveBackup } from '../src/release-backup';

const listed = async (prefix: string) => (await env.FILES.list({ prefix })).objects.map(o => o.key.slice(prefix.length)).sort();

it('a release backup rewrites only the pages a new node lands in, and deletes the pages it no longer names', async () => {
  const id = 'team-releases/backup-gc-probe';
  const { prefix, first, second } = await inDO(id, async (t) => {
    const prefix = 'release-backups/v1/' + t.ctx.id.toString() + '/';
    t.db.set('releases:state', { enabled: true, revision: 1, next: 1 });
    for (let i = 0; i < 600; i++) t.db.run('INSERT INTO log_store(k,v) VALUES(?,?)', `lp/x/cas/${(i * 7919).toString(16).padStart(8, '0')}`, new Uint8Array([i & 255]).buffer);
    await saveBackup(t);
    const first = t.db.get<string[]>('backup-pages', []);
    t.db.run('INSERT INTO log_store(k,v) VALUES(?,?)', 'lp/x/cas/00000001', new Uint8Array([7]).buffer);
    await saveBackup(t);
    const second = t.db.get<string[]>('backup-pages', []);
    return { prefix, first, second };
  });
  // One insert near the start changes one page; every later page is the same object
  expect(first.length).toBeGreaterThan(3);
  expect(second.filter(name => !first.includes(name))).toHaveLength(1);
  // R2 holds the manifest and exactly the pages it names
  expect(await listed(prefix)).toEqual([...new Set([...second, 'manifest'])].sort());
});

it('a restore records the restored pages, so the next save drops the old generation', async () => {
  const id = 'team-releases/backup-restore-probe';
  const left = await inDO(id, async (t) => {
    const prefix = 'release-backups/v1/' + t.ctx.id.toString() + '/';
    t.db.set('releases:state', { enabled: true, revision: 1, next: 1 });
    for (let i = 0; i < 200; i++) t.db.run('INSERT INTO log_store(k,v) VALUES(?,?)', `lp/y/cas/${i.toString(16).padStart(8, '0')}`, new Uint8Array([i & 255]).buffer);
    await saveBackup(t);
    t.db.del('backup-pages');
    t.db.set('releases:active', false);
    await restoreBackup(t);
    expect(t.db.get<string[]>('backup-pages', []).length).toBeGreaterThan(0);
    t.db.run('DELETE FROM log_store WHERE k < ?', 'lp/y/cas/00000080');
    await saveBackup(t);
    return { prefix, pages: t.db.get<string[]>('backup-pages', []) };
  });
  expect(await listed(left.prefix)).toEqual([...new Set([...left.pages, 'manifest'])].sort());
});

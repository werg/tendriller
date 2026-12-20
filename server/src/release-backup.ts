// The manifest is committed last. An interrupted copy leaves the previous
// generation readable. Only an empty team authority can be restored.
import type { Tendril } from './tendril';
import { serviceIdentityForPage } from './notary-log';
import { sha256Hex } from './ids';
import type { State } from '../../contract/release-plan.mjs';

type Row = { k: string; v: string };
const encoder = new TextEncoder();
const prefix = (t: Tendril) => 'release-backups/v1/' + t.ctx.id.toString() + '/';
export const hasBackup = async (t: Tendril) => !!(await t.env.FILES.head(prefix(t) + 'manifest'));
async function storage(t: Tendril) {
  const namespace = prefix(t);
  const seed = serviceIdentityForPage(t.env, namespace).signingSeed;
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(seed), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return {
    async put(name: string, data: string) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(name) },
        key,
        encoder.encode(data)
      );
      const sealed = new Uint8Array(12 + ciphertext.byteLength);
      sealed.set(iv);
      sealed.set(new Uint8Array(ciphertext), 12);
      await t.env.FILES.put(namespace + name, sealed);
    },
    async get(name: string) {
      const file = await t.env.FILES.get(namespace + name);
      if (!file) throw Error('Incomplete release backup');
      const sealed = new Uint8Array(await file.arrayBuffer());
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: sealed.slice(0, 12), additionalData: encoder.encode(name) },
        key,
        sealed.slice(12)
      );
      return new TextDecoder().decode(plain);
    },
  };
}

/** Rows per page on average (a page ends after a key whose hash has these low bits clear), and at most. */
const PAGE_MASK = 63;
const PAGE_MAX = 256;
/** FNV-1a of a key: page boundaries follow the keys, so one new node changes one page, not every later one. */
function endsPage(key: string): boolean {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 0x01000193);
  return ((h >>> 0) & PAGE_MASK) === 0;
}

export async function saveBackup(t: Tendril) {
  const store = await storage(t);
  const meta = t.db.all<Row>("SELECT k,v FROM meta WHERE k LIKE 'releases:%'");
  const pages: string[] = [];
  const previous = new Set(t.db.get<string[]>('backup-pages', []));
  let page: { k: string; v: string }[] = [];
  const flush = async () => {
    if (!page.length) return;
    const data = JSON.stringify(page);
    page = [];
    const name = await sha256Hex(data);
    if (!previous.has(name) && !pages.includes(name)) await store.put(name, data);
    pages.push(name);
  };
  let after = '';
  for (;;) {
    const rows = t.db.all<{ k: string; v: ArrayBuffer }>(
      'SELECT k,v FROM log_store WHERE k>? ORDER BY k LIMIT 256',
      after
    );
    if (!rows.length) break;
    for (const { k, v } of rows) {
      const bytes = new Uint8Array(v);
      let raw = '';
      for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
      page.push({ k, v: btoa(raw) });
      if (endsPage(k) || page.length >= PAGE_MAX) await flush();
    }
    after = rows.at(-1)!.k;
  }
  await flush();
  await store.put('manifest', JSON.stringify({ meta, pages }));
  t.db.set('backup-pages', pages);
  t.db.del('backup-needed');
  // The new manifest is committed: pages only the previous generation named are garbage
  const kept = new Set(pages);
  const dropped = [...previous].filter(name => !kept.has(name)).map(name => prefix(t) + name);
  for (let i = 0; i < dropped.length; i += 1000) await t.env.FILES.delete(dropped.slice(i, i + 1000));
}

export async function restoreBackup(t: Tendril) {
  if (t.db.get('releases:active', false)) throw Error('Authority already active');
  const store = await storage(t);
  const { meta, pages } = JSON.parse(await store.get('manifest')) as { meta: Row[]; pages: string[] };
  const state = JSON.parse(meta.find((r) => r.k === 'releases:state')!.v) as State;
  state.enabled = false;
  state.revision++;
  state.next++;
  t.db.run('DELETE FROM log_store');
  for (const name of pages) {
    const data = await store.get(name);
    if ((await sha256Hex(data)) !== name) throw Error('Release backup mismatch');
    t.transaction(() => {
      for (const { k, v } of JSON.parse(data) as Row[])
        t.db.run('INSERT INTO log_store(k,v) VALUES(?,?)', k, Uint8Array.from(atob(v), (c) => c.charCodeAt(0)).buffer);
    });
  }
  t.transaction(() => {
    for (const { k, v } of meta) t.db.set(k, JSON.parse(v));
    t.db.set('releases:state', state);
    t.db.set('backup-pages', pages);
    t.db.set('backup-needed', true);
  });
}

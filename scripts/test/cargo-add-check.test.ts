// `cargo add` says exactly what it checked of a crate: its SHA-256 against the index's checksum, a
// store entry keyed by that checksum, or nothing when the index names none (pkg-registry.mjs).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import type { FetchPackage, InstallOs, PkgStore } from '../../docs/tutorial/shared/helpers/pkg-registry.ts';
import { fake } from './helpers/fake.ts';

type TarEntry = readonly [name: string, content: string];

interface CrateDep {
  name: string;
  kind: string;
  optional: boolean;
  target: string | null;
}

const tar = (entries: readonly TarEntry[]): Buffer => {
  const blocks: Buffer[] = [];
  for (const [name, content] of entries) {
    const data = Buffer.from(content, 'utf8');
    const header = Buffer.alloc(512);
    header.write(name, 0, 'utf8');
    header.write('0000644\0', 100, 'utf8');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'utf8');
    header[156] = 48;
    header.write('ustar\0', 257, 'utf8');
    header.write('00', 263, 'utf8');
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
};

const sha = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const crate = tar([['demo-1.2.3/src/lib.rs', 'pub fn hi() -> u32 { 1 }\n']]);
const dep = tar([['dep-0.1.0/src/lib.rs', 'pub fn v() -> u32 { 7 }\n']]);
const plain = (text: string): string => text.replace(/\x1b\[[0-9;]*m/gu, '');

// A partial package store: an install looks up and links only
const storeOf = (standIn: unknown): PkgStore => standIn as PkgStore;

/** A registry whose index names `demo` (and its dependency `dep`) with the given checksums; `.crate` downloads are counted. */
function registry({ demo = sha(crate), dep: depSum = sha(dep) }: { demo?: string | null; dep?: string | null } = {}) {
  const downloads: string[] = [];
  const line = (name: string, vers: string, cksum: string | null, deps: readonly CrateDep[]): string =>
    JSON.stringify({ name, vers, ...(cksum ? { cksum } : {}), yanked: false, deps });
  const fetchImpl = async (url: string | URL) => {
    const s = String(url);
    if (s.endsWith('/de/mo/demo')) return { ok: true, text: async () => line('demo', '1.2.3', demo, [{ name: 'dep', kind: 'normal', optional: false, target: null }]) };
    if (s.endsWith('/3/d/dep')) return { ok: true, text: async () => line('dep', '0.1.0', depSum, []) };
    if (s.endsWith('.crate')) { downloads.push(s); return { ok: true, arrayBuffer: async () => new Uint8Array(s.includes('demo-') ? crate : dep).buffer }; }
    return { ok: false, status: 404 };
  };
  const vfs = new Map<string, string | Uint8Array>();
  const os = {
    file: (path: string) => ({
      readText: async () => vfs.get(path) ?? null,
      readSnapshot: async () => ({ text: vfs.get(path) ?? null, expectedVersion: vfs.has(path) ? 1 : 0, onConflict: 'reject' as const }),
    }),
    writeFiles: async (writes: readonly { path: string; text?: string; bytes?: Uint8Array }[]) => {
      for (const w of writes) vfs.set(w.path, w.text ?? w.bytes ?? '');
      return {};
    },
  };
  // Partial: an install reads and writes files only as above
  return {
    fetchImpl: fake<FetchPackage>(fetchImpl as unknown as Parameters<typeof fake<FetchPackage>>[0]),
    os: fake<InstallOs>(os as unknown as Parameters<typeof fake<InstallOs>>[0]),
    downloads,
  };
}

test('cargo add says what it checked: the index checksum it compared, the store entry it linked, or that the index had none', async () => {
  const { installCargoCrate, cargoAddLines } = await import('../../docs/tutorial/shared/helpers/pkg-registry.ts');
  const text = (info: Parameters<typeof cargoAddLines>[0]): string => plain(cargoAddLines(info)[0]);

  // Downloaded, and its SHA-256 equals the index's: verified against the index
  const fetched = registry();
  const downloaded = await installCargoCrate(fetched.os, 'demo', { fetchImpl: fetched.fetchImpl });
  assert.equal(downloaded.verification, 'index', 'a download compared with the index checksum is verified against the index');
  assert.deepEqual(downloaded.transitiveVerification, ['index'], 'a dependency is named by how it was known');
  assert.equal(text(downloaded), `+ demo@1.2.3 (+1 deps) (SHA-256 ${sha(crate).slice(0, 12)} verified against the index; deps: 1 verified against the index -> /mnt/shared/vendor/demo-1.2.3)`);

  // Linked from the local store: nothing was downloaded now, so it is not "verified" against the index now
  const linked = registry();
  const pkgStore = storeOf({ lookup: async () => ({ fileCount: 1, totalBytes: 24 }), linkToTarget: async () => ({ linked: true }) });
  const fromStore = await installCargoCrate(linked.os, 'demo', { fetchImpl: linked.fetchImpl, pkgStore });
  assert.equal(fromStore.verification, 'store', 'a store hit is not verified against the index now');
  assert.deepEqual(linked.downloads, [], 'a store hit downloads nothing');
  const stored = text(fromStore);
  assert.match(stored, /from the local store \(checked when first fetched\)/u, 'a store hit says it came from the store');
  assert.doesNotMatch(stored, /verified against the index/u, 'a store hit says it came from the store, not that the index verified it');

  // The index names no checksum: nothing was compared, so it is not verified (downloaded or linked)
  const bare = registry({ demo: null, dep: null });
  const unchecked = await installCargoCrate(bare.os, 'demo', { fetchImpl: bare.fetchImpl });
  assert.equal(unchecked.verification, 'none', 'an index with no checksum verifies nothing');
  const none = text(unchecked);
  assert.match(none, /\(index has no checksum: not verified/u, 'a crate with no index checksum says it is not verified');
  assert.match(none, /deps: 1 not verified: the index has no checksum -> /u, 'a dependency with no index checksum says it is not verified');
  assert.doesNotMatch(none.replace(/not verified/gu, ''), /verified/u, 'an unverified crate is never called verified');
  const loose = registry({ demo: null, dep: null });
  const looseStore = await installCargoCrate(loose.os, 'demo', { fetchImpl: loose.fetchImpl, pkgStore });
  assert.equal(looseStore.verification, 'none', 'a store entry found without a checksum to key it by was compared with nothing');

  // A mixed result names each: the crate from the index, its dependency from the store
  const mixed = registry();
  const depOnly = storeOf({ lookup: async (_eco: string, name: string) => (name === 'dep' ? { fileCount: 1, totalBytes: 24 } : null), linkToTarget: async () => ({ linked: true }) });
  const both = await installCargoCrate(mixed.os, 'demo', { fetchImpl: mixed.fetchImpl, pkgStore: depOnly });
  assert.deepEqual([both.verification, both.transitiveVerification], ['index', ['store']], 'each crate is named by its own check');
  assert.match(text(both), /verified against the index; deps: 1 from the local store \(checked when first fetched\)/u, 'the line names the dependency from the store');
});

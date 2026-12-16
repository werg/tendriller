// Local Miniflare fixtures only. Cache immutable public image packs and their
// complete indexes. Never copy a bucket, reference, page, account or host key.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const digest = data => createHash('sha256').update(data).digest('hex');
const hex = /^[a-f0-9]{64}$/u;

export async function imageCache(host, root) {
  const url = new URL(host.service);
  if (url.hostname !== 'service.localhost') throw Error('Expected local Desktop fixture');
  const response = await fetch(new URL('/_tendril/shared/roots',url));
  if (!response.ok) throw Error('Image list unavailable');
  const {images} = await response.json();
  const bucket = await host.host.getR2Bucket('FILES','first-app-packed-host');
  return publicImages(bucket,join(root,'.cache/desktop-images-v3'),images);
}

export function publicImages(bucket, dir, images) {
  if (!images.length || images.some(id => !hex.test(id))) throw Error('Invalid public image list');
  const get = async key => Buffer.from(await (await bucket.get(key)).arrayBuffer());
  const store = async (name,data) => {
    const target = join(dir,name), tmp = target + '.' + randomUUID();
    await writeFile(tmp,data);
    await rename(tmp,target);
  };
  // An index can point into a pack originally uploaded for a different root.
  const packs = index => {
    const ids = new Set(index.entries.map(entry => entry[1]));
    if (!ids.size || [...ids].some(id => !hex.test(id))) throw Error('Invalid pack index');
    return ids;
  };
  const manifest = root => 'image-'+root+'.json';
  const restored = new Set();
  return {
    async save() {
      await mkdir(dir,{recursive:true});
      const known = new Map();
      for (const root of images) {
        if (restored.has(root)) continue;
        const record = JSON.parse(await get('shared/roots/v3/'+root));
        if (record.root !== root || record.state !== 'complete') continue;
        const index = JSON.parse(await get('shared/index/v3/'+root));
        const hashes = {};
        for (const id of packs(index)) {
          if (!known.has(id)) {
            const data = await get('shared/packs/v3/'+id);
            await store('pack-'+id,data);
            known.set(id,digest(data));
          }
          hashes[id] = known.get(id);
        }
        const payload = JSON.stringify({record,index,hashes});
        await store(manifest(root),digest(payload)+'\n'+payload);
      }
    },
    async restore() {
      restored.clear();
      const loaded = new Map();
      const load = async (id,hash) => {
        const data = await readFile(join(dir,'pack-'+id));
        if (digest(data) !== hash) throw Error('Damaged pack');
        await bucket.put('shared/packs/v3/'+id,data);
      };
      // Bound the bytes in flight while overlapping file reads and R2 calls.
      const pending = images.values();
      const worker = async () => {
        for (const root of pending) {
          try {
            const saved = await readFile(join(dir,manifest(root)),'utf8');
            const payload = saved.slice(65);
            if (digest(payload) !== saved.slice(0,64)) continue;
            const {record,index,hashes} = JSON.parse(payload);
            if (record.root !== root || record.state !== 'complete') continue;
            for (const id of packs(index)) {
              if (!loaded.has(id)) loaded.set(id,{hash:hashes[id], ready:load(id,hashes[id])});
              const pack = loaded.get(id);
              if (pack.hash !== hashes[id]) throw Error('Conflicting pack digests');
              await pack.ready;
            }
            // Publish readiness last. The ordinary fill still checks every root.
            await bucket.put('shared/index/v3/'+root,Buffer.from(JSON.stringify(index)));
            await bucket.put('shared/roots/v3/'+root,Buffer.from(JSON.stringify(record)));
            restored.add(root);
          } catch { /* Missing or incomplete cache. Use the normal host fill. */ }
        }
      };
      await Promise.all(Array.from({length:6},worker));
      return restored.size;
    },
  };
}

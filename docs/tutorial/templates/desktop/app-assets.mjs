import { fingerprint } from './app-saves.mjs';
import { catalog } from './gui-catalog.mjs';
import { downloadProgress } from './download-progress.mjs';

const loading = new Map();
export const builtinIsReady = id => loading.get(id)?.done === true;
async function asset(name, progress = () => {}) {
  const response = await fetch(new URL(name + '.json', import.meta.url));
  if (!response.ok) throw Error('Missing published asset ' + name);
  if (!response.body) return response.json();
  const total = Number(response.headers.get('content-length'));
  let received = 0;
  const stream = response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      received += chunk.length;
      progress(received,total);
      controller.enqueue(chunk);
    },
  }));
  return new Response(stream).json();
}
// `report(text, progress)`: progress is download-progress.mjs's reading (bytes so far, and of how
// many once every part's size is known)
export async function unpackAsset(name, parts, report = () => {}) {
  const tally = downloadProgress({ files: parts + 1 });
  const fetchPart = part => asset(part, (received, total) => {
    const progress = tally.update(part, received, total);
    report(progress.text, progress);
  });
  const pack = await fetchPart(name);
  if (pack.parts !== parts) throw Error('Application manifest mismatch.');
  const data = parts
    ? (await Promise.all(Array.from({ length: parts }, (_, i) => fetchPart(name + '-' + i)))).join('')
    : pack.data;
  report('Unpacking…');
  const gzip = Uint8Array.fromBase64
    ? Uint8Array.fromBase64(data)
    : Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const stream = new Blob([gzip]).stream().pipeThrough(new DecompressionStream('gzip'));
  const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  report('Checking the build…');
  if ((await fingerprint(bytes)) !== pack.digest) throw Error('The bundled app failed its integrity check.');
  return { bytes, digest: pack.digest };
}
async function load(spec,report) {
  const { id, parts } = spec;
  if (spec.runtime === 'fixed') {
    // Defer fetching the actual assets until a reader explicitly joins.
    const [{ digest }, { digest: engine }] = await Promise.all([asset(id), asset(spec.engine)]);
    const build = await fingerprint(new TextEncoder().encode(JSON.stringify([spec, digest, engine])));
    return { ...spec, build, digest, engineDigest: engine };
  }
  const { bytes, digest } = await unpackAsset(id, parts,report);
  // A commutation profile measured for this exact build, if the catalog names
  // one. rebasePlan ignores a profile whose build differs.
  const profile = spec.profile ? await asset(spec.profile).catch(() => null) : null;
  return { ...spec, build: digest, document: new TextDecoder().decode(bytes), profile };
}
export async function builtin(id = 'fifteen', report = () => {}) {
  const spec = catalog.find((app) => app.id === id);
  if (!spec) throw Error('This build does not include that application.');
  let job = loading.get(id);
  if (!job) {
    // Reuse a verified document when the shared window mounts and on reopen.
    // Keep at most three completed documents, irrespective of active downloads.
    const listeners = new Set();
    job = {listeners};
    loading.set(id,job);
    job.promise = load(spec, text => { for (const listener of listeners) listener(text); })
      .then(app => {
        job.done = true;
        performance.mark('desktop.app-cached', {detail: {id}});
        const ready = [...loading].filter(([,v])=>v.done);
        if (ready.length > 3) loading.delete(ready[0][0]);
        return app;
      }, error => { loading.delete(id); throw error; });
  }
  job.listeners.add(report);
  try { return await job.promise; }
  finally { job.listeners.delete(report); }
}

// A link explicitly requests one app. Overlap its static data with opening
// the replica. Permissions, the shared window and seats still wait for it.
export async function warmLinkedApp(link) {
  if (link?.kind !== 'app') return;
  const spec = catalog.find(item => item.id === link.id);
  if (!spec) return;
  if (spec.runtime === 'fixed') await Promise.all([builtin(spec.id), simulationData(spec)]);
  else await builtin(spec.id);
}

// Keep only the most recent simulation payload across window mounts and
// recordings. Each window must match its own manifest before using it.
let recent;
export async function simulationData(app, report = () => {}) {
  let job = recent;
  if (!job || job.id !== app.id || job.parts !== app.parts) {
    job = {id:app.id, parts:app.parts, listeners:new Set()};
    recent = job;
    job.promise = unpackAsset(app.id, app.parts, text => {
      for (const listener of job.listeners) listener(text);
    }).catch(error => {
      if (recent === job) recent = null;
      throw error;
    });
  }
  job.listeners.add(report);
  try {
    const data = await job.promise;
    if (app.digest != null && data.digest !== app.digest) {
      if (recent === job) recent = null;
      throw Error('Application data changed');
    }
    return data;
  } finally { job.listeners.delete(report); }
}

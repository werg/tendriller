// A page's setup and the host's shared OS image (docs/design/SHARED_OS_IMAGE.md): the setup asks
// the host which images it holds, sends the nodes of its own image only when the host admits it and
// lacks them, and a device without the image package names the host's copy.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContentAddressedStore, MemoryBytesStore, compressedCasBodyPlainLength, decodeCasBody, decodeCasNode, hashCasNode } from '@chronolog/peer-session/kernel';
import type { LogApplicationSession } from '@chronolog/peer-session';
import { sharedOsImage, uploadSharedImage } from '../../docs/tutorial/shared/helpers/shared-os-image.ts';
import { putOsImageRoot, readOsImageRoot } from '@chronolog/wasm-os/browser';
import { fake } from './helpers/fake.ts';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);
import type { SharedCasStore } from '../fill-shared-images.ts';
const asSharedCas = (cas: ContentAddressedStore): SharedCasStore => cas as unknown as SharedCasStore;
/** A sent node body's canonical bytes, as the host inflates it (`decodeCasBody`): they must hash to the node's name. */
const plainOf = (hash: string, bytes: Uint8Array): Uint8Array => {
  const plain = decodeCasBody(bytes, 256 * 1024 * 1024);
  assert.equal(hashCasNode(plain), hash, `the body sent for ${hash} inflates to it`);
  return plain;
};

/** A deliberately partial session: `sharedOsImage` reads its CAS, and `session` to fetch. */
const partialApp = (value: object): LogApplicationSession => value as LogApplicationSession;

/** An image: a root over packages over chunks, in a device's store. */
async function image(cas: ContentAddressedStore) {
  const chunks = await Promise.all(Array.from({ length: 70 }, (_, i) => cas.put(utf8(`chunk ${i}`), [], 'public')));
  const a = await cas.put(utf8('pkg a'), chunks.slice(0, 40), 'public');
  const b = await cas.put(utf8('pkg b'), chunks.slice(30), 'public');
  return { root: await cas.put(utf8('image'), [a, b], 'public'), nodes: new Set([a, b, ...chunks]) };
}

interface FakeHostRequestOptions {
  method?: string;
  body?: unknown;
}

/** A host as `context.host` reaches it: what its release admits, and a store filled root first. */
function fakeHost({ admitted, held = new Map<string, Uint8Array | undefined>(), answerNodes = 64 }: {
  admitted: string[];
  held?: Map<string, Uint8Array | undefined>;
  answerNodes?: number;
}) {
  const requests: { path: string; method: string; nodes: number }[] = [];
  const status = (root: string): string[] | null => {
    if (!held.has(root)) return null;
    const missing: string[] = [];
    const seen = new Set<string>();
    const walk = (hash: string) => {
      if (seen.has(hash)) return;
      seen.add(hash);
      const bytes = held.get(hash);
      if (bytes === undefined) { missing.push(hash); return; }
      for (const link of decodeCasNode(plainOf(hash, bytes)).links) walk(link);
    };
    walk(root);
    return missing;
  };
  return {
    requests,
    held,
    async request(path: string, { method = 'GET', body: posted }: FakeHostRequestOptions = {}) {
      const body = posted as { nodes: { hash: string; bytes: string }[] } | undefined;
      requests.push({ path, method, nodes: body?.nodes?.length ?? 0 });
      // The host refuses more than 1024 nodes a call (server/src/shared-content.ts SHARED_BATCH_NODES)
      assert.ok((body?.nodes?.length ?? 0) <= 1024, `a call of ${body?.nodes?.length} nodes`);
      if (path === '/shared-images') {
        return {
          images: admitted.map(root => ({
            root,
            admitted: true,
            state: status(root)?.length === 0 ? 'complete' : held.has(root) ? 'filling' : null,
          })),
        };
      }
      const root = /^\/shared-images\/([0-9a-f]{64})$/u.exec(path)?.[1];
      assert.ok(root && admitted.includes(root), `asked about an admitted root: ${path}`);
      if (!held.has(root)) held.set(root, undefined);
      let stored = 0;
      for (const node of body?.nodes ?? []) {
        if (!(held.get(node.hash) instanceof Uint8Array)) stored++;
        held.set(node.hash, new Uint8Array(Buffer.from(node.bytes, 'base64')));
      }
      if (held.get(root) === undefined) return { stored, state: 'filling', missing: [root] };
      const missing = status(root)!;
      return missing.length === 0
        ? { stored, state: 'complete', missing: [] }
        : { stored, state: 'filling', missing: missing.slice(0, answerNodes) };
    },
  };
}

const osOf = (_cas: ContentAddressedStore | null, ref: string | null): NonNullable<Parameters<typeof sharedOsImage>[1]> => fake({
  osImageRoot: async () => { if (ref === null) throw new Error('PREINSTALLED_IMAGE_MISSING: no image'); return { ref }; },
  readOsImageRoot: async () => ({ format: 'chronolog-os-image-root/v1' }),
});

test('a device with the image fills a host that admits and lacks it, once, and names it; a device without it names the host\'s copy', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const { root, nodes } = await image(cas);
  const ref = `cas:sha256-${root}`;
  const host = fakeHost({ admitted: [root] });
  const app = partialApp({ cas });

  assert.equal(await sharedOsImage(app, osOf(cas, ref), host), ref, 'the OS names the shared image');
  for (const hash of [root, ...nodes]) assert.ok(host.held.get(hash) instanceof Uint8Array, `the host holds ${hash}`);
  const sent = host.requests.reduce((n, r) => n + r.nodes, 0);
  assert.equal(sent, nodes.size + 1, 'each node is sent once');

  // A second page: the host holds the image whole; nothing is sent
  host.requests.length = 0;
  assert.equal(await sharedOsImage(app, osOf(cas, ref), host), ref);
  assert.deepEqual(host.requests.map(r => r.path), ['/shared-images'], 'one probe, no upload');

  // A device without the image package names what the host holds
  assert.equal(await sharedOsImage(partialApp({ cas: new ContentAddressedStore({ store: new MemoryBytesStore() }) }), osOf(null, null), host), ref);
});

test('no shared image: no host, an image the host does not admit, or nothing anywhere', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const { root } = await image(cas);
  const ref = `cas:sha256-${root}`;
  assert.equal(await sharedOsImage(partialApp({ cas }), osOf(cas, ref), null), null);
  const other = fakeHost({ admitted: ['ab'.repeat(32)] });
  assert.equal(await sharedOsImage(partialApp({ cas }), osOf(cas, ref), other), null, 'an image the release does not admit stays on the page');
  assert.deepEqual(other.requests.map(r => r.path), ['/shared-images']);
  await assert.rejects(sharedOsImage(partialApp({ cas }), osOf(null, null), fakeHost({ admitted: [root] })), /OS_IMAGE_UNAVAILABLE/);
});

test('an upload stops when the device lacks a node the host asks for', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const host = fakeHost({ admitted: ['cd'.repeat(32)] });
  await assert.rejects(uploadSharedImage(cas, host, 'cd'.repeat(32)), /SHARED_IMAGE_NODE_MISSING/);
});

test('the deploy fill sends a host each node it lacks once, in frames the host reads, and nothing to a host that holds the image', async () => {
  const { fillSharedImage } = await import('../fill-shared-images.ts');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const { root, nodes } = await image(cas);
  const host = fakeHost({ admitted: [root] });
  const posts: number[] = [];
  // The host's route (server/src/shared-content-http.ts): frames of hash (32), length (u32 BE), node
  const fetchFn: typeof fetch = async (url, { body: posted } = {}) => {
    const body = posted as Uint8Array<ArrayBuffer>;
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const frames: { hash: string; bytes: string }[] = [];
    for (let at = 0; at < body.byteLength;) {
      const length = view.getUint32(at + 32);
      frames.push({
        hash: Buffer.from(body.subarray(at, at + 32)).toString('hex'),
        bytes: Buffer.from(body.subarray(at + 36, at + 36 + length)).toString('base64'),
      });
      at += 36 + length;
    }
    posts.push(frames.length);
    return Response.json(await host.request(new URL(String(url)).pathname.replace('/_tendril/shared/roots/', '/shared-images/'), { method: 'POST', body: { nodes: frames } }));
  };
  assert.equal(await fillSharedImage('https://host.test', asSharedCas(cas), root, { fetch: fetchFn }), nodes.size + 1);
  for (const hash of [root, ...nodes]) assert.ok(host.held.get(hash) instanceof Uint8Array, `the host holds ${hash}`);
  posts.length = 0;
  assert.equal(await fillSharedImage('https://host.test', asSharedCas(cas), root, { fetch: fetchFn }), 0);
  assert.deepEqual(posts, [0], 'one empty ask, answered complete');
});

test('a host that holds its images whole is not filled and its image is never hashed; one that lists none, or cannot be read, fails', async () => {
  const { fillHostImages } = await import('../fill-shared-images.ts');
  const roots = ['ab'.repeat(32), 'cd'.repeat(32)];
  const asked: string[] = [];
  const whole: typeof fetch = async url => {
    const path = new URL(String(url)).pathname;
    asked.push(path);
    return path === '/_tendril/shared/roots' ? Response.json({ images: roots }) : Response.json({ state: 'complete' });
  };
  const started = Date.now();
  assert.deepEqual(await fillHostImages('https://host.test/', { fetch: whole }), { filled: [], complete: roots, missing: [], failed: [] });
  assert.deepEqual(asked, ['/_tendril/shared/roots', ...roots.map(root => `/_tendril/shared/roots/${root}`)]);
  assert.ok(Date.now() - started < 2_000, 'no image was hashed');
  // An unreadable listing (a host without the route, or an error) and an empty one are failures, not "nothing to fill"
  const older: typeof fetch = async () => new Response('not found', { status: 404 });
  await assert.rejects(fillHostImages('https://host.test', { fetch: older }), /SHARED_IMAGES_UNLISTED:404/);
  const none: typeof fetch = async () => Response.json({ images: [] });
  await assert.rejects(fillHostImages('https://host.test', { fetch: none }), /SHARED_IMAGES_EMPTY/);
});

test('a host whose release admits this checkout\'s kit content is filled with it, from its tools and apps', async () => {
  const { fillHostImages } = await import('../fill-shared-images.ts');
  const { kitContent } = await import('../lib/os-images.ts');
  const kit = await kitContent();
  assert.ok(kit, 'this checkout has the kit\'s tools and apps');
  const root = kit.ref.slice('cas:sha256-'.length);
  // A host lacking only the kit root, which takes what it is sent and asks for its children
  const host = fakeHost({ admitted: [root], answerNodes: 1024 });
  const fetchFn: typeof fetch = async (url, { method = 'GET', body: posted } = {}) => {
    const body = posted as Uint8Array<ArrayBuffer>;
    const path = new URL(String(url)).pathname;
    if (path === '/_tendril/shared/roots') return Response.json({ images: [root] });
    if (method === 'GET') return Response.json((await host.request('/shared-images')).images?.[0]);
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const frames: { hash: string; bytes: string }[] = [];
    for (let at = 0; at < body.byteLength;) {
      const length = view.getUint32(at + 32);
      frames.push({
        hash: Buffer.from(body.subarray(at, at + 32)).toString('hex'),
        bytes: Buffer.from(body.subarray(at + 36, at + 36 + length)).toString('base64'),
      });
      at += 36 + length;
    }
    return Response.json(await host.request(path.replace('/_tendril/shared/roots/', '/shared-images/'), { method: 'POST', body: { nodes: frames } }));
  };
  const result = await fillHostImages('https://host.test', { fetch: fetchFn });
  assert.deepEqual(result.filled.map(f => f.root), [root]);
  assert.deepEqual(result.missing, []);
  // Every module of a tool and every app program is on the host, under the root
  const parts = Object.values(await kitContentParts(kit.cas as ContentAddressedStore, root));
  assert.ok(parts.length >= 10, `${parts.length} parts`);
  for (const part of parts) assert.ok(host.held.get(part) instanceof Uint8Array, `the host holds ${part}`);
});

/** The parts a kit content root names. */
async function kitContentParts(cas: ContentAddressedStore, root: string): Promise<Record<string, string>> {
  const node = await cas.get(root, 'public');
  assert.ok(node);
  return (JSON.parse(new TextDecoder().decode(node.bytes)) as { parts: Record<string, string> }).parts;
}

test('the fill sends the builds an OS image pins as roots of their own and the wait requires them', async () => {
  const { fillHostImages, waitForHostImages } = await import('../fill-shared-images.ts');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const { root, nodes } = await image(cas);
  // Two builds the image's packages pin: blobs over a chunk each, linked by no node of the image
  const builds: string[] = [];
  const buildNodes: string[] = [];
  for (const i of [0, 1]) {
    const chunk = await cas.put(utf8(`build ${i} chunk`), [], 'public');
    buildNodes.push(chunk);
    builds.push(await cas.put(utf8(`build ${i}`), [chunk], 'public'));
  }
  for (const build of [...builds, ...buildNodes]) assert.ok(!nodes.has(build));
  /** The host's routes over `fakeHost`. */
  const routes = (host: ReturnType<typeof fakeHost>, admitted: string[]): typeof fetch => async (url, { method = 'GET', body: posted } = {}) => {
    const body = posted as Uint8Array<ArrayBuffer>;
    const path = new URL(String(url)).pathname;
    if (path === '/_tendril/shared/roots') return Response.json({ images: admitted });
    if (method === 'GET') {
      const listed = (await host.request('/shared-images')).images?.find(entry => path.endsWith(entry.root));
      return Response.json({ state: listed?.state ?? 'filling' });
    }
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const frames: { hash: string; bytes: string }[] = [];
    for (let at = 0; at < body.byteLength;) {
      const length = view.getUint32(at + 32);
      frames.push({
        hash: Buffer.from(body.subarray(at, at + 32)).toString('hex'),
        bytes: Buffer.from(body.subarray(at + 36, at + 36 + length)).toString('base64'),
      });
      at += 36 + length;
    }
    return Response.json(await host.request(path.replace('/_tendril/shared/roots/', '/shared-images/'), { method: 'POST', body: { nodes: frames } }));
  };
  const profile = (extra: { builds: string[] }) => async () => ({ cas, ref: `cas:sha256-${root}`, ...extra });
  const admitted = [root, ...builds];
  const timing = { now: () => 0, sleep: async () => {}, boundMs: 0 };

  // A release that admits the image and its builds: each build is filled, whole, as its own root
  const host = fakeHost({ admitted, answerNodes: 1024 });
  const result = await fillHostImages('https://host.test', { fetch: routes(host, admitted), osImage: profile({ builds }) });
  assert.deepEqual(result.filled.map(f => f.root).sort(), [...admitted].sort(), 'each build is filled as its own root');
  assert.deepEqual(result.missing, []);
  for (const hash of [...builds, ...buildNodes]) assert.ok(host.held.get(hash) instanceof Uint8Array, `the host holds ${hash}`);
  assert.deepEqual((await waitForHostImages('https://host.test', { fetch: routes(host, admitted), ...timing })).images, admitted);

  // A release that admits no builds: an image naming builds fills only what the host admits
  const plain = fakeHost({ admitted: [root], answerNodes: 1024 });
  const only = await fillHostImages('https://host.test', { fetch: routes(plain, [root]), osImage: profile({ builds }) });
  assert.deepEqual(only.filled.map(f => f.root), [root]);
  assert.deepEqual(plain.requests.filter(r => r.method === 'POST' && !r.path.endsWith(root)), []);
});

test('a build root whose calls fail is retried alone and logged by root and attempt; one that keeps failing fails alone, and the others are filled', async () => {
  const { fillHostImages, FILL_ATTEMPTS } = await import('../fill-shared-images.ts');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const { root } = await image(cas);
  const builds: string[] = [];
  for (let i = 0; i < 5; i++) builds.push(await cas.put(utf8(`build ${i}`), [await cas.put(utf8(`build ${i} chunk`), [], 'public')], 'public'));
  const [flaky, broken] = builds;
  const admitted = [root, ...builds];
  const host = fakeHost({ admitted, answerNodes: 1024 });
  // `flaky` is refused busy twice and then taken; `broken` is refused busy on every call
  const refusals = new Map<string, number>();
  const fetchFn: typeof fetch = async (url, { method = 'GET', body: posted } = {}) => {
    const body = posted as Uint8Array<ArrayBuffer>;
    const path = new URL(String(url)).pathname;
    if (path === '/_tendril/shared/roots') return Response.json({ images: admitted });
    if (method === 'GET') return Response.json({ state: (await host.request('/shared-images')).images?.find(e => path.endsWith(e.root))?.state ?? 'filling' });
    const at = path.slice(path.lastIndexOf('/') + 1);
    const refused = refusals.get(at) ?? 0;
    if ((at === flaky && refused < 2) || at === broken) {
      refusals.set(at, refused + 1);
      return new Response('busy', { status: 503, headers: { 'Retry-After': '0.001' } });
    }
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const frames: { hash: string; bytes: string }[] = [];
    for (let offset = 0; offset < body.byteLength;) {
      const length = view.getUint32(offset + 32);
      frames.push({
        hash: Buffer.from(body.subarray(offset, offset + 32)).toString('hex'),
        bytes: Buffer.from(body.subarray(offset + 36, offset + 36 + length)).toString('base64'),
      });
      offset += 36 + length;
    }
    return Response.json(await host.request(path.replace('/_tendril/shared/roots/', '/shared-images/'), { method: 'POST', body: { nodes: frames } }));
  };
  const logged: string[] = [];
  const result = await fillHostImages('https://host.test', {
    fetch: fetchFn,
    log: line => { logged.push(line); },
    osImage: async () => ({ cas, ref: `cas:sha256-${root}`, builds }),
  });
  // The flaky root is filled after two retries, each logged with its root and attempt
  assert.ok(result.filled.some(f => f.root === flaky), 'a root that fails twice is filled');
  assert.deepEqual(logged.filter(line => line.startsWith(flaky)), [`${flaky}: HTTP 503; retrying (1/${FILL_ATTEMPTS})`, `${flaky}: HTTP 503; retrying (2/${FILL_ATTEMPTS})`]);
  // The broken root fails alone after its attempts, named in the log and the result
  assert.equal(refusals.get(broken), FILL_ATTEMPTS);
  assert.deepEqual(result.failed, [{ root: broken, error: `SHARED_IMAGE_REFUSED:${broken}:503` }]);
  assert.deepEqual(result.missing, [broken]);
  assert.ok(logged.includes(`${broken}: a build the OS image pins failed: SHARED_IMAGE_REFUSED:${broken}:503`));
  // The others are unaffected: filled whole
  for (const build of builds.filter(b => b !== broken)) assert.equal(host.held.get(build) instanceof Uint8Array, true, `the host holds ${build}`);
  assert.ok(logged.some(line => /^Builds the OS image pins: 4 filled, 1 failed, \d+ nodes /u.test(line)), 'the summary counts the failed build');
});

test('a fill call a busy host, a restarting one or one of the release before answers is sent again; a refusal fails at once', async () => {
  const { fillSharedImage } = await import('../fill-shared-images.ts');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const root = 'ef'.repeat(32);
  const answers = [
    new Response('busy', { status: 429, headers: { 'Retry-After': '1' } }),
    new Response('restarting', { status: 503, headers: { 'Retry-After': '1' } }),
    Response.json({ error: { code: 'shared_root_not_admitted' } }, { status: 403, headers: { 'Retry-After': '1' } }),
    Response.json({ state: 'complete', missing: [] }),
  ];
  const logged: string[] = [];
  assert.equal(await fillSharedImage('https://host.test', asSharedCas(cas), root, { fetch: async () => answers.shift()!, log: line => { logged.push(line); } }), 0);
  assert.equal(answers.length, 0, 'asked four times');
  assert.deepEqual(logged.map(line => line.replace(/^\w+: /, '')), ['HTTP 429; retrying (1/8)', 'HTTP 503; retrying (2/8)', 'HTTP 403; retrying (3/8)']);
  await assert.rejects(
    fillSharedImage('https://host.test', asSharedCas(cas), root, { fetch: async () => Response.json({ error: { code: 'shared_root_unknown' } }, { status: 404 }) }),
    /SHARED_IMAGE_REFUSED:e+f+.*:shared_root_unknown/,
  );
});

test('acceptance waits until the host holds every admitted image root whole, and fails after its bound naming what is lacking', async () => {
  const { waitForHostImages } = await import('../fill-shared-images.ts');
  const roots = ['ab'.repeat(32), 'cd'.repeat(32)];
  // A host whose second root completes on the third round of asks, after one round it could not answer
  let round = 0;
  let clock = 0;
  const host = (completesAt: number): typeof fetch => async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/_tendril/shared/roots') { round++; return round === 2 ? new Response('restarting', { status: 503 }) : Response.json({ images: roots }); }
    return Response.json({ state: path.endsWith(roots[1]) && round < completesAt ? 'partial' : 'complete' });
  };
  const timing = { now: () => clock, sleep: async (ms: number) => { clock += ms; }, intervalMs: 15_000 };
  const logged: string[] = [];
  const done = await waitForHostImages('https://host.test/', { fetch: host(3), log: line => { logged.push(line); }, boundMs: 60_000, ...timing });
  assert.deepEqual(done, { images: roots, waitedMs: 30_000 });
  assert.match(logged[0], /"(?:cd){32}":"partial"/);
  assert.match(logged[1], /SHARED_IMAGES_UNLISTED:503/);
  assert.match(logged.at(-1) ?? '', /holds all 2 image roots whole \(30 s\)/);
  // A root that never completes: the wait stops at its bound and names the root and its state
  round = 0;
  clock = 0;
  await assert.rejects(
    waitForHostImages('https://host.test', { fetch: host(Infinity), boundMs: 40_000, ...timing }),
    (error: Error & { code?: string; last?: Record<string, string> }) => error.code === 'SHARED_IMAGES_INCOMPLETE' && error.last?.[roots[1]] === 'partial' && clock === 40_000,
  );
  // A host that lists no images is asked again until the bound, and then fails with what it answered
  round = 0;
  clock = 0;
  await assert.rejects(
    waitForHostImages('https://host.test', { fetch: async () => Response.json({ images: [] }), boundMs: 30_000, ...timing }),
    (error: Error & { code?: string; last: { error: string } }) => error.code === 'SHARED_IMAGES_INCOMPLETE' && /SHARED_IMAGES_EMPTY/.test(error.last.error) && clock === 30_000,
  );
});

test('an image of large nodes goes up in calls the host takes: the setup under its 12 MB route, the fill under its 32 MiB route, as sent and as inflated', async () => {
  const { fillSharedImage, FILL_BYTES } = await import('../fill-shared-images.ts');
  const { UPLOAD_BYTES } = await import('../../docs/tutorial/shared/helpers/shared-os-image.ts');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  // 24 chunks of 3 MiB: 72 MiB, more than one call of either route
  const chunks: string[] = [];
  for (let i = 0; i < 24; i++) {
    const bytes = new Uint8Array(3 * 1024 * 1024);
    bytes.fill(i + 1);
    chunks.push(await cas.put(bytes, [], 'public'));
  }
  const root = await cas.put(utf8('large image'), chunks, 'public');

  // Setup: every call's JSON stays under the agent route's 12,000,000 bytes (server/src/agent.ts)
  const setupHost = fakeHost({ admitted: [root] });
  const request = setupHost.request;
  const bodies: number[] = [];
  setupHost.request = async (path, options = {}) => {
    if (options.body) {
      const size = JSON.stringify(options.body).length;
      bodies.push(size);
      assert.ok(size <= 12_000_000, `a setup call of ${size} bytes`);
    }
    return request(path, options);
  };
  await uploadSharedImage(cas, setupHost, root);
  for (const hash of [root, ...chunks]) assert.ok(setupHost.held.get(hash) instanceof Uint8Array, `the host holds ${hash}`);
  assert.ok(bodies.filter(size => size > 100).length > 1, 'the setup split the image over several calls');
  assert.ok((UPLOAD_BYTES * 4) / 3 < 12_000_000);

  // Fill: every call's body stays under the shared route's 32 MiB (server/src/shared-content-http.ts)
  const host = fakeHost({ admitted: [root] });
  const posts: number[] = [];
  const fetchFn: typeof fetch = async (url, { body: posted } = {}) => {
    const body = posted as Uint8Array<ArrayBuffer>;
    assert.ok(body.byteLength <= 32 * 1024 * 1024, `a fill call of ${body.byteLength} bytes`);
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const frames: { hash: string; bytes: string }[] = [];
    let plain = 0;
    for (let at = 0; at < body.byteLength;) {
      const length = view.getUint32(at + 32);
      const bytes = body.subarray(at + 36, at + 36 + length);
      plain += compressedCasBodyPlainLength(bytes) ?? bytes.byteLength;
      frames.push({ hash: Buffer.from(body.subarray(at, at + 32)).toString('hex'), bytes: Buffer.from(bytes).toString('base64') });
      at += 36 + length;
    }
    // The host inflates at most 32 MiB a call (SHARED_CALL_PLAIN_BYTES)
    assert.ok(plain <= 32 * 1024 * 1024, `a fill call inflating to ${plain} bytes`);
    posts.push(body.byteLength);
    return Response.json(await host.request(new URL(String(url)).pathname.replace('/_tendril/shared/roots/', '/shared-images/'), { method: 'POST', body: { nodes: frames } }));
  };
  assert.equal(await fillSharedImage('https://host.test', asSharedCas(cas), root, { fetch: fetchFn }), chunks.length + 1);
  for (const hash of [root, ...chunks]) assert.ok(host.held.get(hash) instanceof Uint8Array, `the host holds ${hash}`);
  assert.ok(posts.filter(size => size > 0).length > 1 && Math.max(...posts) <= FILL_BYTES, 'the fill split the image under FILL_BYTES and FILL_PLAIN_BYTES a call');
  // Its chunks compress: the fill sent frames, far less than the image
  assert.ok(posts.reduce((a, b) => a + b, 0) < 1024 * 1024, `the fill sent ${posts.reduce((a, b) => a + b, 0)} bytes`);
});

test('a host that answers more than 1024 missing nodes at once still gets at most 1024 a call', async () => {
  const { fillSharedImage } = await import('../fill-shared-images.ts');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const chunks = await Promise.all(Array.from({ length: 1500 }, (_, i) => cas.put(utf8(`many ${i}`), [], 'public')));
  const root = await cas.put(utf8('wide image'), chunks, 'public');
  // The real host names up to 4096 missing nodes (SHARED_MISSING_NODES), more than it takes a call
  const host = fakeHost({ admitted: [root], answerNodes: 1500 });
  const fetchFn: typeof fetch = async (url, { body: posted } = {}) => {
    const body = posted as Uint8Array<ArrayBuffer>;
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
    const frames: { hash: string; bytes: string }[] = [];
    for (let at = 0; at < body.byteLength;) {
      const length = view.getUint32(at + 32);
      frames.push({
        hash: Buffer.from(body.subarray(at, at + 32)).toString('hex'),
        bytes: Buffer.from(body.subarray(at + 36, at + 36 + length)).toString('base64'),
      });
      at += 36 + length;
    }
    return Response.json(await host.request(new URL(String(url)).pathname.replace('/_tendril/shared/roots/', '/shared-images/'), { method: 'POST', body: { nodes: frames } }));
  };
  assert.equal(await fillSharedImage('https://host.test', asSharedCas(cas), root, { fetch: fetchFn }), chunks.length + 1);
  for (const hash of [root, ...chunks]) assert.ok(host.held.get(hash) instanceof Uint8Array, `the host holds ${hash}`);
  // The setup's upload keeps to 1024 a call too (fakeHost refuses more)
  const wide = fakeHost({ admitted: [root], answerNodes: 1500 });
  await uploadSharedImage(cas, wide, root);
  for (const hash of [root, ...chunks]) assert.ok(wide.held.get(hash) instanceof Uint8Array, `the host holds ${hash}`);
});

/** One image root as a release admits it, plus a non-image root, in a host's store. */
async function storedRoots() {
  const store = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const leaf = async (text: string) => `cas:sha256-${await store.put(utf8(text), [], 'public')}`;
  const parts = { image: await leaf('image'), shell: await leaf('shell'), descriptor: await leaf('descriptor') };
  const imageRoot = await putOsImageRoot(store, parts);
  const other = `cas:sha256-${await store.put(utf8('not an os image root'), [], 'public')}`;
  const hex = (ref: string) => ref.slice('cas:sha256-'.length);
  return { store, imageRoot, other, hex };
}

/** A device without the image: its page session fetches a node alone from the host's store. */
function bareDevice(store: ContentAddressedStore) {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const fetched: string[] = [];
  const session = {
    async fetchContent([hash]: string[], _onto: unknown, { links }: { links: boolean }) {
      assert.equal(links, false, 'a root is read alone');
      fetched.push(hash);
      const node = await store.get(hash, 'public');
      assert.ok(node);
      await cas.put(node.bytes, node.links, 'public');
      return 1;
    },
  };
  return { app: partialApp({ cas, session }), fetched };
}

const noImage = { osImageRoot: async () => { throw new Error('PREINSTALLED_IMAGE_MISSING: no image'); }, readOsImageRoot };
const listing = (states: () => { root: string; admitted: boolean; state: string }[]) => ({
  async request(path: string) { assert.equal(path, '/shared-images'); return { images: states() }; },
});

test('a device without the image names the host\'s verified OS image root, skipping non-image roots', async () => {
  const { store, imageRoot, other, hex } = await storedRoots();
  const host = listing(() => [{ root: hex(other), admitted: true, state: 'complete' }, { root: hex(imageRoot), admitted: true, state: 'complete' }]);
  const { app, fetched } = bareDevice(store);
  assert.equal(await sharedOsImage(app, noImage, host), imageRoot);
  assert.ok(fetched.every(hash => hash === hex(other) || hash === hex(imageRoot)), 'only roots are read');
});

test('a host still receiving its image is waited for, at most the bound', async () => {
  const { store, imageRoot, other, hex } = await storedRoots();
  const onlyOther = listing(() => [{ root: hex(other), admitted: true, state: 'complete' }]);
  await assert.rejects(sharedOsImage(bareDevice(store).app, noImage, onlyOther), /OS_IMAGE_UNAVAILABLE/);

  let polls = 0;
  const lines: string[] = [];
  const finishing = listing(() => [{ root: hex(imageRoot), admitted: true, state: ++polls < 3 ? 'filling' : 'complete' }]);
  assert.equal(await sharedOsImage(bareDevice(store).app, noImage, finishing, { pollMs: 10, log: line => lines.push(line) }), imageRoot);
  assert.equal(polls, 3);
  assert.match(lines[0], /Waiting for the host to finish receiving its OS image/);

  const stuck = listing(() => [{ root: hex(imageRoot), admitted: true, state: 'filling' }]);
  await assert.rejects(sharedOsImage(bareDevice(store).app, noImage, stuck, { waitMs: 50, pollMs: 10, log: () => {} }),
    /OS_IMAGE_UNAVAILABLE: the host is still receiving its OS image after/);
});

test('a managed fixture uses its own filled image without importing a parent checkout image', async () => {
  const { store, imageRoot, other, hex } = await storedRoots();
  const os = { readOsImageRoot, osImageRoot: async () => assert.fail('unexpected local image copy') };
  const options = { preferHost: true };
  const listingOf = (ref: string) => listing(() => [{ root: hex(ref), admitted: true, state: 'complete' }]);
  assert.equal(await sharedOsImage(bareDevice(store).app, os, listingOf(imageRoot), options), imageRoot);
  await assert.rejects(sharedOsImage(bareDevice(store).app, os, listingOf(other), options), /OS_IMAGE_UNAVAILABLE/);
});

test('a deploy fills and waits for the release it shipped, not the one an edge still answers for', async () => {
  const { fillHostImages, waitForHostImages } = await import('../fill-shared-images.ts');
  const before = ['ab'.repeat(32), 'cd'.repeat(32)];
  const release = ['cd'.repeat(32), 'ef'.repeat(32)];
  // An edge answers for the release before `stale` times; `emptyUntil` is the listing from which the new root is held
  const host = (stale: number, emptyUntil = 0) => {
    let listed = 0;
    const fetch: typeof globalThis.fetch = async url => {
      const path = new URL(String(url)).pathname;
      if (path === '/_tendril/shared/roots') return Response.json({ images: ++listed <= stale ? before : release });
      return Response.json({ state: path.endsWith('ef'.repeat(32)) && listed < emptyUntil ? null : 'complete' });
    };
    return fetch;
  };
  const sleep = async () => {};
  assert.deepEqual((await fillHostImages('https://host.test', { fetch: host(2) })).complete, before, 'told no release, it takes what it is told');
  assert.deepEqual(await fillHostImages('https://host.test', { fetch: host(2), release, sleep }), { filled: [], complete: release, missing: [], failed: [] });
  await assert.rejects(fillHostImages('https://host.test', { fetch: host(Infinity), release, sleep }), new RegExp(`SHARED_IMAGES_OTHER_RELEASE: .*${'ef'.repeat(32)}`));
  let clock = 0;
  const timing = { now: () => clock, sleep: async (ms: number) => { clock += ms; }, intervalMs: 15_000 };
  const logged: string[] = [];
  const done = await waitForHostImages('https://host.test', { fetch: host(1, 3), release, log: line => { logged.push(line); }, boundMs: 60_000, ...timing });
  assert.deepEqual(done, { images: release, waitedMs: 30_000 });
  assert.match(logged[0], /SHARED_IMAGES_OTHER_RELEASE/);
  assert.match(logged[1], new RegExp(`"${'ef'.repeat(32)}":"empty"`));
});

// HTTP surface of the shared image store (docs/design/SHARED_OS_IMAGE.md):
//
// - `GET|HEAD /_tendril/shared/cas/<hash>`: a shared node's stored body (Chronolog `encodeCasBody`:
//   a compressed frame, or the canonical bytes), for this host's devices and for other hosts and
//   their pages. Public and anonymous, edge-cached by key, limited per requester. The host vouches
//   for nothing: a reader inflates the body (`decodeCasBody`) and checks it against the hash it
//   asked for.
// - `GET /_tendril/shared/roots/<root>`: whether this host holds an image root whole, and whether
//   its release admits it (`{ admitted, state }`, state null when the host has none of it).
// - `GET /_tendril/shared/roots`: the image roots this host's release admits (`{ images }`).
// - `POST /_tendril/shared/roots/<root>` (`put_shared_content`): send nodes of an admitted root's
//   graph, the ones the last answer named missing, as frames `hash (32 bytes) | length (u32 BE) |
//   node body` (`encodeCasBody`; at most SHARED_CALL_PLAIN_BYTES as they inflate). The answer says what was stored, what was refused and which nodes the root still
//   lacks (`?advance=0`: none, the call skips the walk). An empty body only asks. A root the release
//   does not list is refused, so nothing else gets in.
import type { Env } from './env';
import { HttpError, errorResponse, json } from './http';
import { assetResponse, immutableObject, type CacheContext } from './immutable-cache';
import { requireWritesOpen } from './service-state';
import {
  SHARED_BATCH_NODES, SHARED_CALL_PLAIN_BYTES, admitSharedRoot, advanceSharedRoot, putSharedNodes, releaseSharedRoots, serveSharedNode, sharedPlainLength, sharedRoot,
} from './shared-content';

export { encodeSharedFrames } from './shared-content';
import { PUBLIC_CORS_HEADERS } from './upstream-hints';

const NODE_CACHE_CONTROL = 'public, max-age=31536000, immutable';
/** Bytes per upload call: the call holds its body and the pack it writes at once. */
const MAX_UPLOAD_BYTES = 32 * 1024 * 1024;
const HEADERS: Record<string, string> = {
  ...PUBLIC_CORS_HEADERS,
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, If-None-Match',
};
const NO_STORE = { ...HEADERS, 'Cache-Control': 'no-store' };

const hex = (bytes: Uint8Array) => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');

/** Requests per requester (address) and minute, from this host and from other hosts' pages alike. */
async function limited(req: Request, env: Env): Promise<boolean> {
  const limiter = env.SHARED_RATE ?? env.PAGE_RATE;
  const key = `shared-content:${req.headers.get('CF-Connecting-IP') ?? 'unknown'}`;
  return !(await limiter.limit({ key })).success;
}

/** Frames of `put_shared_content` (scripts/fill-shared-images.mjs writes the same). */
export function decodeSharedFrames(body: Uint8Array): { hash: string; bytes: Uint8Array }[] {
  const out: { hash: string; bytes: Uint8Array }[] = [];
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  for (let at = 0; at < body.byteLength;) {
    if (at + 36 > body.byteLength) throw new Error('frame');
    const length = view.getUint32(at + 32);
    if (at + 36 + length > body.byteLength) throw new Error('frame');
    out.push({ hash: hex(body.subarray(at, at + 32)), bytes: body.subarray(at + 36, at + 36 + length) });
    at += 36 + length;
  }
  return out;
}

/** `path` is the part after `/_tendril/shared/`. Null when it names no shared resource. */
export async function handleSharedContent(req: Request, env: Env, path: string, context?: CacheContext): Promise<Response | null> {
  const node = /^cas\/([0-9a-f]{64})$/u.exec(path);
  const root = /^roots\/([0-9a-f]{64})$/u.exec(path);
  if (path === 'roots' && req.method === 'GET') return json({ images: [...releaseSharedRoots()] }, 200, { ...HEADERS, 'Cache-Control': 'public, max-age=300' });
  if (node === null && root === null) return null;
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...HEADERS, 'Cache-Control': 'public, max-age=600' } });
  if (await limited(req, env)) return errorResponse(429, 'rate_limited', 'Too many shared content requests from this address. Try again shortly.', undefined, { ...NO_STORE, 'Retry-After': '60' });

  if (node !== null) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return errorResponse(405, 'method_not_allowed', 'Only GET, HEAD and OPTIONS.', undefined, NO_STORE);
    const hash = node[1]!;
    // A node of no live root (absent, or its image is being collected): the reader asks a peer
    const at = await serveSharedNode(env, hash);
    const object = at === null ? null : await immutableObject(env, at.key, { head: req.method === 'HEAD', context, range: { offset: at.offset, length: at.length } });
    if (object === null) return errorResponse(404, 'shared_node_not_found', 'This host does not serve that node.', undefined, NO_STORE);
    const headers = new Headers(object.headers);
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('Cache-Control', NODE_CACHE_CONTROL);
    headers.set('ETag', `"${hash}"`);
    headers.set('X-Content-Type-Options', 'nosniff');
    for (const [k, v] of Object.entries(HEADERS)) headers.set(k, v);
    const response = await assetResponse(req, new Response(object.body, { status: object.status, headers }));
    for (const [k, v] of Object.entries(HEADERS)) response.headers.set(k, v);
    return response;
  }

  const hash = root![1]!;
  if (req.method === 'GET') return json(await sharedRootStatus(env, hash), 200, NO_STORE);
  if (req.method !== 'POST') return errorResponse(405, 'method_not_allowed', 'Only GET, POST and OPTIONS.', undefined, NO_STORE);
  if (Number(req.headers.get('Content-Length') ?? '0') > MAX_UPLOAD_BYTES) return errorResponse(413, 'shared_upload_too_large', `At most ${MAX_UPLOAD_BYTES} bytes per call.`, undefined, NO_STORE);
  const body = new Uint8Array(await req.arrayBuffer());
  if (body.byteLength > MAX_UPLOAD_BYTES) return errorResponse(413, 'shared_upload_too_large', `At most ${MAX_UPLOAD_BYTES} bytes per call.`, undefined, NO_STORE);
  let nodes: { hash: string; bytes: Uint8Array }[];
  try { nodes = decodeSharedFrames(body); } catch { return errorResponse(400, 'shared_frames_invalid', 'Expected frames of hash (32 bytes), length (u32 BE) and node bytes.', undefined, NO_STORE); }
  try { return json(await sendSharedNodes(env, hash, nodes, { advance: new URL(req.url).searchParams.get('advance') !== '0', frames: body }), 200, NO_STORE); }
  catch (error) { if (error instanceof HttpError) return errorResponse(error.status, error.code, error.message, undefined, NO_STORE); throw error; }
}

/** Whether this host's release admits `root`, and what of it the host holds (`state`, null for none). */
export async function sharedRootStatus(env: Env, root: string): Promise<{ root: string; admitted: boolean; state: string | null }> {
  return { root, admitted: releaseSharedRoots().has(root), state: (await sharedRoot(env, root))?.state ?? null };
}

/** `put_shared_content`: take nodes of admitted `root` and say what it still lacks. */
export async function sendSharedNodes(env: Env, root: string, nodes: readonly { readonly hash: string; readonly bytes: Uint8Array }[],
  { advance = true, frames }: { advance?: boolean; frames?: Uint8Array } = {}) {
  if (!releaseSharedRoots().has(root)) throw new HttpError(403, 'shared_root_not_admitted', 'This host\'s release does not admit that root. An operator admits a root with the release that ships it.');
  if (nodes.length > SHARED_BATCH_NODES) throw new HttpError(413, 'shared_upload_too_large', `At most ${SHARED_BATCH_NODES} nodes per call.`);
  if (nodes.reduce((n, node) => n + sharedPlainLength(node.bytes), 0) > SHARED_CALL_PLAIN_BYTES) {
    throw new HttpError(413, 'shared_upload_too_large', `At most ${SHARED_CALL_PLAIN_BYTES} bytes of nodes per call, as they inflate.`);
  }
  await requireWritesOpen(env);
  const record = await admitSharedRoot(env, root);
  const put = await putSharedNodes(env, root, nodes, Date.now(), { frames });
  // Calls in flight at once skip the walk (`advance=0`); the uploader then asks once
  if (!advance) return { root, ...put, state: record.state, missing: [] };
  return { root, ...put, ...await advanceSharedRoot(env, root) };
}

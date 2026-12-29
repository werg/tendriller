// Putting many content items on the host together.
//
// A log application session's `content.put` stores an item on this device and then sends it to the
// host in a request of its own, and the host takes those one after another: a page's 113 source
// files took 115 requests and 25 s. `putContentBatch` stores every item the same way and sends them
// in one `publishContent`, which carries their nodes in a few content requests (2 MiB each).
//
// An item that names other content (a directory of a source tree, the file list of a drive write)
// is stored behind a content list, which links it and all it names: the write that names the list is
// taken only once the host holds all of it.
import { casRef, contentListNodes } from '@chronolog/peer-session';
import type { LogContent } from '@chronolog/peer-session/log-service';

export interface ContentBatchItem {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  /** The content references the bytes name. */
  readonly names?: readonly unknown[];
}

export type ContentBatchOptions =
  | { readonly visibility: 'public' }
  | { readonly visibility: 'private'; readonly group?: string; readonly deduplicate: true };

export type ContentRef = Awaited<ReturnType<LogContent['put']>>;
export type ContentBatchStore = { put(bytes: Uint8Array, options: object): Promise<ContentRef> };

/** What a batch needs of a log application session. */
export interface ContentBatchApplication {
  readonly content: {
    readonly store: ContentBatchStore | (() => Promise<ContentBatchStore>);
    put(bytes: Uint8Array, options: object): Promise<unknown>;
  };
  readonly session: { publishContent(roots: readonly string[]): Promise<unknown> };
  readonly cas: { put(bytes: Uint8Array, links: readonly string[], partition: 'public'): Promise<unknown> };
}

/**
 * The first writes of some sessions stay on this device until all of them go to the host together (`openLogPage`'s `gather`).
 * Their log session lists the content put meanwhile, which goes with them. The symbol is a registered one, since the kit's
 * modules carry copies of this file.
 */
const GATHERED = Symbol.for('tendriller.gathered');
type Sends = { readonly session: ContentBatchApplication['session'] & { [GATHERED]?: Set<string> } };
/** From now on the session's writes are gathered, until the answer is called: it names the content that was put meanwhile. */
export function gatherWrites({ session }: Sends): () => readonly string[] {
  const roots = session[GATHERED] = new Set<string>();
  return () => { delete session[GATHERED]; return [...roots]; };
}
export const gathersWrites = ({ session }: Sends): boolean => session[GATHERED] !== undefined;

/** Most roots one `publishContent` call names (the host takes 4096 a request). */
const PUBLISH_ROOTS = 1024;
const rootOf = (ref: ContentRef): string => ('id' in ref ? ref.id : ref.hash);

/**
 * How a page's source is stored, by the page's owner and by hosted MCP alike: public only on a log with
 * nothing private (`privateLog`), otherwise private and convergent, under the source domain's key group when
 * it has one. The domain's own label does not decide: `source` sits in the public `app` domain of a public
 * page with key groups.
 */
export function sourceContentOptions(privateLog: boolean, label?: string | null): ContentBatchOptions {
  if (!privateLog) return { visibility: 'public' };
  return { visibility: 'private', ...(label && label !== 'public' ? { group: label } : {}), deduplicate: true };
}

/**
 * Store `items` (`[{ bytes, mediaType }]`) as `app.content.put(bytes, { ...options, mediaType })`
 * stores each (public, or private under `options.group`) and put them on the host together. What
 * the host does not take now (offline, refused) is handed to `content.put` in the background, which
 * keeps it on the device and sends it with the session's next sync. Returns the references, in order;
 * for an item with `names`, the reference of its content list (`cas:sha256-…`), whose nodes are in clear.
 */
export async function putContentBatch(
  app: ContentBatchApplication,
  items: readonly ContentBatchItem[],
  options: ContentBatchOptions,
): Promise<(ContentRef | string)[]> {
  const { refs, send } = await storeContentBatch(app, items, options);
  await send();
  return refs;
}

/** `putContentBatch` in two steps, for a caller that sends the items only once it has looked at their references. */
export async function storeContentBatch(
  app: ContentBatchApplication,
  items: readonly ContentBatchItem[],
  options: ContentBatchOptions,
): Promise<{ readonly refs: (ContentRef | string)[]; send(): Promise<void> }> {
  if (!Array.isArray(items) || items.some(item => !(item?.bytes instanceof Uint8Array) || typeof item.mediaType !== 'string')) {
    throw Object.assign(new Error('Send [{ bytes, mediaType }].'), { code: 'content_batch_invalid' });
  }
  const refs: (ContentRef | string)[] = [];
  const stored: string[] = [];
  const rawStore = app.content.store;
  const store: ContentBatchStore = typeof rawStore === 'function' ? await rawStore.call(app.content) : rawStore;
  for (const { bytes, mediaType, names } of items) {
    const ref = await store.put(bytes, { ...options, mediaType });
    stored.push(rootOf(ref));
    if (!names) { refs.push(ref); continue; }
    const { root, nodes } = contentListNodes(ref, names);
    for (const node of nodes) await app.cas.put(node.bytes, node.links, 'public');
    refs.push(casRef(root));
  }
  // A list links its text, so its root alone goes out
  const roots = [...new Set(refs.map((ref, i) => (typeof ref === 'string' ? ref.slice('cas:sha256-'.length) : stored[i])).filter((r): r is string => r !== undefined))];
  const send = async (): Promise<void> => {
    const gathered = (app as Sends).session[GATHERED];
    if (gathered) { for (const root of roots) gathered.add(root); return; }
    try {
      for (let at = 0; at < roots.length; at += PUBLISH_ROOTS) await app.session.publishContent(roots.slice(at, at + PUBLISH_ROOTS));
    } catch {
      for (const { bytes, mediaType } of items) await app.content.put(bytes, { ...options, mediaType, publish: 'background' });
    }
  };
  return { refs, send };
}

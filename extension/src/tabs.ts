// What is known of the page in each tab. A navigation replaces it only when the new document takes the tab,
// and a document that took a tab without having been read here counts as unseen.
import { plain } from './documents.ts';
import type { DocumentCheck, FileState, PageCheck } from './verdict.ts';

interface Page { url: string; document: DocumentCheck; files: Record<string, FileState>; platformIds: string[]; committed: boolean }
interface Arrival extends Page { readonly requestId: string; readonly judged: Promise<DocumentCheck>; settle(document: DocumentCheck): void }

const RANK: Record<FileState, number> = { matches: 0, unread: 1, unlisted: 2, differs: 3 };
const sameAddress = (a: string, b: string): boolean => a.split('#', 1)[0] === b.split('#', 1)[0];
const page = (url: string, document: DocumentCheck, committed: boolean): Page => ({ url, document, files: {}, platformIds: [], committed });

export class Tabs {
  readonly #current = new Map<number, Page>();
  readonly #arriving = new Map<number, Arrival>();
  readonly #changed: (tabId: number) => void;
  constructor(changed: (tabId: number) => void = () => {}) { this.#changed = changed; }

  /** A document was asked for. A redirect asks again under the same request. */
  begin(tabId: number, requestId: string, url: string): void {
    const before = this.#arriving.get(tabId);
    if (before?.requestId === requestId) { before.url = url; return; }
    before?.settle(plain('unseen'));
    let settle: Arrival['settle'] = () => {};
    const judged = new Promise<DocumentCheck>(resolve => { settle = resolve; });
    this.#arriving.set(tabId, { ...page(url, plain('waiting'), false), requestId, judged, settle });
    this.#changed(tabId);
  }

  /** The request came to nothing, and the tab keeps the page it has. */
  abort(tabId: number, requestId: string): void {
    const arrival = this.#arriving.get(tabId);
    if (arrival?.requestId !== requestId) return;
    this.#arriving.delete(tabId);
    arrival.settle(plain('unseen'));
    this.#changed(tabId);
  }

  /** The document was judged. Call it before its bytes go on to the page, so that nothing it loads comes earlier. */
  judged(tabId: number, requestId: string, document: DocumentCheck, platformId?: string): void {
    const arrival = this.#arriving.get(tabId);
    if (arrival?.requestId !== requestId) return;
    this.#arriving.delete(tabId);
    const { url, files, platformIds, committed } = arrival;
    this.#current.set(tabId, { url, document, files, committed, platformIds: platformId ? [...new Set([...platformIds, platformId])] : platformIds });
    arrival.settle(document);
    this.#changed(tabId);
  }

  /** A document took the tab. */
  committed(tabId: number, url: string): void {
    const arrival = this.#arriving.get(tabId), current = this.#current.get(tabId);
    if (arrival && sameAddress(arrival.url, url)) arrival.committed = true;
    else if (current && !current.committed && sameAddress(current.url, url)) current.committed = true;
    else this.#current.set(tabId, page(url, plain('unseen'), true));
    this.#changed(tabId);
  }

  file(tabId: number, path: string, state: FileState, platformId?: string): void {
    const pages = [this.#arriving.get(tabId), this.#current.get(tabId)].filter(item => item !== undefined);
    for (const item of pages) {
      const before = Object.hasOwn(item.files, path) ? item.files[path] : undefined;
      if (before === undefined || RANK[state] > RANK[before]) item.files[path] = state;
      if (platformId && !item.platformIds.includes(platformId)) item.platformIds.push(platformId);
    }
    if (pages.length) this.#changed(tabId);
  }

  /** What the document is that a request of this tab belongs to, once that is known. */
  async documentOf(tabId: number): Promise<DocumentCheck> {
    return await this.#arriving.get(tabId)?.judged ?? this.#current.get(tabId)?.document ?? plain('unseen');
  }

  known(tabId: number): DocumentCheck | null {
    return this.#arriving.has(tabId) ? null : this.#current.get(tabId)?.document ?? null;
  }

  get(tabId: number): PageCheck | null {
    return this.#arriving.get(tabId) ?? this.#current.get(tabId) ?? null;
  }

  /** The tabs whose page is at this origin, for requests that name no tab. */
  at(origin: string): number[] {
    return [...this.#current].filter(([, { url }]) => new URL(url).origin === origin).map(([tabId]) => tabId);
  }

  ids(): number[] { return [...new Set([...this.#current.keys(), ...this.#arriving.keys()])]; }

  /** The tab closed, or went to a page that is none of ours. */
  leave(tabId: number): void {
    this.#arriving.get(tabId)?.settle(plain('unseen'));
    const known = this.#arriving.delete(tabId);
    if (this.#current.delete(tabId) || known) this.#changed(tabId);
  }

  saved(): [number, PageCheck][] { return [...this.#current].map(([tabId, item]) => [tabId, { ...item }]); }

  restore(saved: readonly [number, PageCheck][]): void {
    for (const [tabId, { url, document, files, platformIds }] of saved) {
      if (!this.#current.has(tabId)) this.#current.set(tabId, { url, document, files: { ...files }, platformIds: [...platformIds], committed: true });
    }
  }
}

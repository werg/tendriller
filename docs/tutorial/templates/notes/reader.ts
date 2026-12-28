import type { PhotoSource } from './evidence.ts';

const NOTES_PAGE = 200;

/** One note as the `notes` query answers it. */
export interface Note {
  id: string;
  text: string;
  /** The signer's key. */
  author: string;
  opId: string;
  operationId: string;
  authorTimestampMs: string;
  /** The reviewed photo, on a photo note. */
  source?: PhotoSource;
  capturedRevision?: string;
  /** The name a signed-in guest wrote under. */
  authorName?: string;
}

/** What the readers here use of a captured view (or the session); the roots let `createNotesReader` answer from its cache. */
export interface NotesView {
  query(topic: string, input?: unknown): Promise<unknown>;
  stateRoot?: unknown;
  authorityRoot?: unknown;
  bindingsRoot?: unknown;
  topicLastOpId?(topic: string): unknown;
  topicStateRoot?(topic: string): unknown;
}

/**
 * The newest `limit` notes (in author-time order) and the total, read page by page from one
 * coherent view: no single query result grows with the collection.
 */
async function latestNotes(view: NotesView, limit: number): Promise<Note[]> {
  const pages: Note[][] = [];
  let before: { authorTimestampMs: string; id: string } | null = null;
  let remaining = limit;
  while (remaining > 0) {
    const size = Math.min(NOTES_PAGE, remaining);
    const page = await view.query('notes', { query: 'notes', arguments: before ? { limit: size, before } : { limit: size } }) as Note[];
    pages.push(page);
    if (page.length < size) break;
    remaining -= page.length;
    const first = page[0];
    if (!first) break;
    before = { authorTimestampMs: first.authorTimestampMs, id: first.id };
  }
  return pages.length === 1 ? (pages[0] ?? []) : pages.reverse().flat();
}

export async function readNotes(view: NotesView, { limit = NOTES_PAGE }: { limit?: number } = {}) {
  const notes = await latestNotes(view, limit);
  return { notes, total: await view.query('notes', { query: 'notes', arguments: { count: true } }) };
}

export function deriveNotes(view: NotesView, options?: { limit?: number }) {
  return latestNotes(view, options?.limit ?? NOTES_PAGE);
}

/** Keyset pages depend on the notes topic state root (which changes on late earlier ops too) and local limit. */
export function createNotesReader() {
  let previous: { limit: number; head: unknown; topicRoot: unknown; authorityRoot: unknown; bindingsRoot: unknown; notes: Note[] } | undefined;
  let generation = 0;
  return async (view: NotesView, limit = NOTES_PAGE) => {
    const current = ++generation;
    if (!view.stateRoot || typeof view.topicLastOpId !== 'function') return latestNotes(view, limit);
    const head = view.topicLastOpId('notes');
    const topicRoot = typeof view.topicStateRoot === 'function' ? view.topicStateRoot('notes') : view.stateRoot;
    const { authorityRoot, bindingsRoot } = view;
    if (previous && previous.limit === limit && previous.head === head && previous.topicRoot === topicRoot &&
        previous.authorityRoot === authorityRoot && previous.bindingsRoot === bindingsRoot) return previous.notes;
    const notes = await latestNotes(view, limit);
    if (current === generation) previous = { head, topicRoot, limit, authorityRoot, bindingsRoot, notes };
    return notes;
  };
}

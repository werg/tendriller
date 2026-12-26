import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import type { ApplicationInputSchema } from '@chronolog/peer-session/browser';
import { agentPipe } from '@tendriller/kit/helpers/agent-pipe';
import { RETAINED_FEED_IMPORTS } from '@tendriller/kit/helpers/retained-feed';
import type { PhotoSource } from './evidence.ts';

const reference = {
  type: 'object',
  properties: {
    profile: { type: 'string', enum: ['authored-content-v1'] },
    applicationId: { type: 'string', minLength: 64, maxLength: 64 },
    id: { type: 'string', minLength: 64, maxLength: 64 },
    epoch: { anyOf: [{ type: 'string', minLength: 1, maxLength: 128 }, { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }] },
    bytes: { type: 'integer', minimum: 1, maximum: 8388608 },
    mediaType: { type: 'string', enum: ['image/png', 'image/jpeg', 'image/webp'] },
  },
  required: ['profile', 'applicationId', 'id', 'epoch', 'bytes', 'mediaType'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;
const evidenceSource = {
  type: 'object',
  properties: { candidateId: { type: 'string', minLength: 1, maxLength: 128 }, sha256: { type: 'string', minLength: 64, maxLength: 64 }, reference },
  required: ['candidateId', 'sha256', 'reference'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;
const noteId = { type: 'string', minLength: 1, maxLength: 128 } as const satisfies ApplicationInputSchema;

/**
 * Pure deterministic Chronolog ES Module reducer for shared notes over `chronolog:sqlite`.
 * Hash-pinned by the page log's binding of the `notes` topic and executed inside QuickJS-NG on every
 * replica (browser, native agent, and opt-in hosted MCP).
 *
 * Notes live in a SQLite table, not in a JSON object in topic state: the topic state is only
 * `{ dbRoot }`, so each operation touches the pages it changes instead of copying, passing
 * and re-hashing every note (a JSON collection costs O(notes) per op; see docs/STATE_MODELS.md).
 *
 * Reads are bounded the same way: a query result is a VM value (at most 16,384 JSON nodes), so
 * `notes` returns one page of at most 500 notes, newest first by a keyset cursor
 * (`{ limit, before: { authorTimestampMs, id } }`), and `{ count: true }` returns the total.
 */
const notesProgramSource = `
import { withDb } from 'chronolog/sqlite-helpers';
import { contentResourceRoots } from 'tendriller/retained-feed';

const SCHEMA = 'CREATE TABLE IF NOT EXISTS notes (' +
  'id TEXT PRIMARY KEY NOT NULL, text TEXT NOT NULL, author TEXT NOT NULL, op_id TEXT NOT NULL, ' +
  'operation_id TEXT NOT NULL, author_ts INTEGER NOT NULL, source_json TEXT, captured_revision TEXT)';
const COLUMNS = 'id, text, author, op_id, operation_id, author_ts, source_json, captured_revision';
// The keyset cursor's order (author time, then id), so a page reads only its own rows.
const INDEX = 'CREATE INDEX IF NOT EXISTS notes_by_time ON notes (author_ts, id)';
const PAGE = 200, MAX_PAGE = 500;
// The name a signed-in guest wrote its latest note under (tx.guest.displayName), by key; none: anonymous
const GUEST_NAMES = 'CREATE TABLE IF NOT EXISTS guest_names (author TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL)';

function noteOf(row) {
  const note = { id: String(row[0]), text: String(row[1]), author: String(row[2]), opId: String(row[3]), operationId: String(row[4]), authorTimestampMs: String(row[5]) };
  if (row[6] !== null && row[6] !== undefined) { note.source = JSON.parse(String(row[6])); note.capturedRevision = String(row[7] ?? ''); }
  if (row[8] !== null && row[8] !== undefined) note.authorName = String(row[8]);
  return note;
}

const implementation = {
  reduce(state, tx, ctx) {
    // A guest (a visitor of an open page, writing without joining: tx.guest) adds notes, and
    // changes or deletes only its own; members share every note
    if (!ctx.can('writer') && tx.guest === undefined) return { ok: false, code: 'writer_required' };
    const cur = state && typeof state === 'object' ? state : {};
    const input = tx.payload;
    if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_input' };
    if (typeof input.noteId !== 'string' || !input.noteId) return { ok: false, code: 'invalid_note' };
    if (tx.guest !== undefined && cur.dbRoot) {
      const owner = withDb(cur.dbRoot, db => db.query('SELECT author FROM notes WHERE id = ?', [input.noteId]).rows[0]?.[0]);
      if (owner !== undefined && owner !== null && String(owner) !== tx.author) return { ok: false, code: 'not_your_note' };
    }
    // A guest's write keeps the name it wrote under (or forgets it: it wrote anonymously)
    const guestName = tx.guest === undefined ? [] : typeof tx.guest.displayName === 'string'
      ? [['INSERT INTO guest_names (author, name) VALUES (?, ?) ON CONFLICT(author) DO UPDATE SET name = excluded.name', [tx.author, tx.guest.displayName]]]
      : [['DELETE FROM guest_names WHERE author = ?', [tx.author]]];
    const write = statements => withDb(cur.dbRoot ?? null, db => {
      if (!cur.dbRoot) db.exec(SCHEMA, [], { mode: 'admin' });
      db.exec(INDEX, [], { mode: 'admin' });
      if (guestName.length) db.exec(GUEST_NAMES, [], { mode: 'admin' });
      for (const [sql, params] of [...statements, ...guestName]) db.exec(sql, params, { mode: 'admin' });
      return db.commit();
    });
    if (input.action === 'putNote' || input.action === 'addEvidence') {
      if (input.action === 'addEvidence' && (!input.source || !input.source.reference || ![input.source.sha256, input.source.reference.applicationId, input.source.reference.id].every(value => /^[a-f0-9]{64}$/.test(value)))) return { ok: false, code: 'EVIDENCE_SOURCE_INVALID' };
      if (typeof input.text !== 'string' || !input.text) return { ok: false, code: 'invalid_note' };
      const dbRoot = write([[
        'INSERT INTO notes (' + COLUMNS + ') VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ' +
        'text=excluded.text, author=excluded.author, op_id=excluded.op_id, operation_id=excluded.operation_id, author_ts=excluded.author_ts, ' +
        'source_json=COALESCE(excluded.source_json,notes.source_json), captured_revision=COALESCE(excluded.captured_revision,notes.captured_revision)',
        [input.noteId, input.text, tx.author, tx.opId, tx.operationId, String(tx.authorTimestampMs),
          input.source ? JSON.stringify(input.source) : null, input.source ? String(input.capturedRevision ?? '') : null],
      ]]);
      return { ok: true, state: { dbRoot }, events: [{ topic: 'note.put', payload: input }] };
    }
    if (input.action === 'deleteNote') {
      const dbRoot = write([['DELETE FROM notes WHERE id = ?', [input.noteId]]]);
      return { ok: true, state: { dbRoot }, events: [{ topic: 'note.deleted', payload: { noteId: input.noteId } }] };
    }
    return { ok: false, code: 'unknown_action' };
  },

  // null or { limit?, before?: { authorTimestampMs, id } }: the newest \`limit\` notes before the
  // cursor, in author-time order; { count: true }: how many notes there are.
  query(state, input) {
    const dbRoot = state && typeof state === 'object' ? state.dbRoot : null;
    const options = input && typeof input === 'object' ? input : {};
    if (options.count === true) return dbRoot ? withDb(dbRoot, db => Number(db.query('SELECT count(*) FROM notes', []).rows[0][0])) : 0;
    if (!dbRoot) return [];
    const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, MAX_PAGE) : PAGE;
    const before = options.before && typeof options.before === 'object' ? options.before : null;
    const where = before ? ' WHERE author_ts < ? OR (author_ts = ? AND id < ?)' : '';
    const params = before ? [Number(before.authorTimestampMs), Number(before.authorTimestampMs), String(before.id)] : [];
    const rows = withDb(dbRoot, db => {
      // Guests' names, where a guest ever wrote
      const named = db.query("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = 'guest_names'", []).rows[0][0] > 0;
      const name = named ? ', (SELECT name FROM guest_names WHERE guest_names.author = notes.author)' : ', NULL';
      return db.query('SELECT ' + COLUMNS + name + ' FROM notes' + where + ' ORDER BY author_ts DESC, id DESC LIMIT ' + limit, params).rows;
    });
    return rows.reverse().map(noteOf);
  },

  describe() {
    return {
      id: 'shared-notes',
      version: '5',
      commands: [
        { name: 'putNote', description: 'Create or edit a shared note', input: { type: 'object', properties: { noteId: { type: 'string', minLength: 1, maxLength: 128 }, text: { type: 'string', minLength: 1, maxLength: 2000 } }, required: ['noteId', 'text'], additionalProperties: false } },
        { name: 'deleteNote', description: 'Remove a shared note', input: { type: 'object', properties: { noteId: { type: 'string', minLength: 1, maxLength: 128 } }, required: ['noteId'], additionalProperties: false } },
      ],
      queries: [
        { name: 'notes', description: 'Read one page of shared notes (newest first by a keyset cursor), or their count, from a coherent snapshot', input: { anyOf: [{ type: 'null' }, { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 500 }, before: { type: 'object', properties: { authorTimestampMs: { type: 'string' }, id: { type: 'string' } }, required: ['authorTimestampMs', 'id'], additionalProperties: false }, count: { type: 'boolean' } }, additionalProperties: false }] } },
      ],
    };
  },
};
function noteResourceRoots(state) {
  const roots = new Set();
  let before = null;
  for (;;) {
    const page = implementation.query(state, before ? { limit: PAGE, before } : { limit: PAGE });
    for (const root of contentResourceRoots(page.map(note => note.source?.reference))) roots.add(root);
    if (page.length < PAGE) return [...roots].sort();
    before = { authorTimestampMs: page[0].authorTimestampMs, id: page[0].id };
  }
}
const applicationProgram = {
  ...implementation,
  reduce(state, tx, ctx) {
    const request = tx.payload;
    if (!request || typeof request.command !== 'string' || !Object.hasOwn(request, 'arguments')) return { ok: false, code: 'invalid_command' };
    return implementation.reduce(state, { ...tx, payload: { ...request.arguments, action: request.command } }, ctx);
  },
  query(state, request, ctx) {
    if (request && request.query === 'notes') return implementation.query(state, request.arguments);
    if (request && request.query === 'forkResources') {
      const input = request.arguments;
      const own = input.topics.includes('notes') ? noteResourceRoots(state) : [];
      const messages = ctx.query('agent/message', { query: 'forkResources', arguments: input });
      return [...new Set([...own, ...messages])].sort();
    }
    return request == null ? implementation.query(state, null) : ctx.reject('UNKNOWN_QUERY');
  },
};
`.trimStart();

// The agent request pipe (`agentMessage`, `agentFeed`, `agent/message`, `agent/receipt`) is what the built-in
// Assistant (Page options -> Assistant) needs; a page without it cannot take a message. Its fork resources
// join the notes' own photos.
const pipe = agentPipe();
/** Notes per query page (the reducer caps a page at 500). */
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

export type NotesQueryResult = Note[] | number;

const putNoteInput = {
  type: 'object',
  properties: { noteId, text: { type: 'string', minLength: 1, maxLength: 2000 } },
  required: ['noteId', 'text'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const addEvidenceInput = {
  type: 'object',
  properties: { noteId, text: { type: 'string', minLength: 1, maxLength: 2000 }, source: evidenceSource, capturedRevision: { type: 'string', maxLength: 16384 } },
  required: ['noteId', 'text', 'source', 'capturedRevision'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const deleteNoteInput = {
  type: 'object',
  properties: { noteId },
  required: ['noteId'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const forkResourcesQueryInput = {
  type: 'object',
  properties: { topics: { type: 'array', items: { type: 'string' } } },
  required: ['topics'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const notesQueryInput = {
  anyOf: [
    { type: 'null' },
    {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        before: {
          type: 'object',
          properties: { authorTimestampMs: { type: 'string' }, id: { type: 'string' } },
          required: ['authorTimestampMs', 'id'],
          additionalProperties: false,
        },
        count: { type: 'boolean' },
      },
      additionalProperties: false,
    },
  ],
} as const satisfies ApplicationInputSchema;

export const definition = defineApplication({
  id: 'shared-notes',
  version: '5',
  commands: {
    ...pipe.commands,
    putNote: defineCommand({
      description: 'Create or edit a shared note; the current author-time projection is revisable.',
      input: putNoteInput,
      topic: 'notes', command: 'putNote',
    }),
    addEvidence: defineCommand({
      description: 'Retain a deliberately reviewed observation and authorized encrypted content reference.',
      input: addEvidenceInput,
      topic: 'notes', command: 'addEvidence',
    }),
    deleteNote: defineCommand({
      description: 'Remove a shared note in the current projection.',
      input: deleteNoteInput,
      topic: 'notes', command: 'deleteNote',
    }),
  },
  queries: {
    ...pipe.queries,
    forkResources: defineQuery<typeof forkResourcesQueryInput, string[]>({
      description: 'Content needed by this exact notes and message view.',
      input: forkResourcesQueryInput,
      topic: 'notes', query: 'forkResources',
    }),
    notes: defineQuery<typeof notesQueryInput, NotesQueryResult>({
      description: 'Read one bounded page of notes (null: newest page; before: older page), or their count, from one exact materialized revision.',
      input: notesQueryInput,
      topic: 'notes', query: 'notes',
    }),
  },
});

export const NOTES_REDUCER_SOURCE = pinApplicationInterface(notesProgramSource, { topic: 'notes', ...definition, diagnosticQuery: true });
export const imports = Object.freeze({ 'app/notes': NOTES_REDUCER_SOURCE, ...RETAINED_FEED_IMPORTS, ...pipe.imports });
export const topics = Object.freeze({ notes: Object.freeze({ module: 'app/notes' }), ...pipe.topics });

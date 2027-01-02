// Pure deterministic Chronolog ES Module reducer for the `.tendriller/tools/copy-editor` Repo Tool.
// Dynamically bound onto the Project Hub log as `tool/copy-editor` via `tendril hub tool sync`
// (encrypted in `chronolog.reducers.<group>` on private hubs; zero edits to hub `domain.ts`).

export interface CopyEdit {
  key: string;
  before: string;
  after: string;
}

export interface CopyEditEntry extends CopyEdit {
  author: string;
  opId: string;
  operationId: string;
  authorTimestampMs: string;
}

export interface CopySubmittedEntry extends CopyEdit {
  batchId: string;
}

export interface CopyBatch {
  batchId: string;
  page: string;
  note: string;
  edits: CopyEdit[];
  checkoutId?: string;
  applied: boolean;
  appliedAtMs: string | null;
  author: string;
  opId: string;
  operationId: string;
  authorTimestampMs: string;
}

export interface CopyPreviewPage {
  id: string;
  title: string;
  group: string;
  path: string;
}

export interface CopyPreview {
  manifestRef: Record<string, unknown>;
  treeId: string | null;
  gitSha: string | null;
  checkoutId: string | null;
  runnerId: string | null;
  builtAt: number;
  pages: CopyPreviewPage[];
}

export interface CopyEditorState {
  edits?: Record<string, CopyEditEntry>;
  submitted?: Record<string, CopySubmittedEntry>;
  batches?: CopyBatch[];
  preview?: CopyPreview | null;
}

interface CopyEditorTx {
  author: string;
  guest?: unknown;
  opId: string;
  operationId: string;
  authorTimestampMs: number | string;
  payload?: { command?: unknown; arguments?: Record<string, unknown> };
}

interface CopyEditorReduceContext {
  can: (word: string) => boolean;
}

interface CopyEditorQueryContext {
  reject: (code: string) => never;
}

const MAX_BATCHES = 200;

export default {
  reduce(state: CopyEditorState | null | undefined, tx: CopyEditorTx, ctx: CopyEditorReduceContext) {
    if (tx.guest !== undefined || !ctx.can('write')) return { ok: false, code: 'writer_required' };
    if (!tx.payload || typeof tx.payload.command !== 'string' || !Object.hasOwn(tx.payload, 'arguments')) return { ok: false, code: 'invalid_command' };
    const input = { ...tx.payload.arguments, action: tx.payload.command } as Record<string, unknown>;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, code: 'invalid_input' };

    const edits: Record<string, CopyEditEntry> = state && state.edits ? { ...state.edits } : {};
    const submitted: Record<string, CopySubmittedEntry> = state && state.submitted ? { ...state.submitted } : {};
    const batches: CopyBatch[] = state && Array.isArray(state.batches) ? [...state.batches] : [];
    let preview: CopyPreview | null = state && state.preview ? state.preview : null;

    if (input.action === 'putEdit') {
      if (typeof input.key !== 'string' || !input.key || input.key.length > 160 || typeof input.after !== 'string' || typeof input.before !== 'string') {
        return { ok: false, code: 'invalid_edit' };
      }
      if (input.after.length > 4000 || input.before.length > 4000) return { ok: false, code: 'edit_too_large' };
      delete submitted[input.key];
      if (input.after === input.before) {
        delete edits[input.key];
      } else {
        edits[input.key] = {
          key: input.key,
          before: input.before,
          after: input.after,
          author: tx.author,
          opId: tx.opId,
          operationId: tx.operationId,
          authorTimestampMs: String(tx.authorTimestampMs),
        };
      }
      return {
        ok: true,
        state: { edits, submitted, batches, preview },
        events: [{ topic: 'copy.edit', payload: { key: input.key } }],
      };
    }

    if (input.action === 'undoEdit') {
      if (typeof input.key !== 'string' || !input.key) return { ok: false, code: 'invalid_key' };
      delete edits[input.key];
      delete submitted[input.key];
      return {
        ok: true,
        state: { edits, submitted, batches, preview },
        events: [{ topic: 'copy.undo', payload: { key: input.key } }],
      };
    }

    if (input.action === 'submitBatch') {
      if (typeof input.batchId !== 'string' || !input.batchId || typeof input.page !== 'string' || !Array.isArray(input.edits) || !input.edits.length || input.edits.length > 200) {
        return { ok: false, code: 'invalid_batch' };
      }
      if (input.previewTreeId && input.previewTreeId !== preview?.treeId) return { ok: false, code: 'copy_preview_changed' };
      if (batches.some(batch => batch.batchId === input.batchId)) return { ok: false, code: 'copy_batch_exists' };
      const cleanEdits: Array<{ key: string; before: string; after: string }> = [];
      for (const item of input.edits as Array<Record<string, unknown>>) {
        if (!item || typeof item.key !== 'string' || typeof item.after !== 'string' || typeof item.before !== 'string') {
          return { ok: false, code: 'invalid_batch' };
        }
        cleanEdits.push({ key: item.key.slice(0, 160), before: item.before.slice(0, 4000), after: item.after.slice(0, 4000) });
      }
      const batch: CopyBatch = {
        batchId: input.batchId.slice(0, 128),
        page: input.page.slice(0, 128),
        note: typeof input.note === 'string' ? input.note.slice(0, 2000) : '',
        edits: cleanEdits,
        ...(preview?.checkoutId ? { checkoutId: preview.checkoutId } : {}),
        applied: false,
        appliedAtMs: null,
        author: tx.author,
        opId: tx.opId,
        operationId: tx.operationId,
        authorTimestampMs: String(tx.authorTimestampMs),
      };
      batches.push(batch);
      if (batches.length > MAX_BATCHES) batches.splice(0, batches.length - MAX_BATCHES);
      for (const item of cleanEdits) {
        delete edits[item.key];
        submitted[item.key] = { key: item.key, before: item.before, after: item.after, batchId: batch.batchId };
      }
      return {
        ok: true,
        state: { edits, submitted, batches, preview },
        events: [{ topic: 'copy.submit', payload: { batchId: batch.batchId, page: batch.page, editCount: cleanEdits.length } }],
      };
    }

    if (input.action === 'markApplied') {
      if (typeof input.batchId !== 'string' || !input.batchId || !Array.isArray(input.keys)) {
        return { ok: false, code: 'invalid_apply' };
      }
      for (const key of input.keys) {
        if (typeof key !== 'string') continue;
        delete edits[key];
        delete submitted[key];
      }
      for (let i = 0; i < batches.length; i++) {
        const current = batches[i];
        if (current && current.batchId === input.batchId) {
          batches[i] = { ...current, applied: true, appliedAtMs: String(tx.authorTimestampMs) };
        }
      }
      return {
        ok: true,
        state: { edits, submitted, batches, preview },
        events: [{ topic: 'copy.applied', payload: { batchId: input.batchId, keys: input.keys } }],
      };
    }

    if (input.action === 'setPreview') {
      if (!input.manifestRef || typeof input.manifestRef !== 'object' || !Array.isArray(input.pages)) {
        return { ok: false, code: 'invalid_preview' };
      }
      preview = {
        manifestRef: input.manifestRef as Record<string, unknown>,
        treeId: typeof input.treeId === 'string' ? input.treeId : null,
        gitSha: typeof input.gitSha === 'string' ? input.gitSha : null,
        checkoutId: typeof input.checkoutId === 'string' && /^[a-f0-9]{64}$/.test(input.checkoutId) ? input.checkoutId : null,
        runnerId: typeof input.runnerId === 'string' && /^runner-[a-f0-9]{64}-[a-f0-9]{32}$/.test(input.runnerId) ? input.runnerId : null,
        builtAt: Number(tx.authorTimestampMs),
        pages: (input.pages as Array<Record<string, unknown>>).slice(0, 64).map(p => ({
          id: String(p.id ?? ''),
          title: String(p.title ?? p.id ?? ''),
          group: String(p.group ?? 'Pages'),
          path: String(p.path ?? `${p.id}.html`),
        })),
      };
      return {
        ok: true,
        state: { edits, submitted, batches, preview },
        events: [{ topic: 'copy.preview', payload: { treeId: preview.treeId, pageCount: preview.pages.length } }],
      };
    }

    return { ok: false, code: 'unknown_action' };
  },

  query(state: CopyEditorState | null | undefined, request: { query?: string } | null | undefined, ctx: CopyEditorQueryContext) {
    if (request != null && request.query !== 'state') return ctx.reject('UNKNOWN_QUERY');
    const edits = state && state.edits
      ? Object.values(state.edits).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      : [];
    const submitted = state && state.submitted
      ? Object.values(state.submitted).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      : [];
    const batches = state && Array.isArray(state.batches) ? state.batches : [];
    const preview = state && state.preview ? state.preview : null;
    return { edits, submitted, batches, preview };
  },
};

// What a page's browsers say went wrong there, as signals to those who look after it (runtime/src/errors.ts).

export const PAGE_ERROR_SIGNAL_TOPIC = 'tendril/page/error';
/** How long a report can be read after it is sent, the most a signal may last. */
export const PAGE_ERROR_TTL_MS = 120_000;

/** A browser's report from `tendril/page/error`. */
export interface PageError {
  id: string;
  at: number;
  receivedAt?: number;
  pageId?: string;
  slug?: string;
  context?: string;
  route?: string;
  version?: number;
  kind: string;
  message: string;
  [key: string]: unknown;
}

const clipStr = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

/** A report as its reader keeps it: known fields only, cut to length. Null when it is none. */
export function normalizePageErrorPayload(
  payload: unknown,
  { pageId, slug, handle, authorId }: { pageId: string; slug?: string; handle?: string | null; authorId: unknown },
): PageError | null {
  if (!payload || typeof payload !== 'object') return null;
  const raw = payload as Record<string, unknown>;
  const message = clipStr(raw.message, 500);
  if (!message) return null;
  const kind = ['error', 'unhandledrejection', 'report'].includes(raw.kind as string) ? (raw.kind as string) : 'error';
  return {
    id: clipStr(raw.id, 80) ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
    receivedAt: Date.now(),
    pageId,
    ...(slug ? { slug } : {}),
    ...(handle ? { handle } : {}),
    ...(authorId ? { authorId: String(authorId).slice(0, 80) } : {}),
    kind,
    message,
    ...(clipStr(raw.source, 300) ? { source: clipStr(raw.source, 300) } : {}),
    ...(Number.isInteger(raw.line) && (raw.line as number) > 0 ? { line: raw.line } : {}),
    ...(Number.isInteger(raw.column) && (raw.column as number) > 0 ? { column: raw.column } : {}),
    ...(clipStr(raw.stack, 1500) ? { stack: clipStr(raw.stack, 1500) } : {}),
    ...(clipStr(raw.context, 200) ? { context: clipStr(raw.context, 200) } : {}),
    ...(clipStr(raw.route, 200) ? { route: clipStr(raw.route, 200) } : {}),
    ...(Number.isInteger(raw.version) ? { version: raw.version as number } : {}),
    ...(clipStr(raw.publication, 128) ? { publication: clipStr(raw.publication, 128) } : {}),
    ...(clipStr(raw.branch, 64) ? { branch: clipStr(raw.branch, 64) } : {}),
    ...(clipStr(raw.userAgent, 180) ? { userAgent: clipStr(raw.userAgent, 180) } : {}),
  };
}

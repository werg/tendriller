import type { ContentReference, LogApplicationSession } from '@chronolog/peer-session';

// Analyze stores the reviewed bytes once with `content.put`. Save reuses that exact reference
// instead of storing a second copy.
type ContentStore = LogApplicationSession['content'];

/** A reviewed photo's identity and where its bytes are kept. */
export interface PhotoSource {
  candidateId: string;
  sha256: string;
  reference: ContentReference;
}

export async function preparePhotoSource(
  session: { logId?: string; applicationId: string; content: Pick<ContentStore, 'put'> },
  { candidate, source, signal }: {
    candidate: { id: string; sha256: string; type: string; blob: Blob };
    source?: PhotoSource | null;
    signal: AbortSignal;
  },
): Promise<PhotoSource> {
  signal.throwIfAborted();
  // A content reference names the store it lives in: on a page log, the log
  const scope = session.logId ?? session.applicationId;
  if (source) {
    if (source.candidateId !== candidate.id || source.sha256 !== candidate.sha256
      || (source.reference as PhotoSource['reference'])?.applicationId !== scope) {
      throw Error('This photo changed while it was being prepared. Pick it again.');
    }
    return source;
  }
  const bytes = new Uint8Array(await candidate.blob.arrayBuffer());
  signal.throwIfAborted();
  // Notes keep encrypted photos only (`addEvidence`), so what `put` answers names its store
  const reference = await session.content.put(bytes, { visibility: 'private', mediaType: candidate.type, signal }) as PhotoSource['reference'];
  signal.throwIfAborted();
  if (reference.applicationId !== scope) throw Error('This photo changed while it was being prepared. Pick it again.');
  return { candidateId: candidate.id, sha256: candidate.sha256, reference };
}

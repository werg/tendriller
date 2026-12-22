// Analyze stores the reviewed bytes once with `content.put`. Save reuses that exact reference
// instead of storing a second copy.
/** @typedef {import('@chronolog/peer-session').LogApplicationSession['content']} ContentStore */
/** A reviewed photo's identity and where its bytes are kept. @typedef {{ candidateId: string, sha256: string, reference: import('@chronolog/peer-session').ContentReference }} PhotoSource */

/**
 * @param {{ logId?: string, applicationId: string, content: Pick<ContentStore, 'put'> }} session
 * @param {{ candidate: { id: string, sha256: string, type: string, blob: Blob }, source?: PhotoSource | null, signal: AbortSignal }} options
 * @returns {Promise<PhotoSource>}
 */
export async function preparePhotoSource(session, { candidate, source, signal }) {
  signal.throwIfAborted();
  // A content reference names the store it lives in: on a page log, the log
  const scope = session.logId ?? session.applicationId;
  if (source) {
    if (source.candidateId !== candidate.id || source.sha256 !== candidate.sha256
      || /** @type {PhotoSource['reference']} */ (source.reference)?.applicationId !== scope) {
      throw Error('This photo changed while it was being prepared. Pick it again.');
    }
    return source;
  }
  const bytes = new Uint8Array(await candidate.blob.arrayBuffer());
  signal.throwIfAborted();
  // Notes keep encrypted photos only (`addEvidence`), so what `put` answers names its store
  const reference = /** @type {PhotoSource['reference']} */ (await session.content.put(bytes, { visibility: 'private', mediaType: candidate.type, signal }));
  signal.throwIfAborted();
  if (reference.applicationId !== scope) throw Error('This photo changed while it was being prepared. Pick it again.');
  return { candidateId: candidate.id, sha256: candidate.sha256, reference };
}

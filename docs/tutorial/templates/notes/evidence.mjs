// Analyze stores the reviewed bytes once with `content.put`. Save reuses that exact reference
// instead of storing a second copy.
export async function preparePhotoSource(session, { candidate, source, signal }) {
  signal.throwIfAborted();
  // A content reference names the store it lives in: on a page log, the log
  const scope = session.logId ?? session.applicationId;
  if (source) {
    if (source.candidateId !== candidate.id || source.sha256 !== candidate.sha256
      || source.reference?.applicationId !== scope) {
      throw Error('This photo changed while it was being prepared. Pick it again.');
    }
    return source;
  }
  const bytes = new Uint8Array(await candidate.blob.arrayBuffer());
  signal.throwIfAborted();
  const reference = await session.content.put(bytes, { mediaType: candidate.type, signal });
  signal.throwIfAborted();
  if (reference.applicationId !== scope) throw Error('This photo changed while it was being prepared. Pick it again.');
  return { candidateId: candidate.id, sha256: candidate.sha256, reference };
}

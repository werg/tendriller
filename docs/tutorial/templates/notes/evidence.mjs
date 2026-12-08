// Analyze stages the reviewed bytes peer-only. Save promotes that exact
// reference instead of encrypting a second copy with a different identity.
export async function preparePhotoSource(session, { candidate, source, signal }) {
  signal.throwIfAborted();
  // A content reference names the store it lives in: on a page log, the log
  const scope = session.logId ?? session.applicationId;
  if (source) {
    if (source.candidateId !== candidate.id || source.sha256 !== candidate.sha256
      || source.reference?.applicationId !== scope) {
      throw Error('This photo changed while it was being prepared. Pick it again.');
    }
    try {
      await session.extensions?.call('attachments.retain', [source.reference], { signal });
    } catch (error) {
      // Peer-only sessions have no mirror, just as on their default content.put. A page log's
      // owner has no such method: its content.put already published the bytes to the log service.
      if (error?.code !== 'EXTENSION_UNKNOWN' && error?.code !== 'LOG_OWNER_METHOD_REFUSED') throw error;
    }
    signal.throwIfAborted();
    return source;
  }
  const bytes = new Uint8Array(await candidate.blob.arrayBuffer());
  signal.throwIfAborted();
  const reference = await session.content.put(bytes, { mediaType: candidate.type, signal });
  signal.throwIfAborted();
  if (reference.applicationId !== scope) throw Error('This photo changed while it was being prepared. Pick it again.');
  return { candidateId: candidate.id, sha256: candidate.sha256, reference };
}

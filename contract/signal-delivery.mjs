// The current SDK puts device addressing inside the v1 envelope. On a
// public log we can narrow delivery before writing to sockets. Preserve
// opaque, digest-addressed and future envelopes for client filtering.
// This is a bandwidth optimization. Authorization stays with the log.
export function forSignalSocket(message, signerHex) {
  if (message.from === signerHex || (message.to != null && message.to !== signerHex)) return false;
  const wire = message.payload;
  const recipient = wire?.v === 1 ? wire.clear?.to : null;
  return typeof recipient !== 'string' || recipient.length <= 64 ||
    recipient.length !== signerHex.length || recipient === signerHex;
}

// Which pushed signals a signal socket hears. Chronolog's relayed signals name their sender and
// recipient by key id (`signalKeyId`: the principal id, 64 hex), and `authorizeSignalWatch` answers
// the listener's own (`signerId`): a socket hears what another key sent to everyone or to it.
// Authorization stays with the log (`signalFor` / `canReadLog` take the whole key, `signerHex`).
/** @param {{ readonly from: string, readonly to?: string | null }} message @param {string} signerId */
export function forSignalSocket(message, signerId) {
  return message.from !== signerId && (message.to == null || message.to === signerId);
}

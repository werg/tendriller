// Reviewed guard values are local draft context, never an application ordering barrier.
/** @typedef {import('@tendriller/core/browser-owner').BrowserPageSession} Session */
/** @typedef {{ operationId: string, command: string, input: unknown, authorTimestampMs?: string | number, reference?: { applicationId: string, author: string } }} Pending */

/** What the page shows of the stock. @typedef {{ stock: { id: string, units: number }[] }} Inventory */

/**
 * @param {{ revision?: unknown, value: Inventory } | null | undefined} snapshot
 * @param {{ from: unknown, to: unknown, units: unknown, expectedSource?: number, expectedDestination?: number, transferId?: string }} input
 * @param {string} operationId
 */
export function transferIntent(snapshot, input, operationId) {
  if (typeof operationId !== 'string' || !operationId) throw Error('Retain a stable operation ID before dispatch');
  const from = String(input.from), to = String(input.to), units = Number(input.units);
  const expectedSource = input.expectedSource ?? snapshot?.value.stock.find(row => row.id === from)?.units;
  const expectedDestination = input.expectedDestination ?? snapshot?.value.stock.find(row => row.id === to)?.units;
  if (!from || !to || from === to || !Number.isSafeInteger(units) || units <= 0 || units > 1_000_000 ||
      !/** @type {number[]} */ ([expectedSource, expectedDestination]).every(value => Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000)) throw Error('Review valid bins, quantity and exact balances');
  return structuredClone({ operationId, command: 'transfer', input: { transferId: input.transferId ?? operationId, from, to, units, expectedSource, expectedDestination }, reviewedRevision: snapshot?.revision ?? null });
}
/**
 * @param {Pick<Session, 'identity'>} session
 * @param {string | null | undefined} author
 */
function isSessionAuthor(session, author) {
  const normalized = author?.toLowerCase();
  if (!normalized) return false;
  const sessionIdentity = /** @type {{ id?: string, publicKey: string }} */ (session.identity);
  const sessionId = /** @type {{ id?: string }} */ (session).id;
  const principal = sessionIdentity.id ?? sessionId ?? session.identity.publicKey;
  return normalized === principal.toLowerCase() || normalized === session.identity.publicKey.toLowerCase();
}
/**
 * @param {Pick<Session, 'applicationId' | 'identity'>} session
 * @param {Pending} pending
 */
export function checkIntentSession(session, pending) {
  const reference = pending.reference;
  if (reference && (reference.applicationId !== session.applicationId || !isSessionAuthor(session, reference.author))) throw Error('Original intent belongs to another application or signer');
  if (typeof pending.operationId !== 'string' || !pending.operationId || pending.command !== 'transfer') throw Error('Retained transfer intent is invalid');
  return pending;
}
/**
 * @param {Pick<Session, 'applicationId' | 'identity' | 'operations' | 'command'>} session
 * @param {Pending} pending
 */
export async function retryIntent(session, pending) {
  checkIntentSession(session, pending);
  const retained = await session.operations.get(pending.operationId);
  const operation = retained ? await session.operations.retry(pending.operationId) : await session.command(pending.command, pending.input,
    { operationId: pending.operationId, ...(pending.authorTimestampMs === undefined ? {} : { authorTimestampMs: BigInt(pending.authorTimestampMs) }) });
  // `retry` answers null only for an ID that `get` just did not find.
  return /** @type {NonNullable<typeof operation>} */ (operation).inspect();
}

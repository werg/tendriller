// Zero-dependency Chronolog log helpers shared by Worker/session modules so they never pull the
// full `@chronolog/peer-session` root barrel (and its eager materializer/kernel/WASM chunks) into
// the Worker's initial static module graph.

/** @typedef {import('@chronolog/peer-session/log-service').DomainLogGenesis} DomainLogGenesis */
/** @typedef {import('@chronolog/peer-session/log-service').LogApplicationSession} LogApplicationSession */
/** A device's 3,904-hex ML-DSA-65 public key (`KeyHex` in Chronolog 0.4). @typedef {LogApplicationSession['publicKeyHex']} KeyHex */
/** @typedef {import('@chronolog/peer-session/log-service').LogPrincipalIdentity} LogPrincipalIdentity */
/** @typedef {Readonly<Record<string, import('@chronolog/peer-session/log-service').LogOwnerAccess>>} OwnerAccess Which attachments may call each owner method. */
/** @typedef {Parameters<LogApplicationSession['importFamilyFacts']>[0][number]} SignedFact */
/** @typedef {ReturnType<NonNullable<LogApplicationSession['session']['authority']>['latest']>['registers']} AuthorityRegisters The authority registers a session folded. */
/**
 * What a caught value may carry (`catch` gives `unknown`): every field is read as if it were missing.
 * @typedef {{ readonly code?: string, readonly status?: number, readonly name?: string, readonly message?: string, readonly cause?: unknown } | null | undefined} Caught
 */

export const ANYONE = '@anyone';
export const PAGE = 'page';
export const SIGNED_IN = '@signed-in';

/** @param {string} accountId */
export const accountSubject = accountId => `acct:${accountId}`;

/**
 * The label of a domain's content: `public`, or the key group it is sealed to.
 * @param {{ readonly privacy?: Partial<DomainLogGenesis['domains'][number]['privacy']> } | undefined} record
 */
export function domainLabel(record) {
  if (record === undefined) return undefined;
  const content = record.privacy?.content;
  return content === 'public' ? 'public' : content?.group;
}

/**
 * @param {unknown} err
 * @returns {err is import('@chronolog/peer-session').QuorumRequiredError}
 */
export function isQuorumRequired(err) {
  return err instanceof Error && /** @type {Error & { code?: string }} */ (err).code === 'AUTHORITY_QUORUM_REQUIRED';
}

/** @param {Uint8Array} bytes */
export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

/** @param {string} hex */
export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/u.test(hex)) {
    throw new Error('INVALID_HEX');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

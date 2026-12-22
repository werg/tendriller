// Zero-dependency Chronolog log helpers shared by Worker/session modules so they never pull the
// full `@chronolog/peer-session` root barrel (and its eager materializer/kernel/WASM chunks) into
// the Worker's initial static module graph.

export const ANYONE = '@anyone';
export const PAGE = 'page';
export const SIGNED_IN = '@signed-in';

export const accountSubject = accountId => `acct:${accountId}`;

export function domainLabel(record) {
  if (record === undefined) return undefined;
  const content = record.privacy?.content;
  return content === 'public' ? 'public' : content?.group;
}

export function isQuorumRequired(err) {
  return err instanceof Error && /** @type {Error & { code?: string }} */ (err).code === 'AUTHORITY_QUORUM_REQUIRED';
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/u.test(hex)) {
    throw new Error('INVALID_HEX');
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

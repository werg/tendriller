// Canonical Chronolog 0.4+ PrincipalId (64-hex) and ML-DSA-65 SigningPublicKeyHex (3904-hex)
// helpers shared across contract/, server/, session/, tools/, and @tendriller/kit.
//
// Design invariant:
// - Every application-level identity (member rosters, command authors, SQL actor(), presence maps,
//   branch routes `pid:<64-hex>`, MCP targets, chat self-filtering) uses a 64-hex PrincipalId.
// - Full 1,952-byte (3,904-hex) ML-DSA-65 public keys belong strictly at cryptographic boundaries
//   (key generation, signature verification, host attestation, and account/agent registration).

import { deviceSubjectOf, principalOfSubject } from '@chronolog/peer-session';
import { bytesToHex, fromBase64Url } from './codec.mjs';

/** 32-byte lowercase hex Chronolog PrincipalId. @typedef {string} PrincipalId */
/** 1,952-byte lowercase hex ML-DSA-65 signing public key. @typedef {string} SigningPublicKeyHex */

export const PRINCIPAL_ID_RE = /^[0-9a-f]{64}$/u;
export const SIGNING_PUBLIC_KEY_HEX_RE = /^[0-9a-f]{3904}$/u;
export const SIGNING_PUBLIC_KEY_B64U_RE = /^[A-Za-z0-9+/_-]{2603,2604}={0,2}$/u;

export const PRINCIPAL_ID_SCHEMA = Object.freeze({
  type: /** @type {const} */ ('string'),
  pattern: '^[0-9a-f]{64}$',
  minLength: 64,
  maxLength: 64,
});

/** Canonical route key pattern: `pid:<64-hex>`, `acct:<id>`, `invite:<id>`, or `link:<id>`. */
export const CANONICAL_ROUTE_KEY_RE = /^(?:pid:[0-9a-f]{64}|(?:acct|invite|link):[A-Za-z0-9_.:-]{1,256})$/u;

/** @param {unknown} value @returns {value is PrincipalId} */
export function isPrincipalId(value) {
  return typeof value === 'string' && PRINCIPAL_ID_RE.test(value);
}

/** @param {unknown} value @returns {value is SigningPublicKeyHex} */
export function isSigningPublicKeyHex(value) {
  return typeof value === 'string' && SIGNING_PUBLIC_KEY_HEX_RE.test(value);
}

/**
 * Normalize a 3,904-hex or 1,952-byte base64url/base64 ML-DSA-65 public key to lowercase hex.
 * Returns null if `value` is not a valid ML-DSA-65 public key.
 * @param {unknown} value
 * @returns {SigningPublicKeyHex | null}
 */
export function normalizeSigningPublicKeyHex(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^[0-9a-f]{3904}$/iu.test(trimmed)) return trimmed.toLowerCase();
  if (SIGNING_PUBLIC_KEY_B64U_RE.test(trimmed)) {
    try {
      const bytes = fromBase64Url(trimmed);
      if (bytes.length !== 1952) return null;
      return bytesToHex(bytes);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Derive or normalize the canonical 64-hex Chronolog PrincipalId from:
 * - an existing 64-hex PrincipalId (case-insensitive),
 * - a 3,904-hex ML-DSA-65 public key, or
 * - a 1,952-byte base64url/base64 ML-DSA-65 public key (at edge ingress).
 * Returns null if the input is not a valid principal identifier or ML-DSA-65 public key.
 * @param {unknown} value
 * @returns {PrincipalId | null}
 */
export function principalIdOf(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^[0-9a-f]{64}$/iu.test(trimmed)) return trimmed.toLowerCase();
  const pkHex = normalizeSigningPublicKeyHex(trimmed);
  if (!pkHex) return null;
  return principalOfSubject(deviceSubjectOf(pkHex));
}

/**
 * Normalize either a 64-hex PrincipalId or a 3,904-hex / base64url ML-DSA-65 public key to lowercase hex.
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeAuthorHex(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^[0-9a-f]{64}$/iu.test(trimmed)) return trimmed.toLowerCase();
  return normalizeSigningPublicKeyHex(trimmed);
}

/**
 * Whether two device identifiers (64-hex PrincipalId, 3,904-hex pubkey, or base64url pubkey)
 * name the exact same Chronolog principal.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function samePrincipal(a, b) {
  const pa = principalIdOf(a);
  if (!pa) return false;
  const pb = principalIdOf(b);
  return pb !== null && pa === pb;
}

/**
 * Return the canonical `pid:<64-hex>`, `acct:<id>`, `invite:<id>`, or `link:<id>` route key.
 * Rejects legacy `pk:` / `account:` prefixes unless `acceptLegacy` is explicitly true (only for
 * reading historical registers).
 * @param {string} key
 * @param {{ readonly acceptLegacy?: boolean }} [options]
 * @returns {string | null}
 */
export function canonicalRouteKey(key, { acceptLegacy = false } = {}) {
  if (typeof key !== 'string') return null;
  const trimmed = key.trim();
  if (trimmed.startsWith('pid:')) {
    const id = principalIdOf(trimmed.slice(4));
    return id && /^[0-9a-f]{64}$/iu.test(trimmed.slice(4)) ? `pid:${id}` : null;
  }
  if (trimmed.startsWith('acct:')) {
    const rest = trimmed.slice(5);
    return rest.length >= 1 && rest.length <= 256 ? `acct:${rest}` : null;
  }
  if (trimmed.startsWith('invite:') || trimmed.startsWith('link:')) {
    return CANONICAL_ROUTE_KEY_RE.test(trimmed) ? trimmed : null;
  }
  if (acceptLegacy) {
    if (trimmed.startsWith('account:')) {
      const rest = trimmed.slice('account:'.length);
      return rest.length >= 1 && rest.length <= 256 ? `acct:${rest}` : null;
    }
    if (trimmed.startsWith('pk:')) {
      const id = principalIdOf(trimmed.slice(3));
      return id ? `pid:${id}` : null;
    }
  }
  return null;
}

export declare const KEY_ENVELOPE_ALGORITHM: 'ML-KEM-768/HKDF-SHA256/AES-256-GCM';
export interface KeyEnvelope { readonly v: 1; readonly alg: typeof KEY_ENVELOPE_ALGORITHM; readonly enc: string; readonly ct: string }
export declare function sealKeyBytes(publicKey: string, plaintext: Uint8Array, domain: string, context: string): Promise<KeyEnvelope>;
/** Returns owned plaintext bytes. The caller must clear them when finished. */
export declare function openKeyBytes(privateKey: Uint8Array, publicKey: string, value: KeyEnvelope | string, domain: string, context: string): Promise<Uint8Array>;
export declare function sealKeyEnvelope(publicKey: string, payload: unknown, domain: string, context: string): Promise<KeyEnvelope>;
export declare function openKeyEnvelope(privateKey: Uint8Array, publicKey: string, value: KeyEnvelope | string, domain: string, context: string): Promise<unknown>;

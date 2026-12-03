export declare const SIGNING_PUBLIC_KEY_BYTES: 1952;
export declare const SIGNATURE_BYTES: 3309;
export declare const WRAP_PUBLIC_KEY_BYTES: 1216;
export declare const WRAP_ENCAPSULATED_KEY_BYTES: 1120;
export declare const WRAP_ALGORITHM: 'XWing-HKDF-SHA256-A256GCM';
export declare function bytesToHex(bytes: Uint8Array): string;
export declare function hexToBytes(hex: string): Uint8Array;
export declare function base64url(bytes: Uint8Array): string;
export declare function unbase64url(value: string): Uint8Array;
export declare function signingPublicKey(seed: Uint8Array): Uint8Array;
export declare function signBytes(seed: Uint8Array, message: Uint8Array, context: string): Uint8Array;
export declare function verifyBytes(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array, context: string): boolean;
export declare function generateWrapKeys(seed?: Uint8Array): { publicKey: string; privateKey: Uint8Array };
export interface WrapEnvelope { v: 1; alg: typeof WRAP_ALGORITHM; enc: string; iv: string; ct: string }
export declare function sealWrapPayload(publicKeyHex: string, payload: unknown, context: string): Promise<WrapEnvelope>;
export declare function openWrapPayload(privateKey: Uint8Array, publicKeyHex: string, envelope: string | WrapEnvelope, context: string): Promise<unknown>;
export declare function sealWrapBytes(publicKeyHex: string, bytes: Uint8Array, context: string): Promise<WrapEnvelope>;
export declare function openWrapBytes(privateKey: Uint8Array, publicKeyHex: string, envelope: string | WrapEnvelope, context: string): Promise<Uint8Array>;

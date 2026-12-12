export declare function forSignalSocket(
  message: { readonly from: string, readonly to?: string | null, readonly payload?: unknown },
  signerHex: string,
): boolean;

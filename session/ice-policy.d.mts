export declare const ICE_REFRESH_MARGIN_MS: number;
export declare const ICE_RETRY_MS: number;

/** The host's `peers/ice` answer, checked. */
export interface IceAnswer {
  readonly configuration: RTCConfiguration;
  readonly turn: boolean;
  readonly sfuAvailable: boolean;
  readonly expiresAtMs: number;
  readonly mediaQuota: Record<string, unknown> | null;
}

export interface IcePolicyStatus {
  /** Fresh TURN credentials are in the configuration dials use. */
  readonly turn: boolean;
  /** The deployment has the call SFU and the owner's plan includes it. */
  readonly sfuAvailable: boolean;
  readonly expiresAtMs: number | null;
  readonly mediaQuota: Record<string, unknown> | null;
  /** Why the host's policy could not be fetched (dials then use STUN without TURN). */
  readonly error: { readonly code: 'ICE_POLICY_UNAVAILABLE'; readonly cause: string; readonly message: string } | null;
}

export interface IcePolicy {
  /** The configuration for the next dial (the mesh's `peers.ice`). */
  ice(): Promise<RTCConfiguration>;
  refresh(): Promise<RTCConfiguration>;
  status(): IcePolicyStatus;
  onChange(listener: (status: IcePolicyStatus) => void): () => void;
}

export declare function parseIceAnswer(body: unknown, now?: number): IceAnswer;
export declare function createIcePolicy(options: {
  fetchIce: () => Promise<unknown>;
  now?: () => number;
  refreshMarginMs?: number;
  retryMs?: number;
}): IcePolicy;
/** The page origin's `peers/ice` fetch. */
export declare function pageIceFetch(base: string | URL, fetch?: typeof globalThis.fetch): () => Promise<unknown>;

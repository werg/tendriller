/**
 * A bounded, local description of an authenticated peer:
 * - `agent`: a page agent, with its public handle (without "@") when known;
 * - `own-device`: another device signed in to the viewer's own account, with a short safe label when known;
 * - `member`: another admitted member, with its host-verified email when known;
 * - `unknown`: no description.
 */
export interface TransportPeer {
  readonly role: 'agent' | 'own-device' | 'member' | 'unknown';
  readonly handle: string | null;
  readonly label: string | null;
  readonly email: string | null;
  /** Whether the signed page membership makes this peer an administrator; null when not described. */
  readonly administrator: boolean | null;
}
export type TransportPeerDescription =
  | { readonly role: 'agent'; readonly handle?: string | null; readonly administrator?: boolean | null }
  | { readonly role: 'own-device'; readonly label?: string | null; readonly administrator?: boolean | null }
  | { readonly role: 'member'; readonly email?: string | null; readonly administrator?: boolean | null };
/** One direct link of this device to another member of the page log. */
export interface TransportDiagnosticConnection {
  readonly link: number;
  /** Who is on the other end, from the local `describePeer` lookup; `unknown` without one. Never the key. */
  readonly peer: TransportPeer;
  /** `direct` once connected; `relay` when the direct attempt failed (the peer stays on the page's relay); `unknown` while connecting. */
  readonly kind: 'direct' | 'relay' | 'unknown';
  /** Why a relay link fell back from direct, when known. Always null otherwise. */
  readonly reason: 'direct_failed' | 'direct_timeout' | null;
}
export interface TransportDiagnosticReport {
  readonly protocol: 'tendriller.transport-diagnostics.v1';
  /** `unavailable` when the page's owner serves no direct links. */
  readonly state: 'available' | 'unavailable' | 'closed';
  /** `connected` while any link is direct, `connecting` while one is being opened, `disconnected` otherwise. */
  readonly phase: 'unknown' | 'connecting' | 'connected' | 'disconnected' | 'unavailable' | 'closed';
  /** Members this device has a direct link to; null before the first read. */
  readonly authenticatedPeers: number | null;
  readonly limited: boolean;
  readonly error: 'timed_out' | 'invalid_diagnostics' | 'read_failed' | null;
  readonly connections: readonly TransportDiagnosticConnection[];
}
/** The page's session: its owner serves the links (`rtc.links`, pushed as `{ topic: 'rtc' }`) and the signed admission state that names them. */
export interface TransportDiagnosticSource {
  readonly extensions?: {
    call(name: string, args?: readonly unknown[]): Promise<unknown>;
    subscribe(listener: (notice: unknown) => void): () => void;
  };
}
export interface TransportDiagnosticOptions {
  readonly signal?: AbortSignal;
  /** Local read deadline in milliseconds (1–30000, default 5000). */
  readonly timeoutMs?: number;
  /** Describes an authenticated signing key (agent, own device or member), or null. Evaluated locally on each status read. */
  readonly describePeer?: (peerId: string) => TransportPeerDescription | null | undefined;
}
export interface TransportDiagnostics {
  status(): TransportDiagnosticReport;
  /** Coalesced, bounded local read. Never invokes host requests or peer negotiation. */
  refresh(): Promise<TransportDiagnosticReport>;
  onChange(listener: (report: TransportDiagnosticReport) => void): () => void;
  /** Detaches observation; never closes the participant or its links. */
  close(): void;
}
export interface RuntimeTransport extends Pick<TransportDiagnostics, 'status' | 'refresh' | 'onChange'> {
  /** Register this page's session once. No session or network is opened. */
  install(session: TransportDiagnosticSource): void;
}

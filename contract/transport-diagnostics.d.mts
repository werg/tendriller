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
/** One direct link of this device to another member of the page log (the page's peer mesh). */
export interface TransportDiagnosticConnection {
  readonly link: number;
  /** Who is on the other end, from the local `describePeer` lookup; `unknown` without one. Never the key. */
  readonly peer: TransportPeer;
  /**
   * Why the link is held: a ring `neighbour` of the mesh, a member of a topic `group` this device
   * joined (a shared window), a link this device `requested` (a call), or one the peer asked for (`accepted`).
   */
  readonly via: readonly ('neighbour' | 'group' | 'requested' | 'accepted')[];
}
export interface TransportDiagnosticReport {
  readonly protocol: 'tendriller.transport-diagnostics.v2';
  /** `unavailable` when the page's session runs no peer mesh. */
  readonly state: 'available' | 'unavailable' | 'closed';
  /** `connected` while any link is open, `disconnected` otherwise. */
  readonly phase: 'unknown' | 'connected' | 'disconnected' | 'unavailable' | 'closed';
  /** Members this device has a direct link to; null before the first read. */
  readonly authenticatedPeers: number | null;
  readonly limited: boolean;
  readonly error: 'invalid_diagnostics' | 'read_failed' | null;
  readonly connections: readonly TransportDiagnosticConnection[];
}
/** The page's session: its peer mesh's links (`peers`) and the owner's signed admission state that names them. */
export interface TransportDiagnosticSource {
  readonly peers?: {
    readonly enabled: boolean;
    list(): readonly { readonly peer: string; readonly reasons: readonly string[] }[];
    onChange(listener: (peers: readonly { readonly peer: string; readonly reasons: readonly string[] }[]) => void): () => void;
  };
  readonly extensions?: {
    call(name: string, args?: readonly unknown[]): Promise<unknown>;
    subscribe(listener: (notice: unknown) => void): () => void;
  };
}
export interface TransportDiagnosticOptions {
  readonly signal?: AbortSignal;
  /** Describes an authenticated signing key (agent, own device or member), or null. Evaluated locally on each status read. */
  readonly describePeer?: (peerId: string) => TransportPeerDescription | null | undefined;
}
export interface TransportDiagnostics {
  status(): TransportDiagnosticReport;
  /** Local read. Never invokes host requests or peer negotiation. */
  refresh(): Promise<TransportDiagnosticReport>;
  onChange(listener: (report: TransportDiagnosticReport) => void): () => void;
  /** Detaches observation; never closes the participant or its links. */
  close(): void;
}
export interface RuntimeTransport extends Pick<TransportDiagnostics, 'status' | 'refresh' | 'onChange'> {
  /** Register this page's session once. No session or network is opened. */
  install(session: TransportDiagnosticSource): void;
}

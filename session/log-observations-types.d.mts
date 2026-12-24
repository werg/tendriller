// The shapes verified observations take (see log-observations.mjs). Types only.
import type { JsonValue } from '@chronolog/peer-session';
import type { LogSource, LogSourceRule } from '@chronolog/peer-session/log-service';

/** What an export covers: one topic's state at a JSON path, its program's answer to a query, or a proved page program. */
export type ObservationProjection =
  | { readonly kind: 'json-path'; readonly topic: string; readonly path: readonly (string | number)[] }
  | { readonly kind: 'query'; readonly topic: string; readonly input: JsonValue }
  | { readonly kind: 'page-sequence'; readonly program: unknown };

export interface PageExport {
  readonly name: string;
  readonly domain: string;
  readonly projection: ObservationProjection;
  readonly evidence?: 'proof';
}

export interface PageConnection {
  readonly name: string;
  readonly source: string;
  readonly domain: string | null;
  readonly projection: ObservationProjection;
}

export interface PageConsent {
  readonly name: string;
  readonly export: string;
  readonly to: '*' | readonly string[];
  readonly quorum?: number;
}

export interface PageVerdict {
  readonly id: string;
  readonly source: string;
  readonly domain: string;
  readonly projection: ObservationProjection;
  readonly result: { readonly present: boolean; readonly value: JsonValue };
  readonly coverage: { readonly count: number; readonly digest: string };
  readonly evidence: 'replay' | 'page-proof' | 'attested' | 'shown';
  readonly consent?: PageConsent | null;
}

/** A declared export: `{ name, topic, query }` or `{ name, topic, path? }`, in the topic's domain unless `domain` names another. */
export interface ObservationExportDeclaration {
  readonly name: string;
  readonly topic?: string;
  readonly query?: unknown;
  readonly path?: readonly (string | number)[];
  readonly domain?: string;
  readonly projection?: ObservationProjection;
  /** `'proof'` (a page program only): shared only with a proof, never by replay. */
  readonly evidence?: 'proof';
  /** The pages it may go to (its consent on the log): `'*'`, `'self'` or page log ids. */
  readonly to?: string | readonly string[] | null;
  /** How many members attest it (a page program over a key-group domain). */
  readonly quorum?: number | null;
  /** Where this page's devices deliver it by themselves after a change: `'self'` or page log ids. */
  readonly deliver?: string | readonly string[] | null;
}

/** What a receiving page expects of a source, and where its page lives. */
export interface ObservationConnectionDeclaration {
  readonly name: string;
  /** The source page's 64-hex log id. */
  readonly source: string;
  /** The source page's address (`https://…/`): followed when given. */
  readonly page?: string | null;
  /** The source domain (default `app`, a page's own topics); `null` takes the result from any domain of the source. */
  readonly domain?: string | null;
  readonly topic?: string;
  readonly query?: unknown;
  readonly path?: readonly (string | number)[];
  readonly projection?: ObservationProjection;
}

/** A page's declaration of verified observations (a template's domain.mjs `observations`, or tendril.json "observations"). */
export interface ObservationsDeclaration {
  readonly exports?: readonly ObservationExportDeclaration[];
  readonly connections?: readonly ObservationConnectionDeclaration[];
  /** Install the outbox (an administrator; a public page): `true` for the page's default public domain, or a domain. */
  readonly outbox?: boolean | string;
}

/** What a verification established, as plain JSON. */
export type ObservationVerdict = Pick<PageVerdict, 'id' | 'source' | 'domain' | 'projection' | 'result' | 'evidence'> & {
  readonly consent: PageConsent | null;
  readonly coverage: Pick<PageVerdict['coverage'], 'count' | 'digest'>;
};

/** A delivery the follower refused. */
export interface RejectedObservation { readonly certificate: string; readonly error: string }

/** A connection's state on this device, with the deliveries the follower refused. */
export interface ObservationState {
  readonly status: 'verified' | 'behind' | 'incomparable' | 'pending' | 'conflict';
  readonly source: string;
  readonly certificate?: string;
  readonly result?: { readonly present: boolean; readonly value: JsonValue };
  readonly coverage?: { readonly count: number; readonly digest: string };
  readonly evidence?: PageVerdict['evidence'];
  readonly consent?: PageConsent | null;
  readonly rejected: readonly RejectedObservation[];
}

/** One poll of a followed source page; `delivered` is null when the follower just started. */
export interface FollowedObservations { readonly name: string; readonly delivered: number | null; readonly rejected: readonly RejectedObservation[] }

/** A shared packet: its certificate id, source and result, and the packet itself as text. */
export interface SharedObservation {
  readonly name: string;
  readonly certificate: string;
  readonly source: string;
  readonly result: { readonly present: boolean; readonly value: JsonValue };
  /** Serialized observation/shown packet text. */
  readonly packet: string;
}

/** `evidence`: how a result is shared; what the export allows when unset. */
export interface ObservationEvidenceOptions { readonly evidence?: 'proof' | 'replay' | 'attested' }

/** The `observations.*` and `outbox.*` owner methods. */
export type ObservationMethods = {
  'observations.exports'(): Promise<readonly PageExport[]>;
  'observations.defineExport'(spec: ObservationExportDeclaration): Promise<PageExport>;
  'observations.withdrawExport'(name: string): Promise<void>;
  'observations.share'(name: string, options?: ObservationEvidenceOptions): Promise<SharedObservation>;
  'observations.verify'(packet: string): Promise<ObservationVerdict>;
  'observations.receive'(packet: string): Promise<ObservationVerdict>;
  'observations.connect'(connection: ObservationConnectionDeclaration): Promise<PageConnection & { readonly page: string | null }>;
  'observations.disconnect'(name: string): Promise<void>;
  'observations.connections'(): Promise<readonly (PageConnection & { readonly page: string | null; readonly following: boolean })[]>;
  'observations.get'(name: string): Promise<ObservationState>;
  'observations.evidence'(): Promise<readonly ObservationVerdict[]>;
  'observations.follow'(name: string): Promise<FollowedObservations>;
  'observations.show'(domain: string, rows: readonly { readonly path: readonly (string | number)[]; readonly taker: readonly (string | number)[] | null; readonly entry?: string }[], options?: { readonly as?: string }): Promise<string | null>;
  'observations.setSource'(name: string, source: LogSourceRule | null, options?: { readonly for?: string }): Promise<void>;
  'observations.sources'(): Promise<readonly LogSource[]>;
  'outbox.install'(domain?: string): Promise<{ readonly domain: string }>;
  'outbox.send'(name: string, target: string, options?: ObservationEvidenceOptions): Promise<{ readonly id: string }>;
  'observations.consent'(name: string, to: string | readonly string[] | null | undefined, options?: { readonly quorum?: number }): Promise<PageConsent>;
  'observations.attest'(name: string): Promise<{ readonly name: string; readonly statement: string }>;
  'observations.withdrawConsent'(name: string): Promise<{ readonly withdrawn: string }>;
  'observations.consentOf'(name: string): Promise<PageConsent | null>;
  'observations.witnesses'(name: string): Promise<unknown>;
  'observations.attachProof'(name: string, bundle: unknown): Promise<ObservationVerdict>;
  'observations.configure'(declaration: ObservationsDeclaration | null | undefined): Promise<{ readonly ok: true }>;
  'outbox.deliveries'(target?: string): Promise<readonly unknown[]>;
};

/** The owner extensions for `observations.*` and `outbox.*` (served by `pageOwnerExtensions`). */
export interface ObservationExtensions {
  readonly methods: Partial<ObservationMethods>;
  readonly access: Partial<Readonly<Record<keyof ObservationMethods, 'read' | 'write' | 'admin'>>>;
  subscribe(emit: (message: { readonly topic: 'observations' }) => void): () => void;
  readonly ready: Promise<void>;
  close(): Promise<void>;
}

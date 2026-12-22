// The shapes verified observations take (see log-observations.mjs). Types only.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { JsonValue } from '@chronolog/peer-session';

type Observations = LogApplicationSession['observations'];
type Outbox = LogApplicationSession['outbox'];
type PageVerdict = Awaited<ReturnType<Observations['verify']>>;
type PageConsent = Awaited<ReturnType<Observations['consent']>>;
type PageExport = Awaited<ReturnType<Observations['defineExport']>>;
type PageConnection = Awaited<ReturnType<Observations['connect']>>;

/** What an export covers: one topic's state at a JSON path, its program's answer to a query, or a proved page program. */
export type ObservationProjection = PageExport['projection'];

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

/** What a receiving page expects of a source, and where its page lives (to follow its outbox). */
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

/** What a verification established, as plain JSON: Chronolog's verdict without the covered fact ids. */
export type ObservationVerdict = Pick<PageVerdict, 'id' | 'source' | 'domain' | 'projection' | 'result' | 'evidence' | 'consent'> & {
  /** How many signed facts the certificate covers, and their digest. */
  readonly coverage: Pick<PageVerdict['coverage'], 'count' | 'digest'>;
};

/** A delivery the follower refused. */
export interface RejectedObservation { readonly certificate: string; readonly error: string }

/** A connection's state on this device, with the deliveries the follower refused. */
export type ObservationState = Awaited<ReturnType<Observations['get']>> & { readonly rejected: readonly RejectedObservation[] };

/** One poll of a followed source page; `delivered` is null when the follower just started. */
export interface FollowedObservations { readonly name: string; readonly delivered: number | null; readonly rejected: readonly RejectedObservation[] }

/** A shared packet: its certificate id, source and result, and the packet itself as text. */
export interface SharedObservation {
  readonly name: string;
  readonly certificate: string;
  readonly source: string;
  readonly result: { readonly present: boolean; readonly value: JsonValue };
  /** `chronolog-page-observation-packet/v1` JSON: verify it with `verifyPageObservation` or at `/verify/`. */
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
  'outbox.install'(domain?: string): Promise<{ readonly domain: string }>;
  'outbox.send'(name: string, target: string, options?: ObservationEvidenceOptions): ReturnType<Outbox['send']>;
  'observations.consent'(name: string, to: string | readonly string[] | null | undefined, options?: { readonly quorum?: number }): Promise<PageConsent>;
  'observations.attest'(name: string): Promise<{ readonly name: string; readonly statement: string }>;
  'observations.withdrawConsent'(name: string): Promise<{ readonly withdrawn: string }>;
  'observations.consentOf'(name: string): Promise<PageConsent | null>;
  'observations.witnesses'(name: string): ReturnType<Observations['proofWitnesses']>;
  'observations.attachProof'(name: string, bundle: unknown): Promise<ObservationVerdict>;
  'observations.configure'(declaration: ObservationsDeclaration | null | undefined): Promise<{ readonly ok: true }>;
  'outbox.deliveries'(target?: string): ReturnType<Outbox['deliveries']>;
};

/** The owner extensions for `observations.*` and `outbox.*` (served by `pageOwnerExtensions`). */
export interface ObservationExtensions {
  /** Empty for a session without page observations. */
  readonly methods: Partial<ObservationMethods>;
  readonly access: Partial<Readonly<Record<keyof ObservationMethods, 'read' | 'write' | 'admin'>>>;
  subscribe(emit: (message: { readonly topic: 'observations' }) => void): () => void;
  /** Resolves once the declaration is applied and stored connections follow again. */
  readonly ready: Promise<void>;
  close(): Promise<void>;
}

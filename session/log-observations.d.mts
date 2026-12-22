import type { LogApplicationSession } from '@chronolog/peer-session/log-service';

/** A projection of one topic: its state at a JSON path, or its program's answer to a query. */
export type ObservationProjection =
  | { readonly kind: 'json-path'; readonly topic: string; readonly path: readonly (string | number)[] }
  | { readonly kind: 'query'; readonly topic: string; readonly input: unknown };

/** A declared export: `{ name, topic, query }` or `{ name, topic, path? }`, in the topic's domain unless `domain` names another. */
export interface ObservationExportDeclaration {
  readonly name: string;
  readonly topic?: string;
  readonly query?: unknown;
  readonly path?: readonly (string | number)[];
  readonly domain?: string;
  readonly projection?: ObservationProjection;
}

/** What a receiving page expects of a source, and where its page lives (to follow its outbox). */
export interface ObservationConnectionDeclaration {
  readonly name: string;
  /** The source page's 64-hex log id. */
  readonly source: string;
  /** The source page's address (`https://…/`): followed when given. */
  readonly page?: string | null;
  /** The source domain (default `app`, a page's own topics); `null` expects a proof. */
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

/** What a verification established. */
export interface ObservationVerdict {
  /** The certificate id (`cas:sha256-…`). */
  readonly id: string;
  /** The source log id. */
  readonly source: string;
  /** The source domain the facts came from (`null` for a proof). */
  readonly domain: string | null;
  readonly projection: unknown;
  readonly result: { readonly present: boolean; readonly value: unknown };
  /** How many signed facts the certificate covers, and their digest. */
  readonly coverage: { readonly count: number; readonly digest: string };
  readonly evidence: 'replay' | 'sequence-proof';
}

/** A connection's state on this device. */
export interface ObservationState {
  readonly name: string;
  readonly source: string;
  readonly status: 'verified' | 'behind' | 'incomparable' | 'pending' | 'conflict';
  readonly result: { readonly present: boolean; readonly value: unknown } | null;
  readonly certificate: string | null;
  readonly evidence: 'replay' | 'sequence-proof' | null;
  readonly coverage: { readonly count: number; readonly known: number } | null;
  /** Deliveries the follower refused (`{ certificate, error }`). */
  readonly rejected: readonly { readonly certificate: string; readonly error: string }[];
}

/** A shared packet: its certificate id, source and result, and the packet itself as text. */
export interface SharedObservation {
  readonly name: string;
  readonly certificate: string;
  readonly source: string;
  readonly result: { readonly present: boolean; readonly value: unknown };
  /** `chronolog-page-observation-packet/v1` JSON: verify it with `verifyPageObservation` or at `/verify/`. */
  readonly packet: string;
}

/** The owner extensions for `observations.*` and `outbox.*` (served by `pageOwnerExtensions`). */
export interface ObservationExtensions {
  readonly methods: Readonly<Record<string, (...args: any[]) => unknown>>;
  readonly access: Readonly<Record<string, 'read' | 'write' | 'admin'>>;
  subscribe(emit: (message: { readonly topic: 'observations' }) => void): () => void;
  /** Resolves once the declaration is applied and stored connections follow again. */
  readonly ready: Promise<void>;
  close(): Promise<void>;
}

export declare function observationExtensions(app: LogApplicationSession, options?: {
  readonly declared?: ObservationsDeclaration | null;
  /** The device store the session was opened over (connections keep their page address there). */
  readonly store?: { get(key: string): Promise<Uint8Array | null>; put(key: string, value: Uint8Array): Promise<void> } | null;
  /** The fetch a follower reads source pages with (credentials are always omitted). */
  readonly fetch?: typeof fetch;
  /** How often a follower polls its source page (default 60 000 ms; 0: only on `observations.follow`). */
  readonly followIntervalMs?: number;
  /** Returns the pinned sequence verifier's bytes. */
  readonly verifier?: (() => Promise<any>) | null;
  readonly attestWindowMs?: number;
}): ObservationExtensions;

/** A page address as a follower reads it: `https://…/` (or loopback `http://`), without query or fragment. */
export declare function observationPageUrl(raw: string | URL): string;
/** A declared export as `{ name, domain, projection }`. */
export declare function normalizeObservationExport(app: LogApplicationSession, raw: ObservationExportDeclaration): { readonly name: string; readonly domain: string; readonly projection: ObservationProjection };
/** The page log's default public domain (where an outbox can live), or null on a private page. */
export declare function publicDomainOf(genesis: { readonly domains: readonly { readonly domain: string; readonly label: string; readonly isDefaultDomain?: boolean }[] }): string | null;

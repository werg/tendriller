export type BroadcastKind = 'upgrade' | 'security' | 'maintenance' | 'deprecation' | 'announcement';
export type BroadcastSeverity = 'info' | 'recommended' | 'urgent' | 'critical';
export type BroadcastAudience = 'agents' | 'mcp' | 'page_owners' | 'page_all' | 'dashboard';
export type BroadcastActionKind = 'upgrade_dependencies' | 'republish_page' | 'reload_tabs' | 'read_advisory';
export interface BroadcastPublicKey {
  kid: string;
  alg: 'ML-DSA-65';
  /** Canonical lowercase hex encoding of the 1,952-byte public key. */
  publicKey: string;
}
export interface BroadcastPrivateKey extends BroadcastPublicKey {
  /** Canonical lowercase hex encoding of the 32-byte private seed. */
  seed: string;
}
export interface BroadcastAction {
  kind: BroadcastActionKind;
  packages?: Record<string, string>;
  release_manifest_url?: string;
  requires_republish?: boolean;
  requires_tab_reload?: boolean;
}
export interface BroadcastMatch {
  packages?: Record<string, string>;
  core_release?: string;
  runtime_ids?: string[];
  runtime_id_not_in?: string[];
  published_before?: number;
  agentless_only?: boolean;
}
export interface BroadcastPayload {
  schema_version: 1;
  id: string;
  seq: number;
  issuer: string;
  kind: BroadcastKind;
  severity: BroadcastSeverity;
  audiences: BroadcastAudience[];
  title: string;
  summary: string;
  body: string;
  docs_url: string | null;
  action: BroadcastAction | null;
  match: BroadcastMatch | null;
  dismissible: boolean;
  created_at: number;
  expires_at: number | null;
  superseded_by: string | null;
}
export interface BroadcastSignature {
  alg: 'ML-DSA-65';
  kid: string;
  sig: string;
}
export interface SignedBroadcast {
  payload: BroadcastPayload;
  signature: BroadcastSignature;
}
export interface BroadcastInput {
  kind: BroadcastKind;
  severity: BroadcastSeverity;
  audiences: BroadcastAudience[];
  title: string;
  summary: string;
  body?: string;
  docs_url?: string | null;
  action?: BroadcastAction | null;
  match?: BroadcastMatch | null;
  dismissible?: boolean;
  expires_at?: number | string | null;
  superseded_by?: string | null;
}
export interface ClientVersions {
  core?: string;
  tools?: string;
  chronolog?: string;
  node?: string;
  kit?: string;
  packages?: Record<string, string>;
}
export interface BroadcastMatchContext {
  audience?: BroadcastAudience;
  audiences?: readonly BroadcastAudience[];
  versions?: ClientVersions;
  coreRelease?: string;
  runtimeId?: string | null;
  runtimeVersion?: string | null;
  publishedAt?: number | null;
  activeAgents?: number | null;
  now?: number;
}
export interface BroadcastMatchResult {
  matched: boolean;
  reasons: string[];
}
export interface BroadcastVerificationResult {
  valid: boolean;
  reason?: string;
  kid?: string;
}
export interface BroadcastFeedResult {
  notModified: boolean;
  etag: string | null;
  issuer: string;
  keys: BroadcastPublicKey[];
  latest_seq: number;
  broadcasts: SignedBroadcast[];
  verified: SignedBroadcast[];
  rejected: Array<{ item: unknown; reason?: string }>;
}
export interface ChangelogEntry {
  slug: string;
  date: string;
  category: 'feature' | 'deprecation' | 'breaking' | 'security';
  core_version: string;
  title: string;
  summary: string;
  body: string;
  docs_url: string;
  sunset_at: string | null;
  supersedes: string | null;
  broadcast_id: string | null;
  broadcast_severity: BroadcastSeverity | null;
}
export interface ChangelogResponse {
  schema_version: 1;
  issuer: string;
  core_release: string;
  latest_date: string | null;
  changelog_md_url: string;
  sunsetting_policy: Record<string, unknown>;
  entries: ChangelogEntry[];
}

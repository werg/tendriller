export type Submission = { action: string; text: string; revision: number };
export type Entry = {
  key: string;
  version: string;
  sha256?: string;
  treeRoot?: string;
  manifestHash?: string;
  urls?: string[];
  commitSha: string;
};
export type Candidate = {
  entries: Entry[];
  source: string;
  version: string;
  digest: string;
  run: string;
  revision: number;
};
export type State = {
  policy: string;
  enabled: boolean;
  revision: number;
  next: number;
  staged: Record<string, Candidate>;
  production: Record<string, Candidate>;
  os: Record<string, Candidate>;
  revoked: Record<string, boolean>;
  registry?: string;
  live?: string;
};
export const products: string[],
  repositories: Record<string, [string, string, string]>,
  actions: Record<string, [string, string, ...string[]]>,
  policy: string;
export function audience(base: string, event: Submission): string;
export function hash(value: unknown): string;
export function initial(): State;
export function advance(
  before: State,
  event: Submission & { run: string; attempt: number; sha: string; at: number }
): {
  state: State;
  writes: { product: string; stream: string; value: Candidate }[];
  id: string;
  proof?: Record<string, unknown>;
};
/** A release manifest's entries, source commit, digest and version, checked for `product`. */
export declare function candidate(text: string, product: string): { entries: any[]; source: string; digest: string; version: string };

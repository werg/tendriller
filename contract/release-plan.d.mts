export type Submission = { action: string; text: string; plan?: string; revision: number };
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
  plan?: { id: string; host: string; packages: string; os: string; status: string; revision: number };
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
  event: Submission & { run: string; attempt: number; sha: string; at: number; observed?: string },
  pins: Record<string, string>
): {
  state: State;
  writes: { product: string; stream: string; value: Candidate }[];
  id: string;
  proof?: Record<string, unknown>;
};

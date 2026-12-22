export declare function findSourceCommit(options: {
  readonly sha: string | null;
  readonly domains: readonly string[];
  readonly pull: (domain: string, cursor: string, limit: number) => Promise<{ readonly entries: readonly any[]; readonly next: string; readonly more: boolean }>;
  readonly entry: (domain: string, factId: string) => Promise<any>;
  readonly state: { get(key: string): any; set(key: string, value: unknown): unknown };
  readonly pages?: number;
}): Promise<{ readonly status: 'found'; readonly raw: string } | { readonly status: 'reading' | 'missing' }>;

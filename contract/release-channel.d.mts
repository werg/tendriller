export interface ReleaseChannelSource {
  readonly logId: string;
  readonly logUrl: string;
  readonly viewName?: string;
  readonly domain?: string;
  readonly authPolicy?: 'quorum' | 'observation';
  readonly expectedCadenceMs?: number;
}

export declare function normalizeReleaseChannelSource(value: unknown): Readonly<Required<ReleaseChannelSource>> | null;

export interface ContentBatchItem {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
}

export interface ContentBatchApplication {
  readonly content: {
    readonly store: { put(bytes: Uint8Array, options: object): Promise<unknown> };
    put(bytes: Uint8Array, options: object): Promise<unknown>;
  };
  readonly session: { publishContent(roots: readonly string[]): Promise<unknown> };
}

/** Store `items` as the application's content and put them on the host together; the references, in order. */
export declare function putContentBatch(
  app: ContentBatchApplication,
  items: readonly ContentBatchItem[],
  options: { readonly visibility: 'public' } | { readonly visibility: 'private'; readonly group?: string; readonly deduplicate: true },
): Promise<unknown[]>;

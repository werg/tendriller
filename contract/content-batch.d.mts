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

/** How a page's source is stored: public only on a log with nothing private, else private under the source domain's group. */
export declare function sourceContentOptions(privateLog: boolean, label?: string | null):
  { readonly visibility: 'public' } | { readonly visibility: 'private'; readonly group?: string; readonly deduplicate: true };

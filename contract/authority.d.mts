/** Public control records: canonical bytes carried as lowercase hex. */
export interface AuthorityRecord { readonly record: string }
export declare function authorityRecord(bytes: Uint8Array): AuthorityRecord;
export declare function authorityRecordBytes(value: unknown, limit?: number): Uint8Array;

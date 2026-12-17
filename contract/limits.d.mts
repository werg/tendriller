export declare const RESOURCE_LIMITS: Readonly<{
  file_bytes: number; page_bytes: number; files_per_publication: number; path_characters: number;
}>;
export declare const QUOTA_WARNING_HEADER: 'X-Tendril-Quota-Warning';
export declare const LIMIT_EVENT: 'tendril:limit';
export declare const QUOTA_WARNING_EVENT: 'tendril:quota-warning';
export declare const LIMIT_BROADCAST_CHANNEL: 'tendril:limits';
export declare const HARD_LIMIT_CODES: ReadonlySet<string>;
export declare const TRANSIENT_LIMIT_CODES: ReadonlySet<string>;

export interface ClassifiedLimit {
  readonly code: string;
  readonly message: string;
  readonly kind: 'hard-quota' | 'rate-limit';
  readonly transient: boolean;
  readonly scope: 'account' | 'page' | 'principal' | 'global';
  readonly metric: string | null;
  readonly used: number | null;
  readonly limit: number | null;
  readonly resetsAt: string | null;
  readonly retryAfterMs: number | null;
  readonly actionUrl: string | null;
}

export interface QuotaWarning {
  readonly level: number;
  readonly scope: string;
  readonly metric: string;
  readonly used: number;
  readonly limit: number;
  readonly pct: number;
  readonly resetsAt: string | null;
  readonly actionUrl: string;
}

export declare function classifyLimitError(
  input: unknown,
  options?: { status?: number; headers?: Headers | Record<string, string | null | undefined> | null },
): ClassifiedLimit | null;

export declare function formatQuotaWarning(warning: {
  level: number;
  metric: string;
  used: number;
  limit: number;
  pct: number;
  resetsAt?: string | null;
  scope?: string;
  actionUrl?: string | null;
}): string;

export declare function parseQuotaWarning(headerValue: string | null | undefined): QuotaWarning | null;

export type LimitNoticeInput = Partial<ClassifiedLimit> | Partial<QuotaWarning>;

export declare function formatLimitNotice(
  info: LimitNoticeInput | null | undefined,
  options?: { isOwner?: boolean; warning?: boolean },
): { title: string; body: string; actionLabel: string | null; actionUrl: string | null };

export declare function reportPlatformLimit(limit: ClassifiedLimit | null | undefined): void;
export declare function reportQuotaWarning(warning: QuotaWarning | null | undefined): void;

export declare const FEEDBACK_FORMAT = 'chronolog-feedback/v1';
export declare const FEEDBACK_KINDS: readonly ['bug', 'ux', 'dx', 'performance', 'feature'];
export declare const FEEDBACK_SEVERITIES: readonly ['low', 'medium', 'high', 'blocker'];
export declare const FEEDBACK_STATUSES: readonly ['open', 'triaged', 'resolved', 'wontfix'];
export declare const FEEDBACK_ID_RE: RegExp;
export declare const FEEDBACK_TOOL_SCHEMA: {
  readonly type: 'object';
  readonly properties: Record<string, unknown>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
};
export interface FeedbackRecord {
  format: typeof FEEDBACK_FORMAT;
  id: string;
  status: 'open' | 'triaged' | 'resolved' | 'wontfix';
  kind: (typeof FEEDBACK_KINDS)[number];
  severity: (typeof FEEDBACK_SEVERITIES)[number];
  title: string;
  description: string;
  tool: string | null;
  command: string | null;
  page: string | null;
  errorCode: string | null;
  repro: string | null;
  tags: string[];
  surface: string;
  author: string | null;
  context: Record<string, unknown>;
  createdAt: number;
  createdAtIso: string;
}
export declare function newFeedbackId(): string;
export declare function normalizeFeedbackReport(
  raw: unknown,
  options?: { surface?: string; author?: string | null; context?: Record<string, unknown>; now?: number },
): FeedbackRecord;

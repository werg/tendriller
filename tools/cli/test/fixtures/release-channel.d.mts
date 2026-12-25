export function releaseChannelFixture(viewName?: string, options?: { sandbox?: unknown }): Promise<{
  source: { logId: string; logUrl: string; viewName: string };
  publish(entries: Record<string, unknown>): Promise<{ cutTimeMs: number }>;
  serveAt(cutTimeMs: number): void;
  tamper(): void;
  fetch: typeof fetch;
}>;

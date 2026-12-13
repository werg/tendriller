export interface TestMigration { name: string; queries: string[] }
export interface TestHostTraffic {
  readonly httpRequests: number;
  readonly requestBodyBytes: number;
}
/** Initialize fresh test storage in the Cloudflare Vitest pool. Never a production API. */
export declare function initializeTestService(migrations: TestMigration[]): Promise<void>;
export declare function createTestPage(options?: { application?: { id: string }; lifetime?: 'ad_hoc' | 'resident' }): Promise<{
  api(method: string, path: string, body?: unknown): Promise<Response>;
  ownerApi(method: string, path: string, body?: unknown): Promise<Response>;
  asset(path?: string): Promise<Response>;
  /** Real Worker HTTP traffic through this fixture; excludes synthetic setup. */
  readonly hostTraffic: TestHostTraffic;
  participant(): Promise<{ account: string; api(method: string, path: string, body?: unknown): Promise<Response> }>;
  advance(milliseconds: number): Promise<void>;
  /** Restarts the real Durable Object after a forced abort, retaining its persistent store. */
  restart(): Promise<void>;
}>;

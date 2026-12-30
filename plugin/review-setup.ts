// Review fixture setup. Page creation itself is the central workspace helper's job: it retains the exact private
// creation intent (a stable random application ID) before the host is asked, finds the granted page only by that
// exact ID, and never creates a second page after an uncertain reply. The fixture only names its slug and title.
import type { openWorkspace } from '@tendriller/tools/workspace';

/** The fixture's one page. Central workspace page creation, grants and intents are all keyed by this slug. */
export const REVIEW_SLUG = 'review';

export type Workspace = Awaited<ReturnType<typeof openWorkspace>>;

/** Create or resume the fixture's one page through the central workspace helper; no name-based recovery exists here. */
export const createReviewPage = (
  workspace: Pick<Workspace, 'createPage'>,
  name: string,
  options?: Parameters<Workspace['createPage']>[2],
) => workspace.createPage(REVIEW_SLUG, { name }, options);

/** The linked account's OAuth grant (tendrils:create) registers this workspace's shared public key; no owner identity is supplied. */
export async function registerAgentThroughMcp(
  origin: string,
  accessToken: string,
  command: string,
  { fetch: fetcher = globalThis.fetch }: { fetch?: typeof fetch } = {},
): Promise<{ token: string } & Record<string, unknown>> {
  const response = await fetcher(origin + '/mcp', {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
    headers: { Authorization: 'Bearer ' + accessToken, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'manage', arguments: { command } } }),
  });
  const body = await response.json().catch(() => null) as {
    error?: unknown;
    result?: { isError?: boolean; structuredContent?: { exitCode?: number; stdout?: string } };
  } | null;
  const ran = body?.result?.structuredContent;
  if (!response.ok || body?.error || body?.result?.isError || ran?.exitCode !== 0 || !ran.stdout) throw Error('The linked account refused to register the agent');
  return JSON.parse(ran.stdout) as { token: string } & Record<string, unknown>;
}

// The Worker needs a base URL for pageApiBase. The workspace URL stays private.
export const publicReviewConfiguration = (page: { applicationId: string; pageUrl: string }): { applicationId: string; page_url: string } => ({
  applicationId: page.applicationId,
  page_url: new URL('/', page.pageUrl).href,
});

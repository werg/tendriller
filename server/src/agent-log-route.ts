/**
 * The page log for a granted agent, addressed by page identity instead of by the page's own host:
 * `/api/agent/pages/<id>/log/<method>`, on the service origin and on the bare pages domain
 * (`tendriller.site`). An agent's network often allows named hosts only, and every page has a host
 * of its own (`<id>.tendriller.site`), so without this address such an agent could create a page
 * and then never read a message on it.
 *
 * What it is not: a second way in for a browser. The bare pages domain is shared by every page's
 * subdomain, whose code could set a cookie for it, so a call there carries the agent's Bearer token
 * or nothing: cookies are dropped, no answer sets one or allows another origin, and no page
 * content is served there. The host holds what it holds on the page's own origin (signed facts and
 * ciphertext); the agent keeps its keys and reads a private page on its own machine.
 */
import { LOG_SERVICE_METHODS } from '@chronolog/peer-session/log-service';
import type { Env } from './env';
import { isLoopbackOrigin } from './accounts/local-auth';
import { isBranchPreview, publicBase } from './urls';

const AGENT_LOG_PATH = /^\/api\/agent\/pages\/[a-z2-7]{12}\/log\/[A-Za-z][A-Za-z-]{0,63}(?:\/[A-Za-z]{1,64})?$/u;
/** Calls the page's log answers without its object. `openLog` opens the log through that object, as `log/page` reads from it. */
const LOG_CALLS: ReadonlySet<string> = new Set([...LOG_SERVICE_METHODS.filter(method => method !== 'openLog'), 'capabilities', 'getBlob']);

/** Whether `rest` (what follows `/api/agent/pages/<id>/`) is a page-log call the Worker answers itself. */
export function isAgentLogCall(rest: string): boolean {
  return rest.startsWith('log/') && LOG_CALLS.has(rest.slice('log/'.length));
}

/** The one path shape the bare pages domain answers; every other path there still redirects to the service origin. */
export function isAgentLogPath(pathname: string): boolean {
  return AGENT_LOG_PATH.test(pathname);
}

/**
 * Where a granted agent reaches this page's log without the page's host, in the order to try them:
 * the bare pages domain, then the service origin. `log/page` names them, so a client never probes
 * for an address an older or self-hosted service does not answer.
 */
export function agentLogUrls(env: Env, id: string): string[] {
  const service = publicBase(env), path = `/api/agent/pages/${id}/log`;
  const pages = env.PAGE_BASE_DOMAIN?.toLowerCase(), host = new URL(service).hostname.toLowerCase();
  // A preview, a loopback host, or a service that lives under its own pages domain has no bare domain of its own
  const apex = pages && !isLoopbackOrigin(service) && !isBranchPreview(env) && host !== pages && !host.endsWith(`.${pages}`);
  return [...(apex ? [`https://${pages}${path}`] : []), `${service}${path}`];
}

/** An answer on the bare pages domain: data for the caller that holds the token, never a document or a cross-origin read. */
export function agentLogApexResponse(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const name of [...headers.keys()]) if (name.startsWith('access-control-')) headers.delete(name);
  headers.delete('Set-Cookie');
  headers.set('Cache-Control', 'no-store');
  headers.set('Content-Security-Policy', "default-src 'none'; sandbox; frame-ancestors 'none'");
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('X-Content-Type-Options', 'nosniff');
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

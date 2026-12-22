// How a hosted source tool reaches the pages an application builds on (contract/source-upstreams.mjs).
// Requests are an anonymous visitor's: a page on this service answers through this Worker's own
// router, under the rules any visitor meets; another service over HTTPS, never through a redirect.
import type { UpstreamContext } from '../../contract/source-upstreams.mjs';
import type { Env } from './env';
import { HttpError } from './http';
import { hostedReducerSandbox } from './mcp-log-session';
import { isPrivateOrForbiddenHost } from './upstream-hints';
import { parsePageHostLabel, publicBase } from './urls';

export async function withHostedUpstreams<T>(env: Env, ctx: { waitUntil(promise: Promise<unknown>): void }, run: (context: UpstreamContext) => Promise<T>): Promise<T> {
  const sandbox = hostedReducerSandbox();
  const service = new URL(publicBase(env));
  const reach = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init.headers);
    headers.delete('Cookie');
    headers.delete('Authorization');
    const request = new Request(url, { method: init.method ?? 'GET', headers, redirect: 'manual', ...(init.body == null ? {} : { body: init.body }), ...(init.signal ? { signal: init.signal } : {}) });
    if (url.origin === service.origin || parsePageHostLabel(url, env)) return (await import('./router')).route(request, env, ctx as ExecutionContext);
    if (url.protocol !== 'https:' || isPrivateOrForbiddenHost(url.hostname, false)) throw new HttpError(400, 'forbidden_upstream_host', 'Upstream host is not permitted.');
    const response = await fetch(request);
    if (response.status >= 300 && response.status < 400) throw new HttpError(409, 'upstream_unreachable', `${url.host} redirects. Use the page's own address.`);
    return response;
  };
  try { return await run({ fetch: reach, sandbox }); } finally { sandbox.dispose(); }
}

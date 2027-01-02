// The approval window (`GET /passkey/approve`): where somebody's passkey signs what a page asks of it, such as a
// payment on a verified page (docs/VERIFIED_PAGES.md). The page opens it in a click and gets a signature, never
// the key. What it shows is read from the bytes that are signed, by code that this host signs with its release
// like every platform file, and so is the document itself (contract/approval-document.ts, `tendril verify`).
//
// Its passkey belongs to its hostname. With `APPROVAL_HOST` set, pages open the one on that host (webcat-host.ts),
// where nothing else runs; without, this one on the service's origin. No page's code ever runs on either.
import { APPROVAL_DOCUMENT, APPROVAL_HEADERS, approvalPolicy } from "../../contract/approval-document.ts";
import { WAICT_HEADER } from "../../contract/waict.ts";
import type { Env } from "./env";
import { waictPolicy } from "./waict";

/** Serve the window's document. It works only by itself, opened by the page that asks. */
export function approvalWindow(req: Request, env: Env): Response {
  if (req.method !== "GET" && req.method !== "HEAD") return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  return new Response(req.method === "HEAD" ? null : APPROVAL_DOCUMENT, { headers: {
    ...APPROVAL_HEADERS,
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": approvalPolicy(`${new URL(req.url).origin}/_tendril/sdk/`),
    [WAICT_HEADER]: waictPolicy(env),
  } });
}

/**
 * The OAuth redirect of a page connecting to Namlu (Namlu's pages protocol, section 2), served at
 * `<page origin>/_tendril/namlu/callback`. It is the same static document on every host: no
 * sign-in, no page lookup and nothing from the request in the HTML. Its script hands its own address
 * to the page that started the sign-in: over `BroadcastChannel("namlu")`, or, when the window cannot
 * close (a full-page redirect), through this tab's `sessionStorage` before returning to the page.
 * With a `state` that begins with `next.` it waits for the page's answer first: where the window goes
 * on, such as Namlu's screen for an allowance.
 */
export const NAMLU_CALLBACK_PATH = "/_tendril/namlu/callback";

export const NAMLU_CALLBACK_SCRIPT = `(function () {
  var message = { type: "namlu", url: location.href };
  var state = new URLSearchParams(location.search).get("state") || "";
  function leave() {
    window.close();
    setTimeout(function () {
      var to = "/";
      try {
        sessionStorage.setItem("namlu", JSON.stringify(message));
        var saved = sessionStorage.getItem("namlu:return");
        var url = saved && new URL(saved, location.origin);
        if (url && url.origin === location.origin) to = url.href;
      } catch (error) {}
      location.replace(to);
    }, 300);
  }
  try {
    var channel = new BroadcastChannel("namlu");
    if (state.indexOf("next.") === 0) {
      document.querySelector("p").textContent = "One moment.";
      channel.onmessage = function (event) {
        var next = event.data;
        if (!next || next.type !== "namlu-next" || next.state !== state) return;
        channel.close();
        if (/^https?:/.test(next.url)) location.replace(next.url);
        else leave();
      };
      channel.postMessage(message);
      setTimeout(leave, 30000);
      return;
    }
    channel.postMessage(message);
    channel.close();
  } catch (error) {}
  leave();
})();`;

let policy: Promise<string> | undefined;
/** `script-src` names this one script by hash: nothing else on the page may run or load. */
function contentSecurityPolicy(): Promise<string> {
  return policy ??= crypto.subtle.digest("SHA-256", new TextEncoder().encode(NAMLU_CALLBACK_SCRIPT)).then(digest =>
    `default-src 'none'; script-src 'sha256-${btoa(String.fromCharCode(...new Uint8Array(digest)))}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
}

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Connecting</title></head><body><p>Returning to your page. You can close this window.</p><script>${NAMLU_CALLBACK_SCRIPT}</script></body></html>`;

export async function namluCallback(req: Request): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  return new Response(req.method === "HEAD" ? null : HTML, { headers: {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": await contentSecurityPolicy(),
  } });
}

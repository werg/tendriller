import { createPeersClient } from "../../contract/peers.mjs";
import type { HostServices } from "../../contract/index.mjs";
import type { TendrilConfig } from "./types";

/** Explicit page-host operations. Constructing this object performs no I/O. */
export function createPageHost(cfg: TendrilConfig): HostServices {
  const request: HostServices["request"] = async (path, options = {}) => {
    let decoded: string;
    try { decoded = decodeURIComponent(path.split("?", 1)[0]); } catch { throw new TypeError("Invalid service path"); }
    if (!decoded || path.includes("#") || /[?#\\]/.test(decoded) || decoded.startsWith("/") ||
        decoded.split("/").some(part => !part || part === "." || part === "..") || /^[a-z]+:/i.test(decoded))
      throw new TypeError("Service requests require a relative path");
    const response = await fetch(cfg.base + "_tendril/" + path, {
      method: options.method || "GET", credentials: "same-origin", cache: "no-store", redirect: "manual", signal: options.signal,
      headers: { ...(options.body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    if (response.type === "opaqueredirect") throw Object.assign(new Error("Your sign-in expired. Sign in to sync this page."), { code: "session_expired", status: 401 });
    // Error bodies may be proxy HTML or plain text; never let them surface as a JSON SyntaxError.
    const text = await response.text().catch(() => "");
    let result: any = null;
    try { result = text ? JSON.parse(text) : null; } catch { /* Not JSON. */ }
    if (!response.ok) throw Object.assign(new Error(result?.error?.message || `Service operation failed (${response.status})`), {
      code: result?.error?.code || "service_error", status: response.status,
    });
    if (result === null && text) throw Object.assign(new Error("The host answered with a non-JSON body"), { code: "invalid_host_response", status: response.status });
    return result;
  };
  return Object.freeze({
    request,
    peers: createPeersClient({ base: new URL(cfg.base + "_tendril", location.href).href, request, applicationId: cfg.application.id, initialBootstrap: cfg.peerBootstrap }),

  });
}

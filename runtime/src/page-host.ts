import type { HostServices } from "../../contract/index.ts";
import { classifyLimitError, parseQuotaWarning, QUOTA_WARNING_HEADER, reportPlatformLimit, reportQuotaWarning } from "../../contract/limits.ts";
import type { TendrilConfig } from "./types";

/** Explicit page-host operations. Constructing this object performs no I/O. */
export function createPageHost(cfg: TendrilConfig): HostServices {
  const request: HostServices["request"] = async (path, options = {}) => {
    let decoded: string;
    try { decoded = decodeURIComponent(path.split("?", 1)[0] ?? ""); } catch { throw new TypeError("Invalid service path"); }
    if (!decoded || path.includes("#") || /[?#\\]/.test(decoded) || decoded.startsWith("/") ||
        decoded.split("/").some(part => !part || part === "." || part === "..") || /^[a-z]+:/i.test(decoded))
      throw new TypeError("Service requests require a relative path");
    const response = await fetch(cfg.base + "_tendril/" + path, {
      method: options.method || "GET", credentials: "same-origin", cache: "no-store", redirect: "manual", signal: options.signal,
      headers: { ...(options.body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const warnRaw = response.headers?.get?.(QUOTA_WARNING_HEADER);
    if (warnRaw) {
      const warning = parseQuotaWarning(warnRaw);
      if (warning) reportQuotaWarning(warning);
    }
    if (response.type === "opaqueredirect") throw Object.assign(new Error("Your sign-in expired. Sign in to sync this page."), { code: "session_expired", status: 401 });
    // Error bodies may be proxy HTML or plain text; never let them surface as a JSON SyntaxError.
    const text = await response.text().catch(() => "");
    let result: unknown = null; // the host's JSON, in the shape the caller asked for
    try { result = text ? JSON.parse(text) : null; } catch { /* Not JSON. */ }
    if (!response.ok) {
      const refusal = (result as { error?: { code?: string; message?: string } } | null)?.error;
      const classified = classifyLimitError(result, { status: response.status, headers: response.headers });
      if (classified?.kind === "hard-quota") reportPlatformLimit(classified);
      throw Object.assign(new Error(classified?.message || refusal?.message || `Service operation failed (${response.status})`), {
        code: classified?.code || refusal?.code || "service_error",
        status: response.status,
        ...(classified ? { limit: classified, transient: classified.transient, ...(classified.retryAfterMs ? { retryAfterMs: classified.retryAfterMs } : {}) } : {}),
      });
    }
    if (result === null && text) throw Object.assign(new Error("The host answered with a non-JSON body"), { code: "invalid_host_response", status: response.status });
    return result as never;
  };
  return Object.freeze({ request });
}

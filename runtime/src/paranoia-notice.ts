// In-page notice for a viewer whose account prefers paranoid pages (docs/design/PARANOID_MODE.md).
//
// The host puts `{ notice: trades }` into this viewer's own navigated document
// (`__TENDRIL__.paranoia`) when their preference is on and the page is not paranoid, so a page
// load makes no extra request. The runtime takes it out of the configuration at start, so
// `tendril.config` never carries it. A dismissible notice names what the page trades for speed;
// on the viewer's own page it says how to turn paranoid mode on. Nothing is written to any log,
// and the dismissal stays in this browser. The notice lives in a closed shadow root: page code
// cannot read it casually, though page code runs in the same document and can observe layout.
import type { ParanoiaNotice } from "../../contract/index.mjs";
import type { TendrilConfig } from "./types";

interface ViewerParanoia { owner: boolean; trades: readonly string[] }

const TRADE_TEXT: Record<string, string> = {
  "admin-snapshots": "trusts administrators' snapshots without checking them",
  "verify-snapshots": "shows other members' snapshots before checking them",
  "auto-admits-devices": "admits signed-in devices automatically",
  "agent-auto-admit": "admits the owner's agents automatically",
  "keyrings": "lets passkeys admit devices",
  "hosted-mcp": "lets a hosted assistant act through the service",
  "unmetered-code": "runs page code without a fuel limit",
};

/** The notice text for a page's trades, e.g. "This page trusts … and admits …". */
export function paranoiaNoticeText(view: ViewerParanoia): string {
  const parts = view.trades.map(trade => TRADE_TEXT[trade]).filter(Boolean);
  const list = parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  const lead = list ? `This page ${list}.` : "This page is not in paranoid mode.";
  return view.owner
    ? `${lead} Turn on paranoid mode in Devices and access, or run: tendril page paranoid <slug> on.`
    : `${lead} You prefer paranoid pages; this one is not.`;
}

const dismissKey = (base: string) => `tendriller:paranoia-dismissed:${base}`;

/** Take the host's notice out of `cfg` and show it after load, unless it was dismissed here. */
export function scheduleParanoiaNotice(cfg: TendrilConfig): void {
  const paranoia: ParanoiaNotice | undefined = cfg.paranoia;
  try { delete cfg.paranoia; } catch { /* A frozen configuration keeps it. */ }
  if (!paranoia || !Array.isArray(paranoia.notice)) return;
  if (typeof document === "undefined" || typeof addEventListener !== "function") return;
  const view = { owner: cfg.viewerRole === "owner", trades: paranoia.notice.filter(trade => typeof trade === "string") };
  const run = () => { try { showParanoiaNotice(view, cfg.base); } catch { /* No notice. */ } };
  if (document.readyState === "complete") setTimeout(run, 0);
  else addEventListener("load", () => setTimeout(run, 0), { once: true });
}

function showParanoiaNotice(view: ViewerParanoia, base: string): void {
  try { if (localStorage.getItem(dismissKey(base)) === "1") return; } catch { /* No storage: show it. */ }
  const holder = document.createElement("div");
  const root = holder.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = `:host{all:initial}.n{position:fixed;inset:auto 12px 12px 12px;z-index:2147483646;max-width:36rem;margin:0 auto;display:flex;gap:.75rem;align-items:flex-start;padding:.75rem 1rem;border-radius:10px;font:14px/1.4 system-ui,sans-serif;background:#fff7e6;color:#3d2a00;border:1px solid #e0b252;box-shadow:0 4px 16px rgba(0,0,0,.15)}@media (prefers-color-scheme:dark){.n{background:#3a2c0c;color:#ffe9b8;border-color:#8a6a1f}}p{margin:0;flex:1}button{font:inherit;background:transparent;color:inherit;border:1px solid currentColor;border-radius:6px;padding:.15rem .6rem;cursor:pointer}`;
  const box = document.createElement("div");
  box.className = "n";
  box.setAttribute("role", "status");
  const text = document.createElement("p");
  text.textContent = paranoiaNoticeText(view);
  const close = document.createElement("button");
  close.type = "button";
  close.textContent = "Dismiss";
  close.addEventListener("click", () => {
    holder.remove();
    try { localStorage.setItem(dismissKey(base), "1"); } catch { /* Shown again next visit. */ }
  });
  box.append(text, close);
  root.append(style, box);
  document.body.append(holder);
}

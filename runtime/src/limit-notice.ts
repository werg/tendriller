// Platform-wide limit & quota-warning banner in a closed shadow root.
//
// Listens for hard quota events (`tendril:limit`) and proactive 80%/95% quota warnings
// (`tendril:quota-warning`) emitted from either the tab or a same-origin Worker (via
// BroadcastChannel). Hard quotas surface immediately to every viewer with reset timing and
// local-first guidance (plus a Manage Plan link for the owner); 80%/95% warnings surface
// only to the page owner, deduplicated per level per day in sessionStorage.
import {
  formatLimitNotice,
  LIMIT_BROADCAST_CHANNEL,
  LIMIT_EVENT,
  PAGE_GONE_EVENT,
  pageGoneText,
  QUOTA_WARNING_EVENT,
  type ClassifiedLimit,
  type LimitNoticeInput,
  type QuotaWarning,
} from "../../contract/limits.mjs";
import type { TendrilConfig } from "./types";

export interface LimitNoticeHandle {
  showLimit(limit: ClassifiedLimit): void;
  showWarning(warning: QuotaWarning): void;
  dispose(): void;
}

const warnDismissKey = (base: string, metric: string, level: number) =>
  `tendriller:quota-warn:${base}:${metric}:${level}`;

export function installLimitNotice(cfg: TendrilConfig): LimitNoticeHandle {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { showLimit() {}, showWarning() {}, dispose() {} };
  }
  const isOwner = cfg.viewerRole === "owner";
  const managementUrl = new URL(cfg.base + "_tendril/manage", location.href).href;
  let holder: HTMLDivElement | null = null;
  let activeKind: "hard" | "warning" | "gone" | null = null;
  let activeKey = "";

  const removeBanner = () => {
    holder?.remove();
    holder = null;
    activeKind = null;
    activeKey = "";
  };

  const render = (kind: "hard" | "warning" | "gone", key: string, info: LimitNoticeInput | "page" | "log", onDismiss?: () => void) => {
    // A deleted page has no quota to speak of
    if ((activeKind === "hard" && kind === "warning") || (activeKind === "gone" && kind !== "gone")) return;
    if (activeKind === kind && activeKey === key && holder?.isConnected) return;
    removeBanner();
    const copy = typeof info === "string" ? { title: "", body: pageGoneText(info), actionLabel: null, actionUrl: null }
      : formatLimitNotice(info, { isOwner, warning: kind === "warning" });
    const el = document.createElement("div");
    const root = el.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    const hardCss = kind !== "warning"
      ? ".n{background:#fef2f2;color:#7f1d1d;border-color:#fca5a5}@media (prefers-color-scheme:dark){.n{background:#3b1414;color:#fecaca;border-color:#991b1b}}"
      : ".n{background:#fff7e6;color:#3d2a00;border-color:#e0b252}@media (prefers-color-scheme:dark){.n{background:#3a2c0c;color:#ffe9b8;border-color:#8a6a1f}}";
    style.textContent = `:host{all:initial}.n{position:fixed;inset:12px 12px auto 12px;z-index:2147483647;max-width:42rem;margin:0 auto;display:flex;gap:.75rem;align-items:flex-start;padding:.75rem 1rem;border-radius:10px;border:1px solid;font:14px/1.4 system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.22)}${hardCss}.copy{flex:1;min-width:0}strong{display:block;font-weight:600;margin-bottom:.15rem}p{margin:0}.acts{display:flex;gap:.5rem;align-items:center;flex-shrink:0}a,button{font:inherit;font-size:13px;background:transparent;color:inherit;border:1px solid currentColor;border-radius:6px;padding:.2rem .6rem;cursor:pointer;text-decoration:none;white-space:nowrap}`;
    const box = document.createElement("div");
    box.className = "n";
    box.setAttribute("role", kind !== "warning" ? "alert" : "status");
    const copyWrap = document.createElement("div");
    copyWrap.className = "copy";
    const title = document.createElement("strong");
    title.textContent = copy.title;
    const body = document.createElement("p");
    body.textContent = copy.body;
    copyWrap.append(...(copy.title ? [title] : []), body);
    const acts = document.createElement("div");
    acts.className = "acts";
    if (copy.actionLabel && copy.actionUrl) {
      const link = document.createElement("a");
      link.href = copy.actionUrl === "/_tendril/manage" ? managementUrl : new URL(copy.actionUrl, location.href).href;
      link.textContent = copy.actionLabel;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      acts.append(link);
    }
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "Dismiss";
    close.addEventListener("click", () => {
      removeBanner();
      onDismiss?.();
    });
    acts.append(close);
    box.append(copyWrap, acts);
    root.append(style, box);
    const mount = () => {
      if (!el.isConnected) (document.body ?? document.documentElement)?.append(el);
    };
    if (document.body) mount();
    else window.addEventListener("DOMContentLoaded", mount, { once: true });
    holder = el;
    activeKind = kind;
    activeKey = key;
  };

  const showLimit = (limit: ClassifiedLimit) => {
    if (!limit || limit.kind !== "hard-quota") return;
    render("hard", `${limit.code}:${limit.metric ?? ""}`, limit);
  };

  const showWarning = (warning: QuotaWarning) => {
    if (!isOwner || !warning || !warning.metric) return;
    const dismissKey = warnDismissKey(cfg.base, warning.metric, warning.level);
    try { if (sessionStorage.getItem(dismissKey) === "1") return; } catch { /* ignore */ }
    render("warning", `${warning.metric}:${warning.level}`, warning, () => {
      try { sessionStorage.setItem(dismissKey, "1"); } catch { /* ignore */ }
    });
  };

  const onGoneEvent = (ev: Event) => {
    const what = (ev as CustomEvent<unknown>).detail === "log" ? "log" : "page";
    render("gone", what, what);
  };
  const onLimitEvent = (ev: Event) => showLimit((ev as CustomEvent<ClassifiedLimit>).detail);
  const onWarnEvent = (ev: Event) => showWarning((ev as CustomEvent<QuotaWarning>).detail);
  window.addEventListener(LIMIT_EVENT, onLimitEvent);
  window.addEventListener(QUOTA_WARNING_EVENT, onWarnEvent);
  window.addEventListener(PAGE_GONE_EVENT, onGoneEvent);

  let channel: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel === "function") {
      channel = new BroadcastChannel(LIMIT_BROADCAST_CHANNEL);
      channel.addEventListener("message", ev => {
        const msg = ev.data;
        if (msg?.type === LIMIT_EVENT) showLimit(msg.detail);
        else if (msg?.type === QUOTA_WARNING_EVENT) showWarning(msg.detail);
      });
    }
  } catch { channel = null; }

  return {
    showLimit,
    showWarning,
    dispose() {
      window.removeEventListener(LIMIT_EVENT, onLimitEvent);
      window.removeEventListener(QUOTA_WARNING_EVENT, onWarnEvent);
      window.removeEventListener(PAGE_GONE_EVENT, onGoneEvent);
      try { channel?.close(); } catch {}
      channel = null;
      removeBanner();
    },
  };
}

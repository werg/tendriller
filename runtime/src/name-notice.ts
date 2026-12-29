// First-connect name notice (docs/MEMBERSHIP.md "Names").
//
// The first time a signed-in person's device is a member of a page, an inline, non-blocking notice
// says how others see them there: "You'll appear here as Ada Lovelace · Edit · Stay anonymous ·
// Keep". The name already rode with the join (session/log-names.mjs); answering the notice in any
// way (keeping it, editing it, staying anonymous) records the choice for this page and account on
// the host, so it is never shown again on that page for that account. Edit opens an inline field;
// saving updates the name everywhere, or with "Only on this page" here only. Agents, visitors
// without an account and guests (whose line comes with their first write) see no notice. The
// notice lives in its own shadow root, so page styles neither hide nor restyle it; it is open (the page
// could answer the same `name.*` methods itself, so there is nothing to protect), which lets
// assistive technology and tests reach it. A page that asks itself (`tendril.hostUi.configure({
// nameNotice: "page" })`, host-ui.ts) gets no notice.

import type { HostUiView } from "./host-ui";

type Call = (name: string, args: unknown[]) => Promise<unknown>;

/** What `name.state` answers (session/log-names.mjs `PageNameState`). */
export interface NameNoticeState {
  mode: "member" | "guest" | "visitor" | "agent";
  signedIn: boolean;
  name: string | null;
  suggested: string | null;
  choice: string | null;
  acknowledged: boolean;
  alias: string;
}

/** Whether the first-connect notice shows for this state. */
export function showsNameNotice(state: Partial<NameNoticeState> | null | undefined): boolean {
  return state?.mode === "member" && state.signedIn === true && state.acknowledged === false;
}

const MAX_NAME = 64;
// eslint-disable-next-line no-control-regex
const validName = (name: string) => name.length > 0 && name.length <= MAX_NAME && name.trim().length > 0 && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(name);

// The page's design-system tokens (`--ds-*`, docs/tutorial/shared/ui/design.mjs) reach into the shadow
// root; the fallbacks are the design system's own defaults, for a page that does not adopt it
const STYLE = `:host{font:15px/1.5 var(--ds-font,system-ui,sans-serif);color:var(--ds-ink,#14201b)}
.n{position:fixed;inset:auto 12px max(var(--tendril-notice-bottom,12px),env(safe-area-inset-bottom)) 12px;z-index:2147483645;max-width:38rem;margin:0 auto;display:flex;flex-wrap:wrap;gap:.15rem .35rem;align-items:center;min-height:2.75rem;padding:.45rem .6rem .45rem .95rem;border-radius:var(--ds-r,14px);background:var(--ds-surface,#fff);color:var(--ds-ink,#14201b);border:1px solid var(--ds-line,#e3e8e5);box-shadow:var(--ds-shadow,0 6px 20px rgba(15,26,21,.10))}
@media (max-width:52rem){.n{bottom:max(var(--tendril-notice-bottom,calc(var(--tendril-utility-height,0px) + var(--tendril-utility-inset-bottom,0px) + 22px)),env(safe-area-inset-bottom))}}
@media (prefers-color-scheme:dark){.n{background:var(--ds-surface,#161d1a);color:var(--ds-ink,#eef3f0);border-color:var(--ds-line,#26332d)}}
p{margin:0;flex:1 1 13rem}.lead{color:var(--ds-muted,#5b6b63)}
button{font:inherit;font-size:.84rem;font-weight:600;min-height:2rem;padding:.3rem .7rem;border:0;border-radius:9px;background:transparent;color:var(--ds-muted,#5b6b63);cursor:pointer}
button:hover{background:var(--ds-surface-2,rgba(20,32,27,.06));color:var(--ds-ink,#14201b)}
button.primary{background:var(--ds-accent,#146c4a);color:var(--ds-on-accent,#fff)}button.primary:hover{background:var(--ds-accent-hover,#0f583c);color:var(--ds-on-accent,#fff)}
button:focus-visible,input:focus-visible{outline:2px solid var(--ds-ring,var(--ds-accent,#146c4a));outline-offset:2px}
form{display:flex;flex-wrap:wrap;gap:.35rem .5rem;align-items:center;width:100%}
input[type=text]{flex:1 1 11rem;min-width:8rem;min-height:2rem;padding:.2rem .65rem;border:1px solid var(--ds-line-strong,#c9d3ce);border-radius:var(--ds-r-sm,10px);font:inherit;background:var(--ds-surface,#fff);color:inherit}
label{display:inline-flex;gap:.4rem;align-items:center;font-size:.84rem;color:var(--ds-muted,#5b6b63)}input[type=checkbox]{accent-color:var(--ds-accent,#146c4a);width:1.05rem;height:1.05rem}
.err{width:100%;margin:0;font-size:.84rem;font-weight:600;color:var(--ds-danger,#b42318)}`;

/**
 * Watch the page owner's extensions: once this device is a member that has not answered the name
 * line on this page, show the notice. Returns a stop function.
 */
export function watchNameNotice(
  extensions: { call?: Call; subscribe?(listener: (message: unknown) => void): () => void },
  hostUi: Pick<HostUiView, "settings" | "onSettings"> | null = null,
): () => void {
  const call = extensions.call?.bind(extensions);
  if (typeof call !== "function" || typeof document === "undefined") return () => {};
  // `shown` leaves with its measured height, which the page's other notices stand above
  const away = () => { shown?.remove(); room?.remove(); shown = room = null; document.documentElement?.style?.removeProperty(NOTICE_HEIGHT); };
  let shown: HTMLElement | null = null, room: HTMLElement | null = null, done = false, checking = false;
  // A page that asks for the name itself (`tendril.hostUi.configure({ nameNotice: "page" })`) gets
  // no notice; one shown before the page said so goes away unanswered (the page asks instead).
  const pageAsks = () => hostUi?.settings.nameNotice === "page";
  const offSettings = hostUi?.onSettings(() => {
    if (pageAsks()) away();
    else void check();
  }) ?? (() => {});
  const check = async () => {
    if (done || shown || checking || pageAsks()) return;
    checking = true;
    try {
      const state = await call("name.state", []) as NameNoticeState | null;
      if (pageAsks()) return;
      if (showsNameNotice(state)) {
        shown = showNameNotice(state!, call, () => { done = true; away(); });
        room = makeRoom();
      }
      else if (state?.acknowledged || state?.mode === "agent") done = true;
    } catch { /* A page without names shows no notice. */ } finally { checking = false; }
  };
  let unsubscribe = () => {};
  try {
    unsubscribe = extensions.subscribe?.(message => {
      if ((message as { topic?: unknown } | null)?.topic === "admission") void check();
    }) ?? (() => {});
  } catch { /* No pushes: the first check stands. */ }
  void check();
  return () => { done = true; unsubscribe(); offSettings(); away(); };
}

/** The notice's height with the gap above it, for the notices above it (session/page-notices.mjs). */
const NOTICE_HEIGHT = "--tendril-name-notice-height";

/**
 * The notice floats over the page's bottom edge: while it shows, the page ends that much later, so
 * whatever is under it can be scrolled clear of it.
 */
function makeRoom(): HTMLElement {
  const style = document.createElement("style");
  style.textContent = `html{scroll-padding-bottom:calc(var(${NOTICE_HEIGHT},0px) + 12px)}body::after{content:"";display:block;height:calc(var(${NOTICE_HEIGHT},0px) + 12px)}`;
  document.head.append(style);
  return style;
}

function showNameNotice(initial: NameNoticeState, call: Call, finish: () => void): HTMLElement {
  const holder = document.createElement("div");
  holder.dataset.tendrilNameNotice = "";
  const root = holder.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = STYLE;
  const box = document.createElement("div");
  box.className = "n";
  box.setAttribute("role", "region");
  box.setAttribute("aria-label", "Your name on this page");
  root.append(style, box);
  if (typeof ResizeObserver === "function") new ResizeObserver(() => {
    if (holder.isConnected) document.documentElement.style.setProperty(NOTICE_HEIGHT, `${Math.ceil(box.getBoundingClientRect().height) + 8}px`);
  }).observe(box);
  let state = initial, error = "", busy = false, input: HTMLInputElement | null = null;
  const button = (text: string, action: string, onClick: () => void, primary = false) => {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    b.dataset.action = action;
    if (primary) b.className = "primary";
    b.addEventListener("click", onClick);
    return b;
  };
  const choose = async (choice: { choice: string; name?: string }) => {
    if (busy) return;
    busy = true;
    try {
      state = await call("name.choose", [choice]) as NameNoticeState;
      finish();
    } catch (e) {
      error = String((e as Error)?.message ?? e).replace(/^[A-Z_]+:\s*/u, "") || "That did not work. Try again.";
      render(input !== null);
    } finally { busy = false; }
  };
  const render = (editing: boolean) => {
    const parts: Node[] = [];
    input = null;
    if (editing) {
      const form = document.createElement("form");
      const field = document.createElement("input");
      field.type = "text";
      field.value = state.name ?? state.suggested ?? "";
      field.maxLength = MAX_NAME;
      field.placeholder = "Your name";
      field.autocomplete = "name";
      field.setAttribute("aria-label", "Your name");
      const only = document.createElement("input");
      only.type = "checkbox";
      const label = document.createElement("label");
      label.append(only, "Only on this page");
      const save = document.createElement("button");
      save.type = "submit";
      save.className = "primary";
      save.textContent = "Save";
      const cancel = () => { error = ""; render(false); };
      form.append(field, label, save, button("Cancel", "cancel", cancel));
      form.addEventListener("submit", event => {
        event.preventDefault();
        const name = field.value.trim();
        if (!validName(name)) { error = `Use 1 to ${MAX_NAME} characters.`; render(true); return; }
        void choose({ choice: only.checked ? "page" : "account", name });
      });
      form.addEventListener("keydown", event => { if (event.key === "Escape") { event.preventDefault(); cancel(); } });
      parts.push(form);
      input = field;
      queueMicrotask(() => { field.focus(); field.select(); });
    } else {
      const text = document.createElement("p");
      const lead = document.createElement("span");
      lead.className = "lead";
      lead.textContent = "You\u2019ll appear here as ";
      const who = document.createElement("span");
      who.textContent = state.name ?? `Anonymous \u00b7 ${state.alias}`;
      text.append(lead, who);
      const edit = button(state.name ? "Edit" : "Add your name", "edit", () => { error = ""; render(true); });
      parts.push(text, edit);
      if (state.name) parts.push(button("Stay anonymous", "anonymous", () => void choose({ choice: "anonymous" })));
      parts.push(button(state.name ? "Keep" : "OK", "keep", () => void choose(state.name ? { choice: "account" } : { choice: "anonymous" }), true));
    }
    if (error) {
      const err = document.createElement("p");
      err.className = "err";
      err.setAttribute("role", "alert");
      err.textContent = error;
      parts.push(err);
    }
    box.replaceChildren(...parts);
  };
  render(false);
  document.body.append(holder);
  return holder;
}

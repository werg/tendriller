// Heavy builtin loading line (session/log-builtins.mjs, Chronolog's lazy builtins).
//
// SQLite-CAS and the Linux machine load the first time one of the page's programs needs them. While
// the page waits on one (a fold or read stopped at a fact until it is ready), a small line at the
// top of the page says so: "Preparing SQL…", "Loading the Linux machine · 34 of 52 MB", with a
// slim progress bar. It never blocks the page and never shows for a prefetch nobody waits on, and
// it waits a moment before showing, so a cached load shows nothing. A load that failed says so
// plainly, with "Try again". It lives in its own open shadow root, like the name notice, so page
// styles neither hide nor restyle it and tests and assistive technology can reach it.

type Call = (name: string, args: unknown[]) => Promise<unknown>;

/** One builtin the page waits on, as `builtins.state` answers (session/log-builtins.mjs `WaitedBuiltin`). */
export interface WaitedBuiltin {
  builtin: string;
  label: string;
  phase: "fetching" | "compiling" | "failed";
  loadedBytes: number;
  totalBytes: number | null;
  error: string | null;
}

/** How long a load runs before the line shows (a warm cache finishes sooner and shows nothing). */
export const SHOW_AFTER_MS = 400;
/** Sizes below this show no byte count ("Preparing SQL…" is enough for 1.3 MB). */
const BYTES_SHOWN_FROM = 4 * 1024 * 1024;

const MB = 1024 * 1024;
const megabytes = (bytes: number) => bytes >= 10 * MB ? String(Math.round(bytes / MB)) : (bytes / MB).toFixed(1).replace(/\.0$/u, "");

/** What the line says for one builtin. */
export function builtinLine(item: WaitedBuiltin): { text: string; detail: string | null; progress: number | null } {
  const sql = item.builtin === "chronolog:sqlite";
  if (item.phase === "failed") {
    return {
      text: sql ? "SQL couldn’t load, so parts of this page can’t update yet." : `${capitalized(item.label)} couldn’t load, so parts of this page can’t update yet.`,
      detail: "Check your connection and try again.",
      progress: null,
    };
  }
  const total = item.totalBytes;
  const known = total !== null && total > 0;
  const text = sql ? "Preparing SQL…" : item.phase === "compiling" ? `Starting ${item.label}…` : `Loading ${item.label}`;
  const detail = known && total >= BYTES_SHOWN_FROM && item.phase === "fetching" ? `${megabytes(Math.min(item.loadedBytes, total))} of ${megabytes(total)} MB` : null;
  return { text, detail, progress: known ? Math.min(1, item.loadedBytes / total) : null };
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// The page's design-system tokens (`--ds-*`, docs/tutorial/shared/ui/design.mjs) reach into the shadow
// root; the fallbacks are the design system's own defaults, for a page that does not adopt it
const STYLE = `:host{font:14px/1.4 var(--ds-font,system-ui,sans-serif);color:var(--ds-ink,#17251f)}
.w{position:fixed;top:max(10px,env(safe-area-inset-top));left:50%;transform:translateX(-50%);z-index:2147483644;display:flex;flex-direction:column;gap:.4rem;align-items:center;width:max-content;max-width:calc(100vw - 24px);pointer-events:none}
.l{pointer-events:auto;position:relative;overflow:hidden;display:flex;align-items:center;gap:.55rem;min-height:2.25rem;max-width:30rem;padding:.4rem .9rem .45rem .75rem;border-radius:999px;background:var(--ds-surface,#fffdf8);color:var(--ds-ink,#17251f);border:1px solid var(--ds-line,#ded7c5);box-shadow:var(--ds-shadow,0 2px 4px rgba(20,32,25,.05),0 14px 32px -12px rgba(20,32,25,.12));animation:in .18s var(--ds-ease,cubic-bezier(.2,.8,.2,1))}
.l.failed{border-radius:var(--ds-r,14px);flex-wrap:wrap;padding:.55rem .6rem .55rem .85rem;border-color:color-mix(in srgb,var(--ds-danger,#b42323) 35%,var(--ds-line,#ded7c5))}
@media (prefers-color-scheme:dark){.l{background:var(--ds-surface,#17241e);color:var(--ds-ink,#f3efe4);border-color:var(--ds-line,#2a3d34)}}
.s{flex:none;width:.95rem;height:.95rem;border-radius:50%;border:2px solid color-mix(in srgb,var(--ds-accent,#165c43) 22%,transparent);border-top-color:var(--ds-accent,#165c43);animation:spin .8s linear infinite}
.i{flex:none;width:1.1rem;height:1.1rem;color:var(--ds-danger,#b42323)}
.t{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.d{color:var(--ds-muted,#4a5e54);white-space:nowrap;font-variant-numeric:tabular-nums}
.failed .t{white-space:normal;flex:1 1 14rem}.failed .d{white-space:normal;flex:1 1 100%;order:3;font-size:.86rem}
.b{position:absolute;left:0;right:0;bottom:0;height:2px;background:color-mix(in srgb,var(--ds-accent,#165c43) 14%,transparent)}
.b>span{display:block;height:100%;width:var(--p,0%);background:var(--ds-accent,#165c43);transition:width .25s linear}
.b.indeterminate>span{width:35%;animation:slide 1.2s ease-in-out infinite}
button{font:inherit;font-size:.84rem;font-weight:650;min-height:2rem;padding:.3rem .8rem;border:0;border-radius:var(--ds-r-xs,9px);background:var(--ds-accent,#165c43);color:var(--ds-on-accent,#fff);cursor:pointer;flex:none}
button:hover{background:var(--ds-accent-hover,#0f4a35)}button:disabled{opacity:.6;cursor:default}
button:focus-visible{outline:2px solid var(--ds-ring,var(--ds-accent,#165c43));outline-offset:2px}
@media (max-width:30rem){.failed button{order:4;margin-left:auto}}
@keyframes spin{to{transform:rotate(1turn)}}@keyframes slide{0%{transform:translateX(-100%)}100%{transform:translateX(290%)}}
@keyframes in{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.s,.b.indeterminate>span,.l{animation:none}.b>span{transition:none}}`;

const ALERT_ICON = '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><path d="M12 7.5v5.5M12 16.5h.01"/></svg>';

/**
 * Watch the page owner's extensions: show the loading line while the page waits on a heavy builtin.
 * Returns a stop function.
 */
export function watchBuiltinLoading(extensions: { call?: Call; subscribe?(listener: (message: unknown) => void): () => void },
  options: { showAfterMs?: number } = {}): () => void {
  const call = extensions.call?.bind(extensions);
  if (typeof call !== "function" || typeof document === "undefined") return () => {};
  const showAfter = options.showAfterMs ?? SHOW_AFTER_MS;
  let holder: HTMLElement | null = null, root: ShadowRoot | null = null, stack: HTMLElement | null = null;
  let items: WaitedBuiltin[] = [], stopped = false, pushed = false;
  const since = new Map<string, number>(), retrying = new Set<string>(), errors = new Map<string, string>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const ensure = () => {
    if (holder) return;
    holder = document.createElement("div");
    holder.dataset.tendrilBuiltinLoading = "";
    root = holder.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = STYLE;
    stack = document.createElement("div");
    stack.className = "w";
    root.append(style, stack);
    document.body.append(holder);
  };
  const remove = () => { holder?.remove(); holder = null; root = null; stack = null; };

  const render = () => {
    if (stopped) return;
    const now = Date.now();
    // A failure shows at once; a load only once it has run a moment
    const visible = items.filter(item => item.phase === "failed" || now - (since.get(item.builtin) ?? now) >= showAfter);
    if (timer) { clearTimeout(timer); timer = null; }
    const pending = items.filter(item => !visible.includes(item));
    if (pending.length) {
      const wait = Math.max(0, Math.min(...pending.map(item => showAfter - (now - (since.get(item.builtin) ?? now)))));
      timer = setTimeout(render, wait + 5);
    }
    if (!visible.length) { remove(); return; }
    ensure();
    stack!.replaceChildren(...visible.map(lineFor));
  };

  const lineFor = (item: WaitedBuiltin) => {
    const { text, detail, progress } = builtinLine(item);
    const line = document.createElement("div");
    line.className = `l${item.phase === "failed" ? " failed" : ""}`;
    line.dataset.builtin = item.builtin;
    line.dataset.phase = item.phase;
    line.setAttribute("role", item.phase === "failed" ? "alert" : "status");
    if (item.phase === "failed") line.insertAdjacentHTML("afterbegin", ALERT_ICON);
    else {
      const spin = document.createElement("span");
      spin.className = "s";
      spin.setAttribute("aria-hidden", "true");
      line.append(spin);
    }
    const label = document.createElement("span");
    label.className = "t";
    label.textContent = text;
    line.append(label);
    const note = errors.get(item.builtin) ?? detail;
    if (note) {
      const small = document.createElement("span");
      small.className = "d";
      small.textContent = note;
      line.append(small);
    }
    if (item.phase === "failed") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.dataset.action = "retry";
      const busy = retrying.has(item.builtin);
      retry.textContent = busy ? "Trying again…" : "Try again";
      retry.disabled = busy;
      retry.addEventListener("click", () => void tryAgain(item.builtin));
      line.append(retry);
    } else {
      const bar = document.createElement("span");
      bar.className = `b${progress === null ? " indeterminate" : ""}`;
      bar.setAttribute("aria-hidden", "true");
      if (progress !== null) bar.style.setProperty("--p", `${Math.round(progress * 100)}%`);
      bar.append(document.createElement("span"));
      line.append(bar);
    }
    return line;
  };

  const tryAgain = async (builtin: string) => {
    if (retrying.has(builtin)) return;
    retrying.add(builtin);
    errors.delete(builtin);
    render();
    try {
      await call("builtins.retry", [builtin]);
    } catch (error) {
      // Still failing: the line stays, with what went wrong this time
      errors.set(builtin, "It still didn’t load. Check your connection and try again.");
      void error;
    } finally {
      retrying.delete(builtin);
      render();
    }
  };

  const update = (state: unknown) => {
    if (!Array.isArray(state)) return;
    items = state.filter((item): item is WaitedBuiltin => !!item && typeof (item as WaitedBuiltin).builtin === "string" &&
      ["fetching", "compiling", "failed"].includes((item as WaitedBuiltin).phase));
    const now = Date.now();
    for (const item of items) if (!since.has(item.builtin)) since.set(item.builtin, now);
    for (const key of [...since.keys()]) if (!items.some(item => item.builtin === key)) { since.delete(key); errors.delete(key); }
    render();
  };

  let unsubscribe = () => {};
  try {
    unsubscribe = extensions.subscribe?.(message => {
      const value = message as { topic?: unknown; state?: unknown } | null;
      if (value?.topic === "builtins") { pushed = true; update(value.state); }
    }) ?? (() => {});
  } catch { /* No pushes: the first read stands. */ }
  // A load the session's first folds started before this subscription; a newer push wins
  void call("builtins.state", []).then(state => { if (!pushed) update(state); }, () => { /* An owner without builtins shows nothing. */ });
  return () => { stopped = true; if (timer) clearTimeout(timer); unsubscribe(); remove(); };
}

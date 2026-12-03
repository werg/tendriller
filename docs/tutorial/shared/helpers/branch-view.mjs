// Helpers for reading the active published branch (`window.tendril.identity.branch`)
// and optionally mounting a lightweight branch switcher for multi-branch pages.

/** Returns the active published branch metadata injected by the host, or `null`. */
export function sessionBranch(runtime = typeof window !== 'undefined' ? window.tendril : null) {
  return runtime?.identity?.branch ?? null;
}

/** Build the canonical URL for a published branch (`P~<branch>/`, or `P` for default when `explicit` is false). */
export function branchUrl(branchId, { runtime = typeof window !== 'undefined' ? window.tendril : null, explicit = true } = {}) {
  const base = runtime?.identity?.base ?? (typeof location !== 'undefined' ? new URL('/', location.href).href : '/');
  const info = sessionBranch(runtime);
  if (!explicit && info && branchId === info.defaultBranch) return base;
  return new URL(`~${encodeURIComponent(branchId)}/`, base).href;
}

/**
 * Mounts an accessible branch switcher inside `container`.
 * Hidden by default when only one branch is readable (`onlyIfMultiple: true`).
 */
export function mountBranchSwitcher(container, {
  runtime = typeof window !== 'undefined' ? window.tendril : null,
  label = 'View',
  onlyIfMultiple = true,
  className = 'tendril-branch-switcher',
} = {}) {
  const info = sessionBranch(runtime);
  const priv = runtime?.privateApp ?? null;
  const privBranches = Array.isArray(priv?.available) ? priv.available : [];
  if (!container || (!info && privBranches.length === 0)) return { unmount() {} };
  const pubReadable = info ? (Array.isArray(info.readable) ? info.readable : [info.id]) : [];
  const entries = [
    ...pubReadable.map(name => ({ kind: 'public', name })),
    ...privBranches.filter(b => !pubReadable.includes(b.branch)).map(b => ({ kind: 'private', name: b.branch })),
  ];
  if (onlyIfMultiple && entries.length <= 1) return { unmount() {} };

  const nav = document.createElement('nav');
  nav.className = className;
  nav.setAttribute('aria-label', `${label} branch switcher`);
  nav.style.cssText = 'display:inline-flex;align-items:center;gap:6px;font:600 13px/1.3 var(--ds-font,system-ui,sans-serif)';

  const lbl = document.createElement('label');
  lbl.textContent = label;
  lbl.style.cssText = 'color:var(--ds-muted,inherit);opacity:var(--ds-muted-opacity,.8);font-weight:600';
  const selectId = `tendril-branch-${Math.random().toString(36).slice(2, 8)}`;
  lbl.htmlFor = selectId;

  const select = document.createElement('select');
  select.id = selectId;
  select.style.cssText = 'font:inherit;min-height:2rem;padding:.25rem 1.9rem .25rem .7rem;border-radius:999px;border:1px solid var(--ds-line-strong,currentColor);background:var(--ds-surface,Canvas);color:var(--ds-ink,CanvasText);color-scheme:light dark;cursor:pointer';
  select.title = 'Switch to another version of this page';
  const activePrivate = priv?.branch ?? null;
  for (const entry of entries) {
    const opt = document.createElement('option');
    opt.value = `${entry.kind}:${entry.name}`;
    const tags = [];
    if (entry.kind === 'public' && info && entry.name === info.defaultBranch) tags.push('default');
    if (entry.kind === 'public' && info && entry.name === info.id && info.isPersonal) tags.push('personal');
    if (entry.kind === 'private') tags.push('confidential');
    opt.textContent = tags.length ? `${entry.name} (${tags.join(', ')})` : entry.name;
    opt.selected = activePrivate ? (entry.kind === 'private' && entry.name === activePrivate) : (entry.kind === 'public' && info && entry.name === info.id);
    select.appendChild(opt);
  }
  select.addEventListener('change', () => {
    const [kind, ...rest] = select.value.split(':');
    const target = rest.join(':');
    if (!target) return;
    if (kind === 'private') {
      location.hash = `~${encodeURIComponent(target)}`;
      location.reload();
      return;
    }
    if (info && target === info.id && !activePrivate) return;
    location.assign(branchUrl(target, { runtime, explicit: true }));
  });

  nav.append(lbl, select);
  container.appendChild(nav);
  return { unmount() { nav.remove(); } };
}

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
  if (!container || !info) return { unmount() {} };
  const readable = Array.isArray(info.readable) ? info.readable : [info.id];
  if (onlyIfMultiple && readable.length <= 1) return { unmount() {} };

  const nav = document.createElement('nav');
  nav.className = className;
  nav.setAttribute('aria-label', `${label} branch switcher`);
  nav.style.cssText = 'display:inline-flex;align-items:center;gap:6px;font:13px/1.3 system-ui,sans-serif';

  const lbl = document.createElement('label');
  lbl.textContent = label;
  lbl.style.cssText = 'opacity:.75;font-weight:500';
  const selectId = `tendril-branch-${Math.random().toString(36).slice(2, 8)}`;
  lbl.htmlFor = selectId;

  const select = document.createElement('select');
  select.id = selectId;
  select.style.cssText = 'font:inherit;padding:3px 8px;border-radius:6px;border:1px solid currentColor;background:transparent;color:inherit;cursor:pointer';
  for (const name of readable) {
    const opt = document.createElement('option');
    opt.value = name;
    const tags = [];
    if (name === info.defaultBranch) tags.push('default');
    if (name === info.id && info.isPersonal) tags.push('personal');
    opt.textContent = tags.length ? `${name} (${tags.join(', ')})` : name;
    opt.selected = name === info.id;
    select.appendChild(opt);
  }
  select.addEventListener('change', () => {
    const target = select.value;
    if (!target || target === info.id) return;
    location.assign(branchUrl(target, { runtime, explicit: true }));
  });

  nav.append(lbl, select);
  container.appendChild(nav);
  return { unmount() { nav.remove(); } };
}

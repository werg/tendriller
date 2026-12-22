// Helpers for reading the active published branch (`window.tendril.identity.branch`)
// and optionally mounting a lightweight branch switcher for multi-branch pages.

/** The page session, when the page has one. @typedef {{ identity?: { publicKey?: string | Uint8Array | null } | null, extensions?: { call: (method: string, args?: readonly unknown[]) => Promise<unknown> } | null }} BranchSession */
/** A published encrypted release, as `privatePub.list` states it. @typedef {{ entry?: string, css?: string[], params?: Record<string, unknown>, buildAttestation?: unknown }} ReleaseRecord */
/** What `privatePub.open` answers. @typedef {{ files?: readonly { path: string, bytes: Uint8Array | ArrayLike<number>, type?: string }[], entry?: string, css?: string[], params?: Record<string, unknown> }} OpenedRelease */
/** @typedef {{ branch: string, created: boolean, routed: boolean, routeKey: string | null, encrypted: boolean, url: string }} PersonalBranch */

/**
 * Returns the active published branch metadata injected by the host, or `null`.
 * @param {Window['tendril'] | null} [runtime]
 */
export function sessionBranch(runtime = typeof window !== 'undefined' ? window.tendril : null) {
  return runtime?.identity?.branch ?? null;
}

/**
 * Build the canonical URL for a published branch (`P~<branch>/`, or `P` for default when `explicit` is false).
 * @param {string} branchId
 * @param {{ runtime?: Window['tendril'] | null, explicit?: boolean }} [options]
 * @returns {string}
 */
export function branchUrl(branchId, { runtime = typeof window !== 'undefined' ? window.tendril : null, explicit = true } = {}) {
  const base = runtime?.identity?.base ?? (typeof location !== 'undefined' ? new URL('/', location.href).href : '/');
  const info = sessionBranch(runtime);
  if (!explicit && info && branchId === info.defaultBranch) return base;
  return new URL(`~${encodeURIComponent(branchId)}/`, base).href;
}

/** Derive a stable personal branch slug (`u-<id>`) for a participant's accountId or public key. @param {unknown} identity @returns {string} */
export function personalBranchName(identity) {
  const raw = String(identity ?? '').trim().toLowerCase();
  if (!raw) return 'u-personal';
  if (/^[0-9a-f]{32,}$/u.test(raw)) return `u-${raw.slice(0, 10)}`;
  const clean = raw.replace(/^acc[_-]/u, '').replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 32);
  return `u-${clean || 'personal'}`;
}

/**
 * Provision (or return) a participant's personal UI branch (`u-<account>`) forked from `baseBranch`
 * over the EXACT same live Chronolog database, and register their per-account/per-key route so
 * their custom UI syncs across all their devices without affecting teammates.
 * @param {BranchSession | null | undefined} session
 * @param {{ baseBranch?: string, accountId?: string | null, publicKey?: string | null, group?: string, runtime?: Window['tendril'] | null }} [options]
 * @returns {Promise<PersonalBranch>}
 */
export async function ensurePersonalBranch(session, {
  baseBranch = 'main',
  accountId = null,
  publicKey = null,
  group = 'default',
  runtime = typeof window !== 'undefined' ? window.tendril : null,
} = {}) {
  // A log session states its key as bytes: the branch and route names take it in hex
  const held = session?.identity?.publicKey;
  const selfKey = publicKey ?? (held instanceof Uint8Array ? Array.from(held, byte => byte.toString(16).padStart(2, '0')).join('') : held) ?? null;
  const branch = personalBranchName(accountId || selfKey);
  const routeKey = accountId ? `account:${accountId}` : (selfKey ? `pk:${selfKey}` : null);
  let created = false;
  let routed = false;

  if (typeof session?.extensions?.call === 'function') {
    const listed = /** @type {{ publicationsByGroup?: Record<string, { branches?: Record<string, { current?: ReleaseRecord } | undefined> } | undefined> } | null} */ (
      await session.extensions.call('privatePub.list', []).catch(() => null));
    const branches = listed?.publicationsByGroup?.[group]?.branches ?? null;
    if (branches) {
      if (!branches[branch]?.current && branches[baseBranch]?.current) {
        const baseRec = branches[baseBranch].current;
        const opened = /** @type {OpenedRelease} */ (await session.extensions.call('privatePub.open', [{ release: baseRec }]));
        const files = (opened.files ?? []).map(f => ({
          path: f.path,
          bytes: f.bytes instanceof Uint8Array ? f.bytes : new Uint8Array(f.bytes),
          type: f.type,
        }));
        await session.extensions.call('privatePub.publish', [{
          files,
          entry: opened.entry ?? baseRec.entry,
          css: opened.css ?? baseRec.css ?? [],
          params: opened.params ?? baseRec.params ?? {},
          ...(baseRec.buildAttestation ? { buildAttestation: baseRec.buildAttestation } : {}),
          group,
          branch,
        }]);
        created = true;
      }
      if (routeKey) {
        await session.extensions.call('privatePub.route', [{ target: routeKey, branch, group }]).then(() => { routed = true; }).catch(() => {});
      }
      return {
        branch,
        created,
        routed,
        routeKey,
        encrypted: true,
        url: `#~${encodeURIComponent(branch)}`,
      };
    }
    if (routeKey) {
      await session.extensions.call('branches.route', [routeKey, branch]).then(() => { routed = true; }).catch(() => {});
    }
  }
  return {
    branch,
    created,
    routed,
    routeKey,
    encrypted: Boolean(runtime?.privateApp),
    url: runtime?.privateApp ? `#~${encodeURIComponent(branch)}` : branchUrl(branch, { runtime, explicit: true }),
  };
}

/**
 * Mounts an accessible branch switcher inside `container`.
 * Hidden by default when only one branch is readable (`onlyIfMultiple: true`), unless
 * `allowPersonalFork: true` is enabled.
 * @param {Element | null | undefined} container
 * @param {{ runtime?: Window['tendril'] | null, session?: BranchSession | null, label?: string, onlyIfMultiple?: boolean, allowPersonalFork?: boolean, onCompare?: ((branch: string) => unknown) | null, className?: string }} [options]
 * @returns {{ unmount: () => void }}
 */
export function mountBranchSwitcher(container, {
  runtime = typeof window !== 'undefined' ? window.tendril : null,
  session = null,
  label = 'View',
  onlyIfMultiple = true,
  allowPersonalFork = false,
  onCompare = null,
  className = 'tendril-branch-switcher',
} = {}) {
  const info = sessionBranch(runtime);
  const priv = runtime?.privateApp ?? null;
  const privBranches = Array.isArray(priv?.available) ? priv.available : [];
  if (!container || (!info && privBranches.length === 0 && !allowPersonalFork)) return { unmount() {} };
  const pubReadable = info ? (Array.isArray(info.readable) ? info.readable : [info.id]) : [];
  /** @type {{ kind: 'public' | 'private', name: string }[]} */
  const entries = [
    ...pubReadable.map(name => ({ kind: /** @type {const} */ ('public'), name })),
    ...privBranches.filter(b => !pubReadable.includes(b.branch)).map(b => ({ kind: /** @type {const} */ ('private'), name: b.branch })),
  ];
  if (onlyIfMultiple && !allowPersonalFork && entries.length <= 1) return { unmount() {} };

  const nav = document.createElement('nav');
  nav.className = className;
  nav.setAttribute('aria-label', `${label} branch switcher`);
  nav.style.cssText = 'display:inline-flex;align-items:center;gap:6px;font:600 13px/1.3 var(--ds-font)';

  const lbl = document.createElement('label');
  lbl.textContent = label;
  lbl.style.cssText = 'color:var(--ds-muted);opacity:var(--ds-muted-opacity);font-weight:600';
  const selectId = `tendril-branch-${Math.random().toString(36).slice(2, 8)}`;
  lbl.htmlFor = selectId;

  const select = document.createElement('select');
  select.id = selectId;
  select.style.cssText = 'font:inherit;min-height:2rem;padding:.25rem 1.9rem .25rem .7rem;border-radius:999px;border:1px solid var(--ds-line-strong);background:var(--ds-surface);color:var(--ds-ink);color-scheme:light dark;cursor:pointer';
  select.title = 'Switch to another version of this page';
  const activePrivate = priv?.branch ?? null;
  for (const entry of entries) {
    const opt = document.createElement('option');
    opt.value = `${entry.kind}:${entry.name}`;
    /** @type {string[]} */
    const tags = [];
    if (entry.kind === 'public' && info && entry.name === info.defaultBranch) tags.push('default');
    if (entry.kind === 'public' && info && entry.name === info.id && info.isPersonal) tags.push('personal');
    if (entry.kind === 'private') tags.push('confidential');
    opt.textContent = tags.length ? `${entry.name} (${tags.join(', ')})` : entry.name;
    opt.selected = activePrivate ? (entry.kind === 'private' && entry.name === activePrivate) : (entry.kind === 'public' && !!info && entry.name === info.id);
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
  if (allowPersonalFork && session) {
    const forkBtn = document.createElement('button');
    forkBtn.type = 'button';
    forkBtn.textContent = 'My view';
    forkBtn.title = 'Create or switch to your personal UI branch over this shared database';
    forkBtn.style.cssText = 'font:inherit;min-height:2rem;padding:.25rem .7rem;border-radius:999px;border:1px solid var(--ds-line-strong);background:var(--ds-surface);color:var(--ds-ink);cursor:pointer';
    forkBtn.addEventListener('click', async () => {
      forkBtn.disabled = true;
      try {
        const res = await ensurePersonalBranch(session, { runtime });
        if (res.encrypted) {
          location.hash = `~${encodeURIComponent(res.branch)}`;
          location.reload();
        } else {
          location.assign(res.url);
        }
      } finally {
        forkBtn.disabled = false;
      }
    });
    nav.appendChild(forkBtn);
  }
  const activeBranch = activePrivate ?? info?.id ?? 'main';
  if (typeof onCompare === 'function' && activeBranch !== 'main') {
    const diffBtn = document.createElement('button');
    diffBtn.type = 'button';
    diffBtn.textContent = 'Diff';
    diffBtn.title = `Compare ${activeBranch} against main`;
    diffBtn.style.cssText = 'font:inherit;min-height:2rem;padding:.25rem .7rem;border-radius:999px;border:1px solid var(--ds-line-strong);background:var(--ds-surface);color:var(--ds-ink);cursor:pointer';
    diffBtn.addEventListener('click', () => onCompare(activeBranch));
    nav.appendChild(diffBtn);
  }
  container.appendChild(nav);
  return { unmount() { nav.remove(); } };
}

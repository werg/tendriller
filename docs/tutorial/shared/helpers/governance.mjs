// Governance & security-posture helper for Chronolog pages.
// Surfaces clear, honest UX whenever a page deviates from the default private
// OAuth + E2EE model (e.g. zero-OAuth openAdmission public read/write, multisigAdmission,
// or custom $admission ES Module reducers).

const BANNER_STYLE = `.tg-banner{display:flex;gap:.75rem;align-items:flex-start;justify-content:space-between;flex-wrap:wrap;padding:.85rem 1.05rem;margin:.75rem 0;border-radius:16px;border:1px solid var(--ds-line,#d2dce6);background:var(--ds-surface,#f7fafc);color:var(--ds-ink,#102a43)}
.tg-banner[data-tone=warn]{border-color:color-mix(in srgb,var(--ds-warn,#c98810) 40%,var(--ds-line,#e5c387));background:color-mix(in srgb,var(--ds-warn,#c98810) 8%,var(--ds-surface,#fff8eb))}
.tg-banner[data-tone=info]{border-color:color-mix(in srgb,var(--ds-accent,#2b6cb0) 35%,var(--ds-line,#c6d9e8));background:color-mix(in srgb,var(--ds-accent,#2b6cb0) 6%,var(--ds-surface,#f0f7fc))}
.tg-banner>div{flex:1 1 16rem;min-width:0}
.tg-banner strong{font-weight:700}
.tg-banner-badge{display:inline-flex;align-items:center;padding:.2rem .6rem;border-radius:999px;font-size:.75rem;font-weight:700;background:var(--ds-surface-2,rgba(0,0,0,.08));white-space:nowrap}
.tg-banner p{margin:.25rem 0 0;font-size:.9rem;color:var(--ds-muted,inherit)}`;

/**
 * Inspect the live Chronolog `$reducers` + `$admission` topics and return a
 * plain, user-readable description of this page's cryptographic governance model.
 * Works on both synchronous `ApplicationSession` and async `WorkerApplicationSession`.
 */
export async function describeGovernance(session, { hostedMcpCount = 0 } = {}) {
  const reducers = (await session?.topic?.('$reducers')) ?? null;
  const permBinding = reducers?.topics?.$admission ?? null;
  const perms = (await session?.admission?.roster?.()) ?? {};
  const privateLog = session?.genesis?.privateLog !== false;
  const selfKey = session?.device?.identity?.publicKey ?? session?.identity?.publicKey ?? null;

  const mode = perms.mode || (permBinding && permBinding.module !== 'chronolog/admission' ? 'custom' : 'attested');
  const openRead = Boolean(perms.openReaders);
  const openWrite = Boolean(perms.openWriters);
  const blockedAuthors = Array.isArray(perms.blockedAuthors) ? perms.blockedAuthors : [];
  const isAdmin = selfKey
    ? (typeof session?.isAdministrator === 'function'
        ? Boolean(session.isAdministrator(selfKey))
        : Boolean(perms.administrators?.includes?.(selfKey) || perms.members?.some?.(m => m.publicKey === selfKey && m.administrator)))
    : false;
  const canWrite = selfKey
    ? (typeof session?.isWriter === 'function'
        ? Boolean(session.isWriter(selfKey))
        : Boolean(openWrite || perms.writers?.includes?.(selfKey) || perms.members?.some?.(m => m.publicKey === selfKey && m.writer)))
    : openWrite;
  const canRead = selfKey
    ? (typeof session?.isReader === 'function'
        ? Boolean(session.isReader(selfKey))
        : Boolean(openRead || perms.readers?.includes?.(selfKey) || perms.members?.some?.(m => m.publicKey === selfKey && m.reader)))
    : openRead;
  const hostedActive = Number(hostedMcpCount) > 0;

  if (mode === 'open') {
    const modNote = blockedAuthors.length > 0 ? ` (${blockedAuthors.length} blocked key${blockedAuthors.length === 1 ? '' : 's'})` : '';
    return Object.freeze({
      mode,
      privateLog,
      openRead,
      openWrite,
      canRead,
      canWrite,
      isAdmin,
      blockedAuthors,
      hostedMcpActive: hostedActive,
      deviatesFromDefaultPrivacy: true,
      tone: openWrite ? 'warn' : 'info',
      badge: openWrite ? 'Public · Open contributions' : 'Public · Read-only',
      title: openWrite ? `Public page: anyone can add to it${modNote}` : 'Public page: anyone can read it',
      securityNote: openWrite
        ? 'Anyone with the link can read this page and add to it without signing in, so don’t put anything private here. Administrators can block anyone who misbehaves.'
        : 'Anyone with the link can read this page, even without signing in, so don’t put anything private here. Only people you allow can change it.',
    });
  }

  if (mode === 'multisig') {
    const ms = perms.multisig ?? {};
    const threshold = Number.isSafeInteger(ms.threshold) ? ms.threshold : 1;
    const signers = Array.isArray(ms.signers) ? ms.signers : [];
    const proposals = ms.proposals && typeof ms.proposals === 'object' ? Object.keys(ms.proposals).length : 0;
    return Object.freeze({
      mode,
      privateLog,
      openRead: false,
      openWrite: false,
      canRead,
      canWrite,
      isAdmin,
      blockedAuthors: [],
      hostedMcpActive: hostedActive,
      threshold,
      signerCount: signers.length,
      pendingProposals: proposals,
      deviatesFromDefaultPrivacy: true,
      tone: 'info',
      badge: `Multisig ${threshold}-of-${signers.length}`,
      title: `Letting people in needs ${threshold} of ${signers.length} approvals`,
      securityNote: `Adding or removing people, or changing who administers this page, needs ${threshold} separate approvals instead of one person’s say-so.${proposals > 0 ? ` ${proposals} ${proposals === 1 ? 'change is' : 'changes are'} waiting for approval.` : ''}`,
    });
  }

  if (mode === 'custom') {
    return Object.freeze({
      mode,
      privateLog,
      openRead: false,
      openWrite: false,
      canRead,
      canWrite,
      isAdmin,
      blockedAuthors: [],
      hostedMcpActive: hostedActive,
      reducerModule: permBinding?.module ?? 'custom',
      deviatesFromDefaultPrivacy: true,
      tone: 'info',
      badge: 'Custom governance',
      title: 'This page uses its own rules for who can join',
      securityNote: privateLog
        ? `Who can join is decided by rules written for this page (${permBinding?.module ?? 'custom'}), which every device checks. Its data stays end-to-end encrypted.`
        : `Who can join is decided by rules written for this page (${permBinding?.module ?? 'custom'}), which every device checks. Its data isn’t encrypted, so don’t put anything private here.`,
    });
  }

  if (privateLog && hostedActive) {
    return Object.freeze({
      mode: 'attested',
      privateLog: true,
      openRead: false,
      openWrite: false,
      canRead,
      canWrite,
      isAdmin,
      blockedAuthors: [],
      hostedMcpActive: true,
      deviatesFromDefaultPrivacy: true,
      tone: 'info',
      badge: `Hosted MCP active (${hostedMcpCount})`,
      title: 'Private page, with your hosted assistant switched on',
      securityNote: 'Your data stays encrypted at rest. While your hosted assistant answers you, Tendriller’s servers unlock it in memory only (RAM during OAuth /mcp requests), so for that you trust Tendriller. Turn it off anytime in Page options → Agents & MCP → Hosted MCP.',
    });
  }

  return Object.freeze({
    mode: 'attested',
    privateLog,
    openRead: false,
    openWrite: false,
    canRead,
    canWrite,
    isAdmin,
    blockedAuthors: [],
    hostedMcpActive: false,
    deviatesFromDefaultPrivacy: !privateLog,
    tone: privateLog ? 'default' : 'warn',
    badge: privateLog ? 'Private · E2EE' : 'Unencrypted · Member-gated',
    title: privateLog ? 'Private page, end-to-end encrypted' : 'Members only, but not encrypted',
    securityNote: privateLog
      ? 'Only people you let in can read it; Tendriller can’t.'
      : 'Only signed-in members can open this page, but its data isn’t end-to-end encrypted. Don’t put secrets here.',
  });
}

/**
 * Mount a calm, accessible security-posture banner that stays hidden on standard
 * private OAuth E2EE pages and automatically informs users whenever the page uses
 * public/open-write, multisig, unencrypted, custom governance, or opt-in Hosted MCP.
 */
export function mountGovernanceBanner({ root, session, runtime = globalThis.window?.tendril, getHostedMcpCount, showDefault = false }) {
  if (!root || !session) return { update() {}, destroy() {} };
  if (typeof document !== 'undefined' && !document.getElementById('tg-banner-style')) {
    document.head?.append(Object.assign(document.createElement('style'), { id: 'tg-banner-style', textContent: BANNER_STYLE }));
  }
  const el = document.createElement('aside');
  el.className = 'tg-banner';
  el.setAttribute('role', 'note');
  el.setAttribute('aria-label', 'Page access and security model');
  const left = document.createElement('div');
  const title = document.createElement('strong');
  const note = document.createElement('p');
  left.append(title, note);
  const badge = document.createElement('span');
  badge.className = 'tg-banner-badge';
  el.append(left, badge);
  root.prepend(el);

  const countHosted = () => {
    if (typeof getHostedMcpCount === 'function') return Number(getHostedMcpCount()) || 0;
    const list = runtime?.agents?.list?.() ?? runtime?.agents?.roster?.agents ?? [];
    if (!Array.isArray(list)) return 0;
    return list.filter(a => a && (a.kind === 'hosted-mcp' || a.kind === 'hosted_mcp' || a.hosted === true || a.transport === 'hosted-mcp' || a.transport === 'hosted_mcp')).length;
  };

  const update = async () => {
    const info = await describeGovernance(session, { hostedMcpCount: countHosted() });
    const visible = showDefault || info.deviatesFromDefaultPrivacy;
    el.hidden = !visible;
    el.dataset.mode = info.mode;
    el.dataset.tone = info.tone;
    title.textContent = info.title;
    note.textContent = info.securityNote;
    badge.textContent = info.badge;
    return info;
  };

  void update();
  const off = typeof session.onChange === 'function' ? session.onChange(() => { void update(); }) : () => {};
  const offAgents = typeof runtime?.agents?.onChange === 'function' ? runtime.agents.onChange(() => update()) : () => {};
  return Object.freeze({
    element: el,
    update,
    destroy() { off(); offAgents(); el.remove(); },
  });
}

/** Block an abusive/spam author publicKey on an `openAdmission` page (administrator only). */
export async function blockAuthor(session, publicKey, { reason, operationId } = {}) {
  return session.submit({
    visibility: 'public',
    awaitMaterialized: true,
    ...(operationId ? { operationId } : {}),
    updates: [{
      topic: '$admission',
      input: {
        action: 'blockAuthor',
        publicKey,
        ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim().slice(0, 160) } : {}),
      },
    }],
  });
}

/** Unblock a previously blocked author publicKey on an `openAdmission` page (administrator only). */
export async function unblockAuthor(session, publicKey, { operationId } = {}) {
  return session.submit({
    visibility: 'public',
    awaitMaterialized: true,
    ...(operationId ? { operationId } : {}),
    updates: [{ topic: '$admission', input: { action: 'unblockAuthor', publicKey } }],
  });
}

/** Toggle openRead / openWrite on an `openAdmission` page (administrator only). */
export async function setOpenAccess(session, { openRead, openWrite, operationId } = {}) {
  return session.submit({
    visibility: 'public',
    awaitMaterialized: true,
    ...(operationId ? { operationId } : {}),
    updates: [{
      topic: '$admission',
      input: {
        action: 'setOpen',
        ...(openRead === undefined ? {} : { openRead: Boolean(openRead) }),
        ...(openWrite === undefined ? {} : { openWrite: Boolean(openWrite) }),
      },
    }],
  });
}

/** Propose a `multisigAdmission` governance change (`setMember` | `removeMember` | `setThreshold` | `schedulePolicy`). */
export async function proposeMultisig(session, proposal, { operationId } = {}) {
  return session.submit({
    visibility: 'public',
    awaitMaterialized: true,
    ...(operationId ? { operationId } : {}),
    updates: [{ topic: '$admission', input: { action: 'propose', ...(proposal ?? {}) } }],
  });
}

/** Approve an existing `multisigAdmission` proposal by ID. */
export async function approveMultisig(session, id, { operationId } = {}) {
  return session.submit({
    visibility: 'public',
    awaitMaterialized: true,
    ...(operationId ? { operationId } : {}),
    updates: [{ topic: '$admission', input: { action: 'approve', id } }],
  });
}

/** Cancel a pending `multisigAdmission` proposal by ID. */
export async function cancelMultisig(session, id, { operationId } = {}) {
  return session.submit({
    visibility: 'public',
    awaitMaterialized: true,
    ...(operationId ? { operationId } : {}),
    updates: [{ topic: '$admission', input: { action: 'cancel', id } }],
  });
}

const JOIN_REQUEST_DOMAIN = 'tendriller-join-request-v1';

/**
 * Deterministic 6-digit out-of-band confirmation code (`482-917`) binding a candidate
 * device's `(logId, publicKey, wrapKey)` so signers can verify identity by voice/QR
 * without comparing full signing public keys.
 */
export async function verificationCode(logId, publicKey, wrapKey) {
  const bytes = new TextEncoder().encode(`tendriller-verify:${logId}:${publicKey}:${wrapKey}`);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  const num = ((digest[0] << 16) | (digest[1] << 8) | digest[2]) % 1_000_000;
  const s = String(num).padStart(6, '0');
  return `${s.slice(0, 3)}-${s.slice(3)}`;
}

/** Create and submit an ML-DSA-65-signed peer join request to the blind enrollment relay. */
export async function submitJoinRequest({ peers, identity, wrapKey, applicationId, label = 'New device', signal }) {
  const { signRecord, encodeRecord } = await import('@chronolog/peer-session');
  const { authorityRecord } = await import('@tendriller/core/authority');
  const wrapPub = typeof wrapKey === 'string' ? wrapKey : wrapKey?.publicKey;
  const signed = await signRecord(JOIN_REQUEST_DOMAIN, {
    applicationId,
    publicKey: identity.publicKey,
    wrapKey: wrapPub,
    label: String(label || 'New device').slice(0, 80),
    requestedAt: Date.now(),
  }, identity);
  const res = await peers.submitJoinRequest(authorityRecord(encodeRecord(signed)), { signal });
  const code = await verificationCode(applicationId, identity.publicKey, wrapPub);
  return Object.freeze({ ...res, code, publicKey: identity.publicKey, wrapKey: wrapPub });
}

/**
 * Approve a pending `multisigAdmission` proposal AND automatically seal epoch HPKE lockboxes
 * into `$keys` if this approval crossed the M-of-N threshold and admitted a new reader.
 */
export async function approveMultisigAndSeal(session, proposalId, { wrapKeyByPublicKey = new Map(), operationId } = {}) {
  const before = (await session?.admission?.roster?.())?.multisig?.proposals?.[proposalId] ?? null;
  const op = await approveMultisig(session, proposalId, { operationId });
  const res = await op.materialized();
  if (res.outcome !== 'accepted') return { outcome: res.outcome, sealed: false };

  const targetPk = before?.publicKey ?? before?.member?.publicKey ?? null;
  const afterPerms = (await session?.admission?.roster?.()) ?? {};
  const targetIsReader = targetPk
    ? (typeof session.isReader === 'function'
        ? Boolean(session.isReader(targetPk))
        : Boolean(afterPerms.readers?.includes?.(targetPk) || afterPerms.members?.some?.(m => m.publicKey === targetPk && m.reader)))
    : false;
  let sealed = false;
  if (
    targetPk &&
    session.genesis?.privateLog !== false &&
    targetIsReader &&
    typeof session.backfillMissingEpochBoxes === 'function'
  ) {
    try {
      const count = await session.backfillMissingEpochBoxes();
      sealed = count > 0;
    } catch { /* another online key holder may already have sealed or will seal on sync */ }
  }
  return { outcome: 'accepted', sealed };
}

/**
 * Mount a calm, accessible Multisig Join & Co-Signing UI panel:
 * - Visitors/non-members get a 1-click "Request to join" button + 6-digit verification code.
 * - Existing signers see incoming join requests (with verification codes + 1-click "Propose")
 *   and active proposals with M-of-N progress (`1/2 -> 2/2`) and 1-click "Approve & seal".
 */
export function mountMultisigPanel({ root, session, peers, identity, wrapKey }) {
  if (!root || !session) return { refresh: async () => {}, destroy() {} };
  const panel = document.createElement('section');
  panel.className = 'tg-banner';
  panel.setAttribute('aria-label', 'Multisig membership and proposals');
  const content = document.createElement('div');
  content.style.width = '100%';
  panel.append(content);
  root.append(panel);

  const wrapKeyByPk = new Map();
  let destroyed = false;

  const render = async () => {
    if (destroyed) return;
    const perms = (await session?.admission?.roster?.()) ?? {};
    if (perms.mode !== 'multisig') {
      panel.hidden = true;
      return;
    }
    panel.hidden = false;
    const ms = perms.multisig ?? { threshold: 1, signers: [], proposals: {} };
    const selfPk = identity?.publicKey ?? session.identity?.publicKey ?? '';
    const isSigner = Array.isArray(ms.signers) && ms.signers.includes(selfPk);
    const selfIsReader = typeof session.isReader === 'function'
      ? Boolean(session.isReader(selfPk))
      : Boolean(perms.readers?.includes?.(selfPk) || perms.members?.some?.(m => m.publicKey === selfPk && m.reader));
    const appId = session.applicationId ?? session.logId ?? '';
    const frag = document.createDocumentFragment();

    const heading = document.createElement('strong');
    heading.textContent = `Multisig governance (${ms.threshold}-of-${(ms.signers ?? []).length} approvals)`;
    frag.append(heading);

    if (!isSigner && !selfIsReader && peers?.submitJoinRequest && identity && wrapKey) {
      const p = document.createElement('p');
      const wrapPub = typeof wrapKey === 'string' ? wrapKey : wrapKey.publicKey;
      const code = await verificationCode(appId, selfPk, wrapPub);
      p.textContent = `Verification code: ${code}. Confirm this code with existing signers after requesting access.`;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = 'Request to join';
      btn.onclick = async () => {
        btn.disabled = true;
        btn.textContent = 'Sending request…';
        try {
          await submitJoinRequest({ peers, identity, wrapKey, applicationId: appId });
          btn.textContent = `Request sent (${code})`;
        } catch (err) {
          btn.disabled = false;
          btn.textContent = `Retry (${err?.message ?? 'failed'})`;
        }
      };
      frag.append(p, btn);
    }

    if (isSigner) {
      if (typeof peers?.joinRequests === 'function') {
        const res = await peers.joinRequests().catch(() => ({ requests: [] }));
        for (const req of res?.requests ?? []) {
          wrapKeyByPk.set(req.publicKey, req.wrapKey);
          const code = await verificationCode(appId, req.publicKey, req.wrapKey);
          const row = document.createElement('div');
          row.style.marginTop = '.5rem';
          const info = document.createElement('span');
          info.textContent = `Join request: ${req.label} · code ${code} `;
          const proposeBtn = document.createElement('button');
          proposeBtn.type = 'button';
          proposeBtn.textContent = 'Propose to admit';
          proposeBtn.onclick = async () => {
            proposeBtn.disabled = true;
            await proposeMultisig(session, {
              kind: 'setMember',
              member: { publicKey: req.publicKey, wrapKey: req.wrapKey, reader: true, writer: true, administrator: false },
            });
            await render();
          };
          row.append(info, proposeBtn);
          frag.append(row);
        }
      }

      const proposals = Object.entries(ms.proposals ?? {});
      for (const [id, prop] of proposals) {
        const approvals = Array.isArray(prop?.approvals) ? prop.approvals : [];
        const alreadyApproved = approvals.includes(selfPk);
        const row = document.createElement('div');
        row.style.marginTop = '.5rem';
        const info = document.createElement('span');
        info.textContent = `Proposal ${id.slice(0, 8)} (${prop?.kind ?? 'change'}) · ${approvals.length}/${ms.threshold} approvals `;
        row.append(info);
        if (!alreadyApproved) {
          const approveBtn = document.createElement('button');
          approveBtn.type = 'button';
          approveBtn.textContent = 'Approve & seal keys';
          approveBtn.onclick = async () => {
            approveBtn.disabled = true;
            await approveMultisigAndSeal(session, id, { wrapKeyByPublicKey: wrapKeyByPk });
            await render();
          };
          row.append(approveBtn);
        }
        frag.append(row);
      }
    }

    content.replaceChildren(frag);
  };

  void render();
  const off = typeof session.onChange === 'function' ? session.onChange(() => { void render(); }) : () => {};
  return Object.freeze({
    element: panel,
    refresh: render,
    destroy() { destroyed = true; off(); panel.remove(); },
  });
}

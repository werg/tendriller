import { answerHomeSignIn } from '@tendriller/core/home-signin';
import { adoptDesign, badge, el, icon } from '@tendriller/kit/ui/design';
import { observeAdmission, waitingApprovalWords } from '@tendriller/kit/connection';
import { openHome } from './home-session.mjs';

/** @typedef {Awaited<ReturnType<typeof openHome>>} OpenHome */
/** @typedef {OpenHome['session']} HomeSession */
/** @typedef {Parameters<Parameters<typeof observeAdmission>[1]>[0]} AdmissionState */
/** @typedef {NonNullable<ReturnType<typeof import('@tendriller/core/home-signin').homeSignInRequest>>} HomeSignInRequest */
/** @typedef {Awaited<ReturnType<ReturnType<typeof import('@tendriller/core/log-home-facets').homeFacetsExtensions>['methods']['homeFacets.status']>>} HomeFacetsStatus */

/** Home's admission on this device once it is known. @param {HomeSession} session @returns {Promise<AdmissionState>} */
function admission(session) {
  return new Promise((resolve, reject) => {
    let stop = /** @type {(() => void) | undefined} */ (undefined);
    stop = observeAdmission(session, state => {
      if (!state?.phase) return;
      queueMicrotask(() => stop?.());
      resolve(state);
    }, reject);
  });
}

/**
 * Ensure Home is unlocked on this device before presenting the Facet Picker.
 * @param {HomeSession} session @param {OpenHome['configuration']} configuration @param {HTMLElement} status
 */
async function holdHome(session, configuration, status) {
  let state = await admission(session);
  if (state.phase === 'waiting-approval') {
    const { title, detail } = waitingApprovalWords(state.approval);
    throw Error(`${title}. ${detail}`);
  }
  if (state.phase === 'admitted' && !state.waitingForKeys) return;
  status.textContent = 'Opening your Home on this device…';
  const { openHomeRecoveryDialog } = await import('@tendriller/kit/helpers/home-recovery');
  const opened = await openHomeRecoveryDialog({ mode: 'inbox', configuration, session, logId: state.logId });
  if (opened === false) throw Error('Open your Home on this device to continue.');
  state = /** @type {AdmissionState} */ (await session.extensions?.call('admission.state', []));
  if (state.waitingForKeys) throw Error('Home is still opening on this device. Try again in a moment.');
}

/** @param {Record<string, unknown> | null | undefined} caps */
function formatCapsSummary(caps) {
  if (!caps || typeof caps !== 'object') return 'Read';
  /** @type {string[]} */
  const labels = [];
  labels.push(caps.read ? 'Read' : 'No Read');
  labels.push(caps.write ? 'Write' : 'Read-only');
  if (caps.share) labels.push('Share');
  if (caps.actFor) labels.push('Agents');
  if (caps.cas) labels.push('Files');
  labels.push(caps.push ? 'Push' : 'No Push');
  return labels.join(' · ');
}

/**
 * Personal Home popup arrival for `chronolog/home-signin/v1` (`#signin-with-home=...`).
 * Presents an explicit Facet Picker showing the relying party origin, requested place,
 * this device's security tier (`Vault Prover` vs `Daily Delegated`), Named & authorized
 * Keyless ZK Pseudonym facets, and an inline create-pseudonym shortcut on Vault Prover devices.
 *
 * @param {HomeSignInRequest} request
 */
export async function signinArrival(request) {
  adoptDesign(document);
  const title = el('h1', { style: 'margin:0;font-size:1.3rem' }, 'Sign in with Home');
  const status = el('p.ds-muted', { role: 'status', style: 'margin:0' }, 'Opening your Personal Home…');
  const pickerSlot = el('div', { style: 'display:flex;flex-direction:column;gap:.85rem' });
  const closeBtn = el('button.ds-btn.secondary', { type: 'button', onclick: () => window.close() }, 'Close');
  const card = el(
    'main.ds-card.home-first-run',
    { style: 'max-width:440px;margin:1.25rem auto;display:flex;flex-direction:column;gap:.9rem' },
    el('div', { style: 'display:flex;align-items:center;gap:.5rem' }, icon('shield'), title),
    status,
    pickerSlot,
  );
  document.getElementById('boot')?.replaceWith(card);

  try {
    const { session, configuration } = await openHome();
    await holdHome(session, configuration, status);
    const call = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => {
      if (!session.extensions) throw Error('Home could not open on this device.');
      return session.extensions.call(name, args);
    };

    status.textContent = `Waiting for sign-in challenge from ${request.origin}…`;
    await answerHomeSignIn(window, request, async ({ challenge, preferredFacetKind, displayLabel, origin }) => {
      const place = String(challenge.place ?? request.place);
      const allowNamed = challenge.allowNamed !== false;
      const allowZk = challenge.allowZkPseudonym !== false;

      return await new Promise((resolveAssertion, rejectAssertion) => {
        let selectedFacetId = /** @type {string | null} */ (null);
        let busy = false;
        const labelInput = /** @type {HTMLInputElement} */ (el('input.ds-input', {
          type: 'text',
          maxLength: 64,
          placeholder: 'Optional display name for this place',
          value: displayLabel ?? '',
        }));

        const renderPicker = async () => {
          const st = /** @type {HomeFacetsStatus} */ (await call('homeFacets.status'));
          const now = Date.now();
          const isVaultProver = st.tier === 'vault_prover' && st.holdsVault;

          const activeGrants = new Map(
            st.grants
              .filter(g => g.deviceId === st.deviceId && !g.revokedAtMs && (g.expiresAtMs === undefined || g.expiresAtMs > now))
              .map(g => [g.facetId, g]),
          );
          const delegationsForPlace = new Map(
            st.delegations
              .filter(d => d.deviceId === st.deviceId && d.place === place && d.seasonEndMs > now)
              .map(d => [d.facetId, d]),
          );

          const eligible = st.facets
            .filter(f => activeGrants.has(f.facetId))
            .filter(f => (f.kind === 'named' ? allowNamed : allowZk));

          if (!selectedFacetId || !eligible.some(f => f.facetId === selectedFacetId)) {
            const preferred = preferredFacetKind
              ? eligible.find(f => f.kind === preferredFacetKind)
              : null;
            selectedFacetId = (preferred ?? eligible[0])?.facetId ?? null;
          }

          status.textContent = `${origin} is asking you to sign in to ${place}.`;

          const securityBadge = isVaultProver
            ? badge('Vault Prover', 'ok')
            : badge('Daily Delegated — s_lasting never on this device', 'info');

          const facetList = el('div', {
            role: 'radiogroup',
            'aria-label': 'Choose an identity facet',
            style: 'display:flex;flex-direction:column;gap:.5rem',
          });

          if (eligible.length === 0) {
            facetList.append(
              el('p.ds-muted', { style: 'margin:0' },
                isVaultProver
                  ? 'No authorized facets match this site yet. Initialize your Home vault or create a private pseudonym below.'
                  : 'No authorized facets are delegated to this daily device yet. Grant access from a Vault Prover device.'),
            );
          }

          for (const facet of eligible) {
            const grant = activeGrants.get(facet.facetId);
            const hasPass = delegationsForPlace.has(facet.facetId);
            const namedProof = challenge.namedProof && typeof challenge.namedProof === 'object'
              ? /** @type {{ rollPoint?: unknown, seatProof?: unknown }} */ (challenge.namedProof)
              : null;
            const hasNamedProof = Boolean(namedProof?.rollPoint && namedProof?.seatProof);
            const ready = facet.kind === 'named'
              ? hasNamedProof
              : ((isVaultProver && grant?.role === 'prover') || hasPass);
            const selected = selectedFacetId === facet.facetId;
            const kindLabel = facet.kind === 'named'
              ? (st.vault?.handle ? `@${st.vault.handle}` : facet.label)
              : `${facet.label} (Slot #${facet.slot})`;

            const cardBtn = el('button', {
              type: 'button',
              role: 'radio',
              'aria-checked': String(selected),
              disabled: busy || !ready,
              style: `text-align:left;padding:.75rem .85rem;border-radius:12px;border:1.5px solid ${selected ? 'var(--ds-accent, #2563eb)' : 'var(--ds-border, #d1d5db)'};background:${selected ? 'var(--ds-surface-2, rgba(37,99,235,.06))' : 'var(--ds-surface, transparent)'};cursor:${ready ? 'pointer' : 'not-allowed'};opacity:${ready ? '1' : '.65'};display:flex;flex-direction:column;gap:.3rem`,
              onclick: () => {
                if (!ready) return;
                selectedFacetId = facet.facetId;
                void renderPicker();
              },
            },
            el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:.5rem' },
              el('strong', kindLabel),
              facet.kind === 'named'
                ? badge(ready ? 'Named' : 'Named proof needed', ready ? 'accent' : 'warn')
                : badge(ready ? 'ZK Pseudonym' : 'Pass needed', ready ? 'ok' : 'warn'),
            ),
            el('span.ds-muted', { style: 'font-size:.82rem' }, formatCapsSummary(/** @type {Record<string, unknown> | undefined} */ (/** @type {unknown} */ (grant?.caps)))),
            ...(!ready && facet.kind === 'named'
              ? [el('span.ds-muted', { style: 'font-size:.78rem' }, 'Named sign-in requires a Membership Roll seat proof (/roll/named-proof). Choose a ZK Pseudonym facet instead.')]
              : []),
            ...(!ready && facet.kind === 'zk_pseudonym'
              ? [el('span.ds-muted', { style: 'font-size:.78rem' }, 'Refresh seasonal passes from your Vault Prover device to use this pseudonym here.')]
              : []),
            );
            facetList.append(cardBtn);
          }

          // Inline "Create new private pseudonym" shortcut on Vault Prover devices
          const createBox = el('div');
          if (isVaultProver && allowZk && st.vaultInitialized) {
            const newNameInput = /** @type {HTMLInputElement} */ (el('input.ds-input', {
              type: 'text',
              maxLength: 64,
              placeholder: 'New private pseudonym label (e.g. Neighborhood)',
            }));
            const createBtn = /** @type {HTMLButtonElement} */ (el('button.ds-btn.secondary.sm', {
              type: 'button',
              disabled: busy,
              onclick: async () => {
                const label = newNameInput.value.trim();
                if (!label) return;
                createBtn.disabled = true;
                try {
                  const slug = `private-${Date.now().toString(36)}`;
                  await call('homeFacets.createFacet', { facetId: slug, label, kind: 'zk_pseudonym' });
                  selectedFacetId = slug;
                  await renderPicker();
                } catch (err) {
                  status.textContent = /** @type {{ message?: string }} */ (err)?.message || 'Could not create pseudonym.';
                } finally {
                  createBtn.disabled = false;
                }
              },
            }, icon('plus'), el('span', 'Create')));
            createBox.append(
              el('details', { style: 'border-top:1px solid var(--ds-border, #e5e7eb);padding-top:.65rem' },
                el('summary', { style: 'cursor:pointer;font-size:.86rem;font-weight:600' }, 'Create new private pseudonym'),
                el('div', { style: 'display:flex;gap:.45rem;margin-top:.5rem' }, newNameInput, createBtn),
              ),
            );
          }

          const selectedFacet = eligible.find(f => f.facetId === selectedFacetId) ?? null;
          const approveBtn = /** @type {HTMLButtonElement} */ (el('button.ds-btn.cta', {
            type: 'button',
            disabled: busy || !selectedFacet,
            onclick: async () => {
              if (!selectedFacet || busy) return;
              busy = true;
              approveBtn.disabled = true;
              cancelBtn.disabled = true;
              status.textContent = selectedFacet.kind === 'zk_pseudonym'
                ? 'Generating zero-knowledge proof inside Worker RAM…'
                : 'Signing Home assertion inside Worker RAM…';
              try {
                const assertion = /** @type {Record<string, unknown>} */ (await call('homeFacets.answerChallenge', {
                  challenge,
                  facetId: selectedFacet.facetId,
                  ...(selectedFacet.kind === 'zk_pseudonym' && labelInput.value.trim() ? { displayLabel: labelInput.value.trim() } : {}),
                }));
                resolveAssertion(assertion);
              } catch (err) {
                busy = false;
                status.textContent = /** @type {{ message?: string }} */ (err)?.message || 'Could not sign in with that facet.';
                await renderPicker();
              }
            },
          }, icon('shield'), el('span', 'Approve & Sign in')));

          const cancelBtn = /** @type {HTMLButtonElement} */ (el('button.ds-btn.secondary', {
            type: 'button',
            disabled: busy,
            onclick: () => rejectAssertion(Object.assign(Error('Sign-in cancelled.'), { code: 'HOME_USER_CANCELLED' })),
          }, 'Cancel'));

          pickerSlot.replaceChildren(
            el('div', { style: 'display:flex;flex-wrap:wrap;gap:.4rem;align-items:center' },
              securityBadge,
              badge(place, 'neutral'),
            ),
            facetList,
            ...(selectedFacet?.kind === 'zk_pseudonym'
              ? [el('label', { style: 'display:flex;flex-direction:column;gap:.25rem;font-size:.84rem' },
                  el('span.ds-muted', 'Display label (optional, shown only in this place)'),
                  labelInput)]
              : []),
            createBox,
            el('div', { style: 'display:flex;gap:.5rem;justify-content:flex-end;margin-top:.25rem' }, cancelBtn, approveBtn),
          );
        };

        void renderPicker().catch(rejectAssertion);
      });
    });

    pickerSlot.replaceChildren(closeBtn);
    status.textContent = 'Signed in. You can close this window.';
    window.opener?.focus?.();
  } catch (error) {
    pickerSlot.replaceChildren(closeBtn);
    status.textContent = /** @type {{ message?: string }} */ (error)?.message || 'Sign-in could not be completed.';
  }
}

/**
 * Personal Home popup arrival for linking this Home to a Membership Roll (`#link-namlu-roll=...`).
 * Shares ONLY public commitments (`homeLogId`, `deviceKeyIdHex`, `changingDigestHex`, `lastingDigestHex`)
 * back to `request.origin` so Namlu's `/account` page can admit this Home via `POST /account/chronolog-home`.
 *
 * @param {{ readonly rollLogId: string, readonly request: string, readonly origin: string, readonly opener: Window }} request
 */
export async function linkRollArrival(request) {
  adoptDesign(document);
  const title = el('h1', { style: 'margin:0;font-size:1.3rem' }, 'Link Chronolog Home');
  const status = el('p.ds-muted', { role: 'status', style: 'margin:0' }, 'Opening your Personal Home…');
  const slot = el('div', { style: 'display:flex;flex-direction:column;gap:.85rem' });
  const closeBtn = el('button.ds-btn.secondary', { type: 'button', onclick: () => window.close() }, 'Close');
  const card = el(
    'main.ds-card.home-first-run',
    { style: 'max-width:440px;margin:1.25rem auto;display:flex;flex-direction:column;gap:.9rem' },
    el('div', { style: 'display:flex;align-items:center;gap:.5rem' }, icon('shield'), title),
    status,
    slot,
  );
  document.getElementById('boot')?.replaceWith(card);

  const post = (/** @type {Record<string, unknown>} */ msg) => {
    try {
      request.opener.postMessage({ source: 'tendriller-home-link', request: request.request, ...msg }, request.origin);
    } catch {}
  };

  try {
    const { session, configuration } = await openHome();
    await holdHome(session, configuration, status);
    const call = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => {
      if (!session.extensions) throw Error('Home could not open on this device.');
      return session.extensions.call(name, args);
    };

    status.textContent = `Waiting for link details from ${request.origin}…`;
    /** @type {{ rollInfo?: { rollLogId?: string, signerPublicKeyHex?: string }, accountId?: string }} */
    const details = await new Promise((resolve, reject) => {
      let done = false;
      /** @param {MessageEvent} ev */
      const onMsg = ev => {
        if (ev.origin !== request.origin || ev.source !== request.opener) return;
        const d = ev.data;
        if (!d || typeof d !== 'object' || d.source !== 'tendriller-home-link' || d.request !== request.request) return;
        if (d.type === 'link-request') {
          done = true;
          clearTimeout(timer);
          window.removeEventListener('message', onMsg);
          resolve(d);
        }
      };
      const timer = setTimeout(() => {
        if (done) return;
        window.removeEventListener('message', onMsg);
        reject(new Error('Link request timed out. Try again from your account page.'));
      }, 30_000);
      window.addEventListener('message', onMsg);
      post({ type: 'ready' });
    });

    const st = /** @type {HomeFacetsStatus} */ (await call('homeFacets.status'));
    const isVaultProver = st.tier === 'vault_prover' && st.holdsVault;

    status.textContent = `${request.origin} wants to link this Personal Home to Membership Roll ${request.rollLogId}.`;
    slot.replaceChildren(
      el('p.ds-muted', { style: 'margin:0' }, 'Only public commitments (device key ID and secret digests) are sent. Your Home vault secrets stay strictly on this device.'),
      ...(st.vaultInitialized && !isVaultProver
        ? [el('p', { style: 'margin:0;color:var(--ds-danger,#b91c1c)' }, 'This device is a Daily Delegated device and does not hold the vault. Open this link from a Vault Prover device.')]
        : []),
      el('div', { style: 'display:flex;gap:.5rem;justify-content:flex-end' },
        el('button.ds-btn.secondary', {
          type: 'button',
          onclick: () => { post({ type: 'error', reason: 'cancelled' }); window.close(); },
        }, 'Cancel'),
        el('button.ds-btn.primary', {
          type: 'button',
          disabled: st.vaultInitialized && !isVaultProver,
          onclick: async () => {
            try {
              if (!st.vaultInitialized) {
                await call('homeFacets.initVault', {
                  rollOrigin: request.origin,
                  rollLogId: details.rollInfo?.rollLogId || request.rollLogId,
                  seat: 0,
                  accountId: details.accountId || st.principalHex,
                });
              }
              const bundle = await call('homeFacets.enrollmentBundle');
              post({ type: 'enrollment', bundle });
              status.textContent = 'Linked! You can close this window.';
              slot.replaceChildren(closeBtn);
              setTimeout(() => window.close(), 400);
            } catch (err) {
              const reason = err instanceof Error ? err.message : 'link_failed';
              status.textContent = reason;
              post({ type: 'error', reason });
            }
          },
        }, st.vaultInitialized ? 'Share commitments & link Home' : 'Initialize Vault & link Home'),
      ),
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'Could not link Chronolog Home.';
    status.textContent = reason;
    post({ type: 'error', reason });
    slot.replaceChildren(closeBtn);
  }
}

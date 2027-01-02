import { answerHomeSignIn, type HomeSignInRequest } from '@tendriller/core/home-signin';
import { adoptDesign, badge, el, icon } from '@tendriller/kit/ui/design';
import { errorMessage } from '@tendriller/kit/helpers/access-feedback';
import { holdHome } from './hold-home.ts';
import { openHome, type HomeFacetsStatus } from './home-session.ts';

function formatCapsSummary(caps: object | null | undefined): string {
  if (!caps || typeof caps !== 'object') return 'Read';
  const c = caps as Record<string, unknown>;
  const labels: string[] = [];
  labels.push(c.read ? 'Read' : 'No Read');
  labels.push(c.write ? 'Write' : 'Read-only');
  if (c.share) labels.push('Share');
  if (c.actFor) labels.push('Agents');
  if (c.cas) labels.push('Files');
  labels.push(c.push ? 'Push' : 'No Push');
  return labels.join(' · ');
}

/**
 * Personal Home popup arrival for `chronolog/home-signin/v1` (`#signin-with-home=...`).
 * Presents an explicit Facet Picker showing the relying party origin, requested place,
 * this device's security tier (`Vault Prover` vs `Daily Delegated`) and the Named & authorized
 * Keyless ZK Pseudonym facets.
 */
export async function signinArrival(request: HomeSignInRequest): Promise<void> {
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
    const call = (name: string, ...args: unknown[]) => {
      if (!session.extensions) throw Error('Home could not open on this device.');
      return session.extensions.call(name, args);
    };
    // The picker says what this device holds: not before the code has also confirmed it
    await call('homeRecovery.settled');

    status.textContent = `Waiting for sign-in challenge from ${request.origin}…`;
    await answerHomeSignIn(window, request, async ({ challenge, preferredFacetKind, displayLabel, origin }) => {
      const place = String(challenge.place ?? request.place);
      const allowNamed = challenge.allowNamed !== false;
      const allowZk = challenge.allowZkPseudonym !== false;

      return await new Promise<Record<string, unknown>>((resolveAssertion, rejectAssertion) => {
        let selectedFacetId: string | null = null;
        let busy = false;
        const labelInput = el('input.ds-input', {
          type: 'text',
          maxLength: 64,
          placeholder: 'Optional display name for this place',
          value: displayLabel ?? '',
        });

        const renderPicker = async (): Promise<void> => {
          const st = (await call('homeFacets.status')) as HomeFacetsStatus;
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

          const namedProof = challenge.namedProof && typeof challenge.namedProof === 'object'
            ? (challenge.namedProof as { rollPoint?: unknown; seatProof?: unknown })
            : null;
          const hasNamedProof = Boolean(namedProof?.rollPoint && namedProof?.seatProof);
          // A pseudonym takes a pass for the place: Home has no Membership Roll to prove a seat from
          const isReady = (facet: { facetId: string; kind: string }) => facet.kind === 'named' ? hasNamedProof : delegationsForPlace.has(facet.facetId);

          if (!selectedFacetId || !eligible.some(f => f.facetId === selectedFacetId)) {
            const preferred = preferredFacetKind
              ? eligible.find(f => f.kind === preferredFacetKind)
              : null;
            selectedFacetId = (preferred ?? eligible.find(isReady) ?? eligible[0])?.facetId ?? null;
          }

          status.textContent = `${origin} is asking you to sign in to ${place}.`;

          const securityBadge = isVaultProver
            ? badge('Holds the vault', 'ok')
            : badge('Daily device', 'info');

          const facetList = el('div', {
            role: 'radiogroup',
            'aria-label': 'Choose an identity facet',
            style: 'display:flex;flex-direction:column;gap:.5rem',
          });

          if (eligible.length === 0) {
            facetList.append(
              el(
                'p.ds-muted',
                { style: 'margin:0' },
                isVaultProver
                  ? 'No authorized facets match this site yet.'
                  : 'No authorized facets are delegated to this daily device yet. Give it one from a device that holds the vault.',
              ),
            );
          }

          for (const facet of eligible) {
            const grant = activeGrants.get(facet.facetId);
            const ready = isReady(facet);
            const selected = selectedFacetId === facet.facetId;
            const kindLabel = facet.kind === 'named'
              ? (st.vault?.handle ? `@${st.vault.handle}` : facet.label)
              : `${facet.label} (Slot #${facet.slot})`;

            const cardBtn = el(
              'button',
              {
                type: 'button',
                role: 'radio',
                'aria-checked': String(selected),
                disabled: busy || !ready,
                style: `text-align:left;padding:.75rem .85rem;border-radius:12px;border:1.5px solid ${selected ? 'var(--ds-accent, #2563eb)' : 'var(--ds-border, #d1d5db)'};background:${selected ? 'var(--ds-surface-2, rgba(37,99,235,.06))' : 'var(--ds-surface, transparent)'};cursor:${ready ? 'pointer' : 'not-allowed'};opacity:${ready ? '1' : '.65'};display:flex;flex-direction:column;gap:.3rem`,
                onclick: () => {
                  if (!ready) return;
                  selectedFacetId = facet.facetId;
                  void renderPicker().catch(rejectAssertion);
                },
              },
              el(
                'div',
                { style: 'display:flex;align-items:center;justify-content:space-between;gap:.5rem' },
                el('strong', kindLabel),
                facet.kind === 'named'
                  ? badge(ready ? 'Named' : 'Named proof needed', ready ? 'accent' : 'neutral')
                  : badge(ready ? 'ZK Pseudonym' : 'Pass needed', ready ? 'ok' : 'warn'),
              ),
              el('span.ds-muted', { style: 'font-size:.82rem' }, formatCapsSummary(grant?.caps)),
              ...(ready ? [] : [el('span.ds-muted', { style: 'font-size:.78rem' }, facet.kind === 'named'
                ? 'This site sent no seat proof, so it can’t be signed in to by name.'
                : 'This device has no pass for this place, and Home can’t make one.')]),
            );
            facetList.append(cardBtn);
          }

          const selectedFacet = eligible.find(f => f.facetId === selectedFacetId) ?? null;
          const approveBtn: HTMLButtonElement = el(
            'button.ds-btn.cta',
            {
              type: 'button',
              disabled: busy || !selectedFacet || !isReady(selectedFacet),
              onclick: async () => {
                if (!selectedFacet || busy) return;
                busy = true;
                approveBtn.disabled = true;
                cancelBtn.disabled = true;
                status.textContent = selectedFacet.kind === 'zk_pseudonym'
                  ? 'Generating zero-knowledge proof inside Worker RAM…'
                  : 'Signing Home assertion inside Worker RAM…';
                try {
                  const assertion = (await call('homeFacets.answerChallenge', {
                    challenge,
                    facetId: selectedFacet.facetId,
                    ...(selectedFacet.kind === 'named' && challenge.namedProof ? { namedProof: challenge.namedProof } : {}),
                    ...(selectedFacet.kind === 'zk_pseudonym' && labelInput.value.trim() ? { displayLabel: labelInput.value.trim() } : {}),
                  })) as Record<string, unknown>;
                  resolveAssertion(assertion);
                } catch (err) {
                  busy = false;
                  // The picker writes its own question to the status line: say what went wrong after it
                  await renderPicker().catch(rejectAssertion);
                  status.textContent = errorMessage(err) || 'Could not sign in with that facet.';
                }
              },
            },
            icon('shield'),
            el('span', 'Approve & Sign in'),
          );

          const cancelBtn = el('button.ds-btn.secondary', {
            type: 'button',
            disabled: busy,
            onclick: () => {
              rejectAssertion(Object.assign(Error('Sign-in cancelled.'), { code: 'HOME_USER_CANCELLED' }));
            },
          }, 'Cancel');

          pickerSlot.replaceChildren(
            el(
              'div',
              { style: 'display:flex;flex-wrap:wrap;gap:.4rem;align-items:center' },
              securityBadge,
              badge(place, 'neutral'),
            ),
            facetList,
            ...(selectedFacet?.kind === 'zk_pseudonym'
              ? [el(
                  'label',
                  { style: 'display:flex;flex-direction:column;gap:.25rem;font-size:.84rem' },
                  el('span.ds-muted', 'Display label (optional, shown only in this place)'),
                  labelInput,
                )]
              : []),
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
    status.textContent = errorMessage(error) || 'Sign-in could not be completed.';
  }
}
